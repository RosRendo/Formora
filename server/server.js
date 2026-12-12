import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { z } from "zod";
import { SEED_USER } from "./seedData.js";
import {
  generateSql,
  generatePrisma,
  generateBlueprintMarkdown,
  generateModuleMarkdowns,
  validateSchema,
} from "./generator.js";
import { runArchitectChat, normalizeModuleUpdates } from "./aiArchitect.js";
import { derivePhase2FromProject } from "./phase2Architect.js";
import { deriveDeploymentFromProject } from "./phase3Architect.js";
import { getPublicAiCapabilities, testLlmConnection } from "./llmProviders.js";
import {
  PLANS,
  createCheckoutSession,
  verifyWhopWebhookSignature,
  handleWhopWebhookEvent,
  getCustomerPortalUrl,
  syncSubscriptionWithWhop,
} from "./billing.js";
import {
  initializeSqliteDatabase,
  saveUserRecord,
  deleteUserRecord,
  saveProjectRecord,
  deleteProjectRecord,
  saveArtifactRecord,
  appendArtifactVersionRecord,
  saveDecisionRecord,
  saveAiJobRecord,
  saveChatMessageRecord,
  clearProjectChatRecords,
  saveModuleDocRecord,
  persistProjectBundle,
  persistBillingMutation,
  storeRefreshToken,
  consumeRefreshToken,
  revokeRefreshToken,
  revokeAllUserRefreshTokens,
  createPasswordResetToken,
  consumePasswordResetToken,
  getDailyAiUsage,
  incrementDailyAiUsage,
  getDatabaseHealth,
  closeDatabase,
} from "./database.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Auto-load .env in Node 20.6+ if not already loaded
try {
  if (typeof process.loadEnvFile === "function") {
    const rootEnv = path.resolve(__dirname, "../.env");
    const localEnv = path.resolve(__dirname, "./.env");
    if (fs.existsSync(rootEnv)) {
      process.loadEnvFile(rootEnv);
    } else if (fs.existsSync(localEnv)) {
      process.loadEnvFile(localEnv);
    }
  }
} catch {
  // Ignore if already loaded or missing
}

const IS_PROD = process.env.NODE_ENV === "production";
if (IS_PROD && (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32)) {
  console.error("FATAL: Production requires a strong JWT_SECRET environment variable (>= 32 chars).");
  process.exit(1);
}
const JWT_SECRET = process.env.JWT_SECRET || "skemat-dev-only-secret-key-2026-local";

const ACCESS_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");

// --- Security Headers ---
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (IS_PROD) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
});

app.use(
  express.json({
    limit: "5mb",
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(cookieParser());

const defaultProdOrigins = [process.env.FRONTEND_URL || "https://skemat.online"]
  .map((o) => o.trim().replace(/\/$/, ""))
  .filter(Boolean);
const allowedOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(",").map((o) => o.trim().replace(/\/$/, "")).filter(Boolean)
  : defaultProdOrigins;

app.use(
  cors({
    origin: IS_PROD ? allowedOrigins : true,
    credentials: true,
  })
);

// --- Sliding-Window Rate Limiter ---
function createRateLimiter({
  windowMs = 15 * 60 * 1000,
  max = 20,
  detail = "Too many requests. Please try again shortly.",
  keyFn = null,
}) {
  const buckets = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const key = keyFn ? keyFn(req) : req.ip || req.socket?.remoteAddress || "unknown";
    const recent = (buckets.get(key) || []).filter((ts) => now - ts < windowMs);
    if (recent.length >= max) {
      const retryAfterSec = Math.ceil((windowMs - (now - recent[0])) / 1000);
      res.setHeader("Retry-After", String(Math.max(1, retryAfterSec)));
      return res.status(429).json({ detail });
    }
    recent.push(now);
    buckets.set(key, recent);
    if (buckets.size > 2000) {
      for (const [k, timestamps] of buckets.entries()) {
        if (!timestamps.some((ts) => now - ts < windowMs)) buckets.delete(k);
      }
    }
    next();
  };
}

const authLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 25,
  detail: "Too many authentication attempts. Please wait a few minutes and try again.",
});

const refreshLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 60,
  detail: "Too many token refresh attempts. Please try again shortly.",
});

const checkoutLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  detail: "Too many checkout requests. Please wait a moment and try again.",
});

const aiRateLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 15,
  detail: "AI Architect rate limit reached. Please wait a few minutes before sending more generations.",
  keyFn: (req) => (req.user?.id ? `user:${req.user.id}` : req.ip || "unknown"),
});

async function enforceDailyAiQuota(req, res, llmConfig = null) {
  // Builtin deterministic engine and client-supplied BYOK keys do not consume server AI quota
  if (llmConfig?.mode === "builtin" || llmConfig?.provider === "builtin" || llmConfig?.mode === "override") {
    return { allowed: true, consumed: false };
  }
  const userPlan = req.user?.plan || "free";
  const planConfig = PLANS[userPlan] || PLANS.free;
  const dailyLimit = planConfig.limits?.daily_ai_requests ?? 20;
  const usedToday = await getDailyAiUsage(req.user.id);
  if (usedToday >= dailyLimit) {
    res.status(429).json({
      code: "AI_DAILY_QUOTA_REACHED",
      detail: `You have reached your ${planConfig.name} plan's daily limit of ${dailyLimit} AI Architect runs. Upgrade to Pro for 200 daily runs or switch to the built-in Blueprint Engine.`,
      used: usedToday,
      limit: dailyLimit,
      plan: userPlan,
    });
    return { allowed: false, consumed: false };
  }
  const nextCount = await incrementDailyAiUsage(req.user.id);
  return { allowed: true, consumed: true, used: nextCount, limit: dailyLimit };
}

// --- Zod Validation Helper & Schemas ---
function parseBody(schema, req, res) {
  const result = schema.safeParse(req.body ?? {});
  if (!result.success) {
    const first = result.error.issues?.[0];
    const pathLabel = first?.path?.length ? `${first.path.join(".")}: ` : "";
    res.status(400).json({ detail: `${pathLabel}${first?.message || "Invalid request payload"}` });
    return null;
  }
  return result.data;
}

const loginSchema = z.object({
  email: z.string().trim().email("Please enter a valid email address").max(254),
  password: z.string().min(1, "Password is required").max(128),
});

const registerSchema = z.object({
  email: z.string().trim().email("Please enter a valid email address").max(254),
  name: z.string().trim().min(2, "Name must be between 2 and 120 characters").max(120),
  password: z.string().min(8, "Password must be at least 8 characters").max(128),
});

const forgotPasswordSchema = z.object({
  email: z.string().trim().email("Please enter a valid email address").max(254),
});

const resetPasswordSchema = z.object({
  token: z.string().trim().min(16, "Invalid reset token").max(256),
  password: z.string().min(8, "Password must be at least 8 characters").max(128),
});

const googleCallbackSchema = z.object({
  code: z.string().trim().min(1, "Missing authorization code").max(2048),
  redirect_uri: z.string().trim().url("Invalid redirect_uri").max(512),
  state: z.string().trim().min(16, "Missing OAuth state parameter").max(128),
});

const createProjectSchema = z
  .object({
    name: z.string().max(180).optional(),
    description: z.string().max(1000).optional(),
    answers: z.record(z.string(), z.any()).optional(),
    idea_prompt: z.string().max(12000).optional(),
    llm_config: z.record(z.string(), z.any()).nullable().optional(),
  })
  .refine((d) => Boolean(d.name?.trim() || d.idea_prompt?.trim()), {
    message: "Project name or idea description is required",
  });

const patchProjectSchema = z.object({
  name: z.string().trim().min(1).max(180).optional(),
  description: z.string().max(1000).optional(),
  status: z.enum(["active", "archived"]).optional(),
});

const chatPostSchema = z.object({
  message: z.string().trim().min(1, "Please describe your idea or module update.").max(12000),
  targets: z.array(z.string().max(40)).max(15).nullable().optional(),
  auto_apply: z.boolean().optional().default(true),
  llm_config: z.record(z.string(), z.any()).nullable().optional(),
});

const moduleDocPutSchema = z.object({
  notes: z.string().max(200000).default(""),
});

const artifactPutSchema = z.object({
  content: z.record(z.string(), z.any()),
  summary: z.string().max(300).optional(),
  version: z.boolean().optional().default(true),
});

const decisionCreateSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(240),
  category: z.string().trim().max(50).optional().default("architecture"),
  decision: z.string().trim().min(1, "Decision is required").max(8000),
  reasoning: z.string().max(8000).optional().default(""),
});

const taskPatchSchema = z.object({
  title: z.string().min(1).max(300).optional(),
  deliverable: z.string().max(1000).optional(),
  status: z.enum(["ready", "in_progress", "review", "completed", "blocked"]).optional(),
  complexity: z.string().max(20).optional(),
  milestone: z.union([z.number().int().min(1).max(100), z.string().max(40)]).optional(),
  files: z.array(z.string().max(300)).max(100).optional(),
  acceptance_criteria: z.array(z.string().max(500)).max(100).optional(),
  depends_on: z.array(z.string().max(120)).max(100).optional(),
  needs_review: z.boolean().optional(),
  review_reason: z.string().max(500).nullable().optional(),
  notes: z.string().max(5000).optional(),
});

const checkoutSchema = z.object({
  plan: z.enum(["pro", "team"]).optional().default("pro"),
  interval: z.enum(["monthly", "yearly"]).optional().default("monthly"),
  redirect_url: z.string().url().max(512).optional(),
});

// --- Relational SQLite WAL Persistence Initialization ---
function createInitialSeedState() {
  return {
    users: [],
    projects: [],
    artifacts: {},
    artifact_versions: {},
    decisions: {},
    ai_jobs: {},
    chats: {},
    module_docs: {},
    processed_webhooks: [],
    subscriptions: {},
    transactions: [],
  };
}

let DB = await initializeSqliteDatabase(createInitialSeedState);

// Ensure legacy migrated projects always have an explicit owner user_id (zero orphan leakage)
const defaultOwnerId = DB.users.find((u) => u.id === SEED_USER.id)?.id || DB.users[0]?.id || null;
for (const proj of DB.projects) {
  if (!proj.user_id && defaultOwnerId) {
    proj.user_id = defaultOwnerId;
    await saveProjectRecord(proj);
  }
}

// --- Helper: Apply Structured Module Updates Directly Into Their Own Panels ---
const ARTIFACT_KINDS = ["brief", "spec", "features", "flows", "ui", "architecture", "schema", "api", "security", "roadmap", "testing", "deployment"];
const VALID_ARTIFACT_KINDS = new Set(ARTIFACT_KINDS);
const VALID_DOC_KINDS = new Set([...ARTIFACT_KINDS, "notes"]);
const PHASE2_KINDS = ["flows", "ui", "security", "testing", "deployment"];

async function backfillMissingPhase2ForProject(project) {
  if (!project) return false;
  const pid = project.id;
  if (!DB.artifacts[pid]) DB.artifacts[pid] = {};
  if (!DB.artifact_versions[pid]) DB.artifact_versions[pid] = {};
  const arts = DB.artifacts[pid];
  const missing = PHASE2_KINDS.filter((k) => !arts[k]);
  if (!missing.length) return false;

  const derived = {
    ...derivePhase2FromProject(project, arts),
    deployment: deriveDeploymentFromProject(project, arts),
  };
  const now = new Date().toISOString();
  const isApprovedSample = Boolean(project.is_sample);

  for (const kind of missing) {
    const content = derived[kind] || {};
    arts[kind] = {
      artifact: {
        id: `art-${pid}-${kind}`,
        project_id: pid,
        kind,
        current_version: 1,
        approved_version: isApprovedSample ? 1 : null,
        approved_at: isApprovedSample ? now : null,
        status: isApprovedSample ? "approved" : "draft",
        needs_review: false,
        review_reason: null,
        updated_at: now,
      },
      content,
      approved_content: isApprovedSample ? JSON.parse(JSON.stringify(content)) : null,
    };
    await saveArtifactRecord(pid, kind, arts[kind]);
    if (!DB.artifact_versions[pid][kind] || !DB.artifact_versions[pid][kind].length) {
      const initVer = {
        version_number: 1,
        content: JSON.parse(JSON.stringify(content)),
        summary: `Initial ${kind} blueprint`,
        created_at: now,
      };
      DB.artifact_versions[pid][kind] = [initVer];
      await appendArtifactVersionRecord(pid, kind, initVer);
    }
  }
  return true;
}

for (const proj of DB.projects) {
  await backfillMissingPhase2ForProject(proj);
}

// --- Demo account purge: production ships without the seeded demo user/project ---
async function purgeDemoAccount() {
  const demoUserId = SEED_USER.id;
  const demoProjectIds = DB.projects
    .filter((p) => p.user_id === demoUserId || p.is_sample)
    .map((p) => p.id);
  const demoUsers = DB.users.filter(
    (u) => u.id === demoUserId || u.email?.toLowerCase() === SEED_USER.email.toLowerCase()
  );
  if (demoProjectIds.length === 0 && demoUsers.length === 0) return false;

  DB.projects = DB.projects.filter((p) => p.user_id !== demoUserId && !p.is_sample);
  for (const pid of demoProjectIds) {
    delete DB.artifacts[pid];
    delete DB.artifact_versions[pid];
    delete DB.decisions[pid];
    delete DB.ai_jobs[pid];
    delete DB.chats[pid];
    await deleteProjectRecord(pid);
  }
  DB.users = DB.users.filter((u) => u.id !== demoUserId && u.email?.toLowerCase() !== SEED_USER.email.toLowerCase());
  for (const u of demoUsers) {
    await deleteUserRecord(u.id);
    if (DB.subscriptions) delete DB.subscriptions[u.id];
  }
  return true;
}
await purgeDemoAccount();

function createEmptyArtifacts(pid, name, description, answers = {}) {
  const baseline = normalizeModuleUpdates({
    brief: {
      name,
      description: description || "",
      problems: answers?.problems || answers?.problem || "",
      target_users: answers?.target_users || answers?.audience || "",
      platform: answers?.platform || "Web (responsive)",
      languages: answers?.languages || answers?.language || "TypeScript",
      database: answers?.database || "PostgreSQL",
      auth: answers?.auth || "Email magic link",
      payments: answers?.payments || "Not in MVP",
      hosting: answers?.hosting || "Vercel + managed Postgres",
      budget: answers?.budget || "Under $100/mo",
      deadline: answers?.deadline || "6 weeks",
      available_time: answers?.available_time || "15 hours/week",
      scale: answers?.scale || "Up to 5,000 users",
      business_model: answers?.business_model || "SaaS subscription",
      mvp_features: answers?.mvp_features?.length
        ? answers.mvp_features
        : ["User authentication & workspace setup", "Core workflow execution", "Dashboard and exports"],
      assumptions: [{ field: "auth", assumption: "MVP relies on magic links to reduce signup friction." }],
    },
    spec: {
      problem_statement: answers?.problems || "Users face friction coordinating the workflow across scattered tools.",
      value_proposition: description || "One structured workspace to execute the workflow end-to-end.",
      target_audience: answers?.target_users || "Founders, operators, and team members",
      goals: [{ goal: "Deliver core MVP workflow", metric: ">= 60% onboarding completion in week 1" }],
      roles: [
        { name: "Admin", permissions: ["Configure workspace", "Invite members", "Export data"] },
        { name: "Member", permissions: ["Create and update items", "Collaborate on workflows"] },
      ],
      mvp_scope: answers?.mvp_features?.length ? answers.mvp_features : ["Authentication", "Core CRUD", "Exports"],
      phase2_scope: ["Analytics & third-party webhooks"],
      out_of_scope: ["On-premise enterprise SSO in MVP"],
      functional_requirements: ["Email magic-link sign in", "Create and manage core records", "Structured exports"],
      nonfunctional_requirements: ["P95 API latency under 200ms", "Daily PostgreSQL backups"],
      risks: ["Scope creep delaying initial launch"],
      open_questions: ["Should guest read-only links be enabled in MVP?"],
    },
    features: {
      features: [
        {
          id: `feat-${pid}-1`,
          title: "Authentication & Workspace Access",
          description: "Passwordless or credential sign-in with role permissions.",
          priority: "P0",
          scope: "mvp",
          completion_criteria: ["Users sign in and maintain sessions"],
          stories: [
            {
              as_a: "user",
              i_want: "to sign in smoothly",
              so_that: "I can access my workspace securely",
              acceptance_criteria: ["Protected routes require valid session"],
            },
          ],
        },
        {
          id: `feat-${pid}-2`,
          title: "Core Resource Management",
          description: "Create, filter, and update primary domain records.",
          priority: "P0",
          scope: "mvp",
          depends_on: [`feat-${pid}-1`],
          completion_criteria: ["CRUD operations validated and persisted"],
          stories: [],
        },
      ],
    },
    architecture: {
      summary: "Modular 3-tier web architecture with React SPA, REST API, PostgreSQL, Auth, Hosting, and Monitoring.",
      nodes: [
        { id: "n-web", name: "Web App", type: "web_frontend", technology: "React + TypeScript + Tailwind", responsibility: "User interface and state", rationale: "Fast component iteration", x: 0, y: 120 },
        { id: "n-api", name: "API Service", type: "backend", technology: "Node.js + Express", responsibility: "Business logic and REST contracts", rationale: "Simple modular monolith", x: 340, y: 120 },
        { id: "n-db", name: "Primary DB", type: "database", technology: answers?.database || "PostgreSQL", responsibility: "Relational persistence", rationale: "ACID integrity & FK constraints", x: 680, y: 40 },
        { id: "n-auth", name: "Auth", type: "auth", technology: answers?.auth || "JWT / Magic Link", responsibility: "Sessions & role verification", rationale: "Low-friction onboarding", x: 680, y: 220 },
        { id: "n-host", name: "Hosting", type: "hosting", technology: answers?.hosting || "Vercel", responsibility: "Automated builds & deploys", rationale: "Zero-config CI/CD", x: 0, y: 320 },
        { id: "n-mon", name: "Monitoring", type: "monitoring", technology: "Sentry", responsibility: "Error & latency tracking", rationale: "Immediate production visibility", x: 340, y: 320 },
      ],
      edges: [
        { source: "n-web", target: "n-api", protocol: "HTTPS REST", label: "JSON API calls" },
        { source: "n-api", target: "n-db", protocol: "SQL / database access", label: "Parameterized queries" },
        { source: "n-api", target: "n-auth", protocol: "SDK", label: "Session checks" },
        { source: "n-host", target: "n-web", protocol: "Deploy", label: "CI on push" },
        { source: "n-api", target: "n-mon", protocol: "SDK", label: "Error telemetry" },
      ],
    },
    schema: {
      entities: [
        {
          id: "ent-users",
          name: "users",
          purpose: "Authenticated users.",
          timestamps: true,
          x: 0,
          y: 40,
          fields: [
            { id: "f-u1", name: "id", type: "uuid", primary_key: true, default: "gen_random_uuid()" },
            { id: "f-u2", name: "email", type: "varchar(255)", unique: true },
            { id: "f-u3", name: "name", type: "varchar(120)" },
          ],
        },
        {
          id: "ent-items",
          name: "items",
          purpose: "Primary workspace records.",
          timestamps: true,
          x: 360,
          y: 40,
          fields: [
            { id: "f-i1", name: "id", type: "uuid", primary_key: true, default: "gen_random_uuid()" },
            { id: "f-i2", name: "user_id", type: "uuid", indexed: true },
            { id: "f-i3", name: "title", type: "varchar(180)" },
            { id: "f-i4", name: "status", type: "varchar(40)", default: "'active'" },
          ],
        },
      ],
      relationships: [
        { source_entity: "ent-items", source_field: "f-i2", target_entity: "ent-users", target_field: "f-u1", kind: "one_to_many", on_delete: "CASCADE" },
      ],
    },
    api: {
      endpoints: [
        {
          method: "GET",
          path: "/api/items",
          purpose: "List items belonging to the signed-in user.",
          auth_required: true,
          role: "Member",
          request_schema: "// ?status=active",
          response_schema: '{ "items": [{ "id": "uuid", "title": "Sample", "status": "active" }] }',
          validation: ["Scoped to caller user_id"],
          errors: ["401 Unauthorized"],
          rate_limit: "60/min",
          entity_ids: ["ent-items"],
          test_cases: ["Returns 200 with caller's items"],
        },
        {
          method: "POST",
          path: "/api/items",
          purpose: "Create a new workspace item.",
          auth_required: true,
          role: "Member",
          request_schema: '{ "title": "Launch checklist" }',
          response_schema: '{ "id": "uuid", "title": "Launch checklist", "status": "active" }',
          validation: ["title: required, 1..180 chars"],
          errors: ["401 Unauthorized", "422 Unprocessable Entity"],
          rate_limit: "20/min",
          entity_ids: ["ent-items"],
          test_cases: ["Valid title creates row and returns 201"],
        },
      ],
    },
    roadmap: {
      tasks: [
        { milestone: 1, title: "Scaffold repository & environment config", deliverable: "Running dev skeleton", files: ["package.json"], acceptance_criteria: ["App boots locally"], complexity: "S", status: "ready" },
        { milestone: 2, title: "Create initial PostgreSQL migration", deliverable: "Applied schema migration", files: ["prisma/schema.prisma"], acceptance_criteria: ["Tables & FKs created"], complexity: "M", status: "ready", entity_ids: ["ent-users", "ent-items"] },
        { milestone: 4, title: "Implement items REST endpoints", deliverable: "Tested CRUD endpoints", files: ["src/routes/items.ts"], acceptance_criteria: ["GET and POST /api/items pass tests"], complexity: "M", status: "ready", entity_ids: ["ent-items"] },
      ],
    },
  });

  const now = new Date().toISOString();
  const derivedPhase2 = derivePhase2FromProject(
    { id: pid, name, description },
    Object.fromEntries(Object.entries(baseline).map(([k, v]) => [k, { content: v }]))
  );
  Object.assign(baseline, derivedPhase2);
  baseline.deployment = deriveDeploymentFromProject(
    { id: pid, name, description },
    Object.fromEntries(Object.entries(baseline).map(([k, v]) => [k, { content: v }]))
  );

  const artifacts = {};
  const versions = {};
  for (const kind of ARTIFACT_KINDS) {
    artifacts[kind] = {
      artifact: {
        id: `art-${pid}-${kind}`,
        project_id: pid,
        kind,
        current_version: 1,
        approved_version: null,
        approved_at: null,
        status: "draft",
        needs_review: false,
        review_reason: null,
        updated_at: now,
      },
      content: baseline[kind],
      approved_content: null,
    };
    versions[kind] = [
      {
        version_number: 1,
        content: JSON.parse(JSON.stringify(baseline[kind])),
        summary: `Initial ${kind} draft`,
        created_at: now,
      },
    ];
  }
  return { artifacts, versions };
}

async function applyUpdatesToProject(pid, updates, { summaryNote = "Placed via AI Architect Chat", projectName = null, kindsFilter = null } = {}) {
  const project = DB.projects.find((pr) => pr.id === pid);
  const arts = DB.artifacts[pid];
  if (!project || !arts) return { updatedKinds: [], versions: {} };

  const now = new Date().toISOString();
  const updatedKinds = [];
  const appliedVersions = {};

  if (!DB.artifact_versions[pid]) DB.artifact_versions[pid] = {};
  if (!DB.module_docs[pid]) DB.module_docs[pid] = {};

  for (const kind of ARTIFACT_KINDS) {
    if (kindsFilter && !kindsFilter.includes(kind)) continue;
    if (!updates[kind]) continue;

    if (!arts[kind]) {
      arts[kind] = {
        artifact: { id: `art-${pid}-${kind}`, project_id: pid, kind, current_version: 0, status: "draft", needs_review: false, review_reason: null },
        content: {},
      };
    }

    const artObj = arts[kind];
    artObj.content = JSON.parse(JSON.stringify(updates[kind]));
    artObj.artifact.current_version = (artObj.artifact.current_version || 0) + 1;
    artObj.artifact.status = artObj.artifact.approved_version ? "changed" : "draft";
    artObj.artifact.needs_review = false;
    artObj.artifact.review_reason = null;
    artObj.artifact.updated_at = now;

    if (!DB.artifact_versions[pid][kind]) DB.artifact_versions[pid][kind] = [];
    const newVer = {
      version_number: artObj.artifact.current_version,
      content: JSON.parse(JSON.stringify(updates[kind])),
      summary: summaryNote,
      created_at: now,
    };
    DB.artifact_versions[pid][kind].unshift(newVer);
    await saveArtifactRecord(pid, kind, artObj);
    await appendArtifactVersionRecord(pid, kind, newVer);

    updatedKinds.push(kind);
    appliedVersions[kind] = artObj.artifact.current_version;
  }

  if ((!kindsFilter || kindsFilter.includes("docs")) && updates.docs) {
    const docEntry = {
      notes: updates.docs.notes || "",
      updated_at: now,
    };
    DB.module_docs[pid].notes = docEntry;
    await saveModuleDocRecord(pid, "notes", docEntry);
    updatedKinds.push("docs");
  }

  if (projectName && (/^(new project|untitled|my project)/i.test(project.name) || updates.brief?.name === projectName)) {
    if (/^(new project|untitled|my project)/i.test(project.name)) {
      project.name = projectName;
    }
  }
  if (updates.brief?.description && (!project.description || project.description === "New software blueprint")) {
    project.description = updates.brief.description.slice(0, 240);
  }

  project.updated_at = now;
  project.ai_usage = {
    jobs: (project.ai_usage?.jobs || 0) + 1,
    chars: (project.ai_usage?.chars || 0) + JSON.stringify(updates).length,
  };
  await saveProjectRecord(project);

  if (updatedKinds.length > 0) {
    if (!DB.decisions[pid]) DB.decisions[pid] = [];
    const dec = {
      id: `dec-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      category: "ai",
      title: `AI Chat routed updates to ${updatedKinds.length} module panel(s)`,
      decision: `Updated separate panels: ${updatedKinds.join(", ")}.`,
      reasoning: summaryNote,
      artifact_kind: updatedKinds[0] || null,
      created_at: now,
    };
    DB.decisions[pid].unshift(dec);
    await saveDecisionRecord(pid, dec);
  }

  return { updatedKinds, versions: appliedVersions };
}

// --- Auth & Tenant Isolation Middleware ---
const COOKIE_BASE = {
  httpOnly: true,
  secure: IS_PROD,
  sameSite: "lax",
  path: "/",
};

function sanitizeUser(user) {
  const { password_hash, password: _pw, ...safeUser } = user;
  safeUser.plan = user.plan || "free";
  safeUser.subscription = DB.subscriptions?.[user.id] || user.subscription || null;
  return safeUser;
}

async function setAuthCookies(res, user) {
  const token = jwt.sign(
    { sub: user.id, email: user.email, type: "access" },
    JWT_SECRET,
    { expiresIn: "12h" }
  );
  const refresh = jwt.sign(
    { sub: user.id, type: "refresh", jti: crypto.randomUUID() },
    JWT_SECRET,
    { expiresIn: "7d" }
  );
  const expiresAtIso = new Date(Date.now() + REFRESH_TTL_MS).toISOString();
  await storeRefreshToken(refresh, user.id, expiresAtIso);

  res.cookie("access_token", token, { ...COOKIE_BASE, maxAge: ACCESS_TTL_MS });
  res.cookie("refresh_token", refresh, { ...COOKIE_BASE, maxAge: REFRESH_TTL_MS });
}

function clearAuthCookies(res) {
  res.clearCookie("access_token", COOKIE_BASE);
  res.clearCookie("refresh_token", COOKIE_BASE);
}

function authRequired(req, res, next) {
  const token = req.cookies?.access_token;
  if (!token) return res.status(401).json({ detail: "Not authenticated" });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded.type && decoded.type !== "access") {
      return res.status(401).json({ detail: "Invalid access token type" });
    }
    const user = DB.users.find((u) => u.id === decoded.sub);
    if (!user) return res.status(401).json({ detail: "User not found" });
    user.plan = user.plan || "free";
    user.subscription = DB.subscriptions?.[user.id] || user.subscription || null;
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ detail: "Invalid or expired token" });
  }
}

/**
 * Multi-tenant IDOR Protection Middleware across ALL /api/projects/:pid* routes.
 * - Owner has full read/write/delete access.
 * - Global sample projects (is_sample === true) allow read-only GET/preview exploration for any signed-in user,
 *   but block non-owner writes/deletes with 403.
 * - Cross-tenant private projects return 404 to prevent ID enumeration.
 */
function requireProjectAccess(req, res, next) {
  const p = DB.projects.find((pr) => pr.id === req.params.pid);
  if (!p) return res.status(404).json({ detail: "Project not found" });

  if (p.user_id === req.user.id) {
    req.project = p;
    return next();
  }

  return res.status(404).json({ detail: "Project not found" });
}

// ========================
// AUTH ENDPOINTS
// ========================

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function getAllowedOAuthRedirectUri(candidateUri) {
  const defaultOrigin = (process.env.FRONTEND_URL || "https://skemat.online").replace(/\/$/, "");
  const defaultRedirect = `${defaultOrigin}/auth/callback`;
  if (!candidateUri || typeof candidateUri !== "string") return defaultRedirect;
  let parsed;
  try {
    parsed = new URL(candidateUri.trim());
  } catch {
    return null;
  }
  if (parsed.pathname !== "/auth/callback") return null;

  const allowedOriginSet = new Set(
    [
      defaultOrigin,
      ...allowedOrigins,
      defaultOrigin.replace("://skemat.online", "://www.skemat.online"),
      defaultOrigin.replace("://www.skemat.online", "://skemat.online"),
    ]
      .map((u) => {
        try {
          return new URL(u).origin;
        } catch {
          return null;
        }
      })
      .filter(Boolean)
  );

  if (!IS_PROD && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")) {
    return `${parsed.origin}/auth/callback`;
  }
  if (allowedOriginSet.has(parsed.origin)) {
    return `${parsed.origin}/auth/callback`;
  }
  return null;
}

function timingSafeEqualsStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

app.post("/api/auth/login", authLimiter, async (req, res) => {
  const parsed = parseBody(loginSchema, req, res);
  if (!parsed) return;
  const rawEmail = parsed.email.toLowerCase();
  const password = parsed.password;

  const user = DB.users.find((u) => u.email?.toLowerCase() === rawEmail);
  if (!user || !user.password_hash) {
    return res.status(400).json({ detail: "Incorrect email or password" });
  }

  const valid = bcrypt.compareSync(password, user.password_hash);
  if (!valid) return res.status(400).json({ detail: "Incorrect email or password" });

  await setAuthCookies(res, user);
  res.json(sanitizeUser(user));
});

app.post("/api/auth/register", authLimiter, async (req, res) => {
  const parsed = parseBody(registerSchema, req, res);
  if (!parsed) return;
  const rawEmail = parsed.email.toLowerCase();
  const rawName = parsed.name;
  const password = parsed.password;

  const existing = DB.users.find((u) => u.email?.toLowerCase() === rawEmail);
  if (existing) {
    return res.status(400).json({ detail: "An account with this email already exists" });
  }

  const now = new Date().toISOString();
  const newUser = {
    id: crypto.randomUUID(),
    email: rawEmail,
    name: rawName,
    picture: null,
    plan: "free",
    subscription: null,
    auth_provider: "password",
    email_verified: false,
    password_hash: bcrypt.hashSync(password, 10),
    created_at: now,
    updated_at: now,
  };

  DB.users.push(newUser);
  await saveUserRecord(newUser);
  await setAuthCookies(res, newUser);
  res.json(sanitizeUser(newUser));
});

app.post("/api/auth/forgot-password", authLimiter, async (req, res) => {
  const parsed = parseBody(forgotPasswordSchema, req, res);
  if (!parsed) return;
  const email = parsed.email.toLowerCase();
  const user = DB.users.find((u) => u.email?.toLowerCase() === email);

  let devToken = null;
  if (user) {
    const { rawToken } = await createPasswordResetToken(user.id);
    const baseUrl = (process.env.FRONTEND_URL || "https://skemat.online").replace(/\/$/, "");
    const resetLink = `${baseUrl}/login?mode=reset&token=${encodeURIComponent(rawToken)}`;

    if (process.env.RESEND_API_KEY) {
      try {
        await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
            "Content-Type": "application/json",
          },
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            from: process.env.EMAIL_FROM || "Skemat <no-reply@skemat.online>",
            to: [user.email],
            subject: "Reset your Skemat password",
            html: `<p>Click the link below to reset your Skemat password (valid for 30 minutes):</p><p><a href="${resetLink}">${resetLink}</a></p>`,
          }),
        });
      } catch (err) {
        console.warn("[Auth] Failed to send reset email:", err.message);
      }
    } else if (!IS_PROD) {
      console.log(`[Auth Dev] Password reset link generated for ${email}`);
      if (process.env.EXPOSE_RESET_TOKEN_FOR_TEST === "true") {
        devToken = rawToken;
      }
    }
  }

  return res.json({
    ok: true,
    message: "If an account exists for that email, password reset instructions have been sent.",
    ...(devToken ? { reset_token: devToken } : {}),
  });
});

app.post("/api/auth/reset-password", authLimiter, async (req, res) => {
  const parsed = parseBody(resetPasswordSchema, req, res);
  if (!parsed) return;

  const tokenRow = await consumePasswordResetToken(parsed.token);
  if (!tokenRow) {
    return res.status(400).json({ detail: "Reset link is invalid or has expired." });
  }

  const user = DB.users.find((u) => u.id === tokenRow.user_id);
  if (!user) {
    return res.status(400).json({ detail: "Account not found." });
  }

  user.password_hash = bcrypt.hashSync(parsed.password, 10);
  user.updated_at = new Date().toISOString();
  await saveUserRecord(user);
  await revokeAllUserRefreshTokens(user.id);
  clearAuthCookies(res);

  return res.json({ ok: true, message: "Password updated. Please sign in with your new password." });
});

app.get("/api/auth/google/url", (req, res) => {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId) {
    return res.json({ configured: false, detail: "GOOGLE_CLIENT_ID not configured" });
  }
  const redirectUri = getAllowedOAuthRedirectUri(req.query.redirect_uri);
  if (!redirectUri) {
    return res.status(400).json({ detail: "Invalid OAuth redirect_uri" });
  }
  const state = crypto.randomBytes(24).toString("hex");
  res.cookie("oauth_state", state, { ...COOKIE_BASE, maxAge: 10 * 60 * 1000 });
  const url = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=openid%20email%20profile&access_type=offline&prompt=select_account&state=${state}`;
  res.json({ configured: true, url, client_id: clientId });
});

app.post("/api/auth/google/callback", authLimiter, async (req, res) => {
  const parsed = parseBody(googleCallbackSchema, req, res);
  if (!parsed) return;

  const expectedState = req.cookies?.oauth_state;
  res.clearCookie("oauth_state", COOKIE_BASE);
  if (!expectedState || !timingSafeEqualsStr(parsed.state, expectedState)) {
    return res.status(401).json({ detail: "Invalid or expired OAuth state. Please try signing in again." });
  }

  const redirectUri = getAllowedOAuthRedirectUri(parsed.redirect_uri);
  if (!redirectUri) {
    return res.status(400).json({ detail: "Untrusted OAuth redirect_uri" });
  }

  const code = parsed.code;
  const clientId = String(process.env.GOOGLE_CLIENT_ID || "").trim();
  const clientSecret = String(process.env.GOOGLE_CLIENT_SECRET || "").trim();

  if (!clientId || !clientSecret) {
    return res.status(500).json({ detail: "Google OAuth credentials not configured on server" });
  }

  const exchangeToken = (uri) =>
    fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: uri,
        grant_type: "authorization_code",
      }),
      signal: AbortSignal.timeout(8000),
    });

  try {
    let tokenRes = await exchangeToken(redirectUri);

    // If exchange fails, automatically try the alternate variant (www vs non-www)
    if (!tokenRes.ok) {
      let alternateUri = null;
      if (redirectUri.includes("www.skemat.online")) {
        alternateUri = redirectUri.replace("www.skemat.online", "skemat.online");
      } else if (redirectUri.includes("skemat.online")) {
        alternateUri = redirectUri.replace("skemat.online", "www.skemat.online");
      }

      if (alternateUri) {
        const retryRes = await exchangeToken(alternateUri);
        if (retryRes.ok) {
          tokenRes = retryRes;
        }
      }
    }

    if (!tokenRes.ok) {
      const errData = await tokenRes.text();
      console.warn("[OAuth] Google token exchange failed:", errData);
      let parsedErr = {};
      try {
        parsedErr = JSON.parse(errData);
      } catch {}
      const msg = parsedErr.error_description || parsedErr.error || "Failed to exchange Google authorization code";
      return res.status(401).json({ detail: `Google OAuth Error: ${msg}` });
    }

    const tokens = await tokenRes.json();
    const userinfoRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
      signal: AbortSignal.timeout(6000),
    });

    if (!userinfoRes.ok) {
      return res.status(401).json({ detail: "Failed to fetch Google user profile" });
    }

    const profile = await userinfoRes.json();
    const email = String(profile?.email || "").trim().toLowerCase();
    if (!email || !EMAIL_RE.test(email) || profile?.email_verified !== true) {
      return res.status(401).json({ detail: "Google profile did not include a verified email address" });
    }

    const now = new Date().toISOString();
    let user = DB.users.find((u) => u.email?.toLowerCase() === email);
    if (!user) {
      user = {
        id: crypto.randomUUID(),
        email,
        name: String(profile?.name || email.split("@")[0]).slice(0, 120),
        picture: profile?.picture || null,
        plan: "free",
        subscription: null,
        auth_provider: "google",
        email_verified: true,
        password_hash: null,
        created_at: now,
        updated_at: now,
      };
      DB.users.push(user);
    } else {
      // Neutralize pre-account takeover: if an unverified password account was pre-created,
      // clear its unverified password and revoke all prior sessions when the verified Google owner claims it.
      if (user.auth_provider === "password" && !user.email_verified) {
        user.password_hash = null;
        user.auth_provider = "google";
        await revokeAllUserRefreshTokens(user.id);
      }
      user.email_verified = true;
      if (profile?.picture && !user.picture) user.picture = profile.picture;
      if (profile?.name && (!user.name || user.name === "Builder")) user.name = profile.name;
      user.updated_at = now;
    }

    await saveUserRecord(user);
    await setAuthCookies(res, user);
    return res.json(sanitizeUser(user));
  } catch (err) {
    console.warn("[OAuth] Google OAuth callback error:", err.message);
    return res.status(401).json({ detail: "Unable to complete Google authentication" });
  }
});

app.get("/api/auth/me", (req, res) => {
  const token = req.cookies?.access_token;
  if (!token) return res.status(401).json({ detail: "Not authenticated" });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded.type && decoded.type !== "access") {
      return res.status(401).json({ detail: "Invalid access token" });
    }
    const user = DB.users.find((u) => u.id === decoded.sub);
    if (!user) return res.status(401).json({ detail: "User not found" });
    res.json(sanitizeUser(user));
  } catch {
    return res.status(401).json({ detail: "Session expired" });
  }
});

app.post("/api/auth/logout", async (req, res) => {
  await revokeRefreshToken(req.cookies?.refresh_token);
  clearAuthCookies(res);
  res.json({ ok: true });
});

app.post("/api/auth/refresh", refreshLimiter, async (req, res) => {
  const refToken = req.cookies?.refresh_token;
  if (!refToken) return res.status(401).json({ detail: "No refresh token" });
  try {
    const decoded = jwt.verify(refToken, JWT_SECRET);
    if (decoded.type !== "refresh") {
      clearAuthCookies(res);
      return res.status(401).json({ detail: "Invalid refresh token type" });
    }
    const stored = await consumeRefreshToken(refToken);
    if (!stored || stored.user_id !== decoded.sub) {
      clearAuthCookies(res);
      return res.status(401).json({ detail: "Refresh token expired or revoked" });
    }
    const user = DB.users.find((u) => u.id === decoded.sub);
    if (!user) {
      clearAuthCookies(res);
      return res.status(401).json({ detail: "User not found" });
    }
    await setAuthCookies(res, user);
    res.json({ ok: true });
  } catch {
    clearAuthCookies(res);
    return res.status(401).json({ detail: "Invalid refresh token" });
  }
});

// ========================
// PROJECTS ENDPOINTS
// ========================

app.get("/api/projects", authRequired, (req, res) => {
  const includeArchived = req.query.include_archived === "true";
  const list = DB.projects
    .filter((p) => p.user_id === req.user.id && (includeArchived || p.status !== "archived"))
    .map((p) => {
      const arts = DB.artifacts[p.id] || {};
      const tasks = arts.roadmap?.content?.tasks || [];
      let approved = 0;
      let needsReview = 0;
      for (const v of Object.values(arts)) {
        if (v.artifact?.status === "approved") approved++;
        if (v.artifact?.needs_review) needsReview++;
      }
      return {
        ...p,
        approved,
        artifacts: Object.keys(arts).length || ARTIFACT_KINDS.length,
        needs_review: needsReview,
        tasks_total: tasks.length,
        tasks_done: tasks.filter((t) => t.status === "completed").length,
      };
    });
  res.json(list);
});

app.post("/api/projects", authRequired, async (req, res) => {
  const parsed = parseBody(createProjectSchema, req, res);
  if (!parsed) return;
  const { name, description, answers, idea_prompt, llm_config } = parsed;

  // SaaS Multi-tenant Tier Quota Enforcement
  const userPlan = req.user?.plan || "free";
  const planConfig = PLANS[userPlan] || PLANS.free;
  const maxProjects = planConfig.limits.max_active_projects;

  const activeProjects = DB.projects.filter(
    (p) => p.user_id === req.user.id && p.status !== "archived" && !p.is_sample
  );

  if (activeProjects.length >= maxProjects) {
    return res.status(403).json({
      code: "TIER_LIMIT_REACHED",
      detail: `Your ${planConfig.name} plan is limited to ${maxProjects} active blueprint${maxProjects === 1 ? "" : "s"}. Upgrade to Pro for unlimited projects, team collaboration, and automated exports.`,
      current: activeProjects.length,
      limit: maxProjects,
      plan: userPlan,
    });
  }

  if (idea_prompt?.trim()) {
    const quota = await enforceDailyAiQuota(req, res, llm_config || null);
    if (!quota.allowed) return;
  }

  const pid = crypto.randomUUID();
  const now = new Date().toISOString();
  const initialName = String(name || "").trim().slice(0, 180) || "New Project";
  const initialDesc =
    String(description || "").trim().slice(0, 500) ||
    (idea_prompt ? String(idea_prompt).trim().slice(0, 240) : "New software blueprint");

  const newProject = {
    id: pid,
    user_id: req.user.id,
    name: initialName,
    description: initialDesc,
    status: "active",
    is_sample: false,
    archived_at: null,
    created_at: now,
    updated_at: now,
    approved: 0,
    artifacts: ARTIFACT_KINDS.length,
    needs_review: 0,
    tasks_total: 3,
    tasks_done: 0,
    brief_status: "draft",
    task_counts: { ready: 3, in_progress: 0, completed: 0, blocked: 0 },
    flagged: { endpoints: [], tasks: [] },
    ai_usage: { jobs: 0, chars: 0 },
  };

  const { artifacts, versions } = createEmptyArtifacts(pid, initialName, initialDesc, answers);

  DB.projects.unshift(newProject);
  DB.artifacts[pid] = artifacts;
  DB.artifact_versions[pid] = versions;
  DB.decisions[pid] = [
    {
      id: `dec-${Date.now()}`,
      category: "approval",
      title: "Project created",
      decision: `Project initialized with modular panels.`,
      reasoning: idea_prompt ? "Created from Idea Chat prompt" : "Created via wizard",
      created_at: now,
    },
  ];
  DB.ai_jobs[pid] = [];
  DB.chats[pid] = [];
  DB.module_docs[pid] = {};

  // Persist base project bundle atomically before optional AI updates
  await persistProjectBundle(newProject, {
    artifacts,
    versions,
    decisions: DB.decisions[pid],
  });

  // If created directly from an Idea Prompt, decompose and place into every panel immediately!
  if (idea_prompt?.trim()) {
    const plan = await runArchitectChat({
      message: idea_prompt.trim(),
      project: newProject,
      existingArtifacts: artifacts,
      isFreshProject: true,
      llmConfig: llm_config || null,
    });

    if (!name?.trim() && plan.project_name) {
      newProject.name = plan.project_name;
      if (plan.updates.brief) plan.updates.brief.name = plan.project_name;
    } else if (name?.trim() && plan.updates.brief) {
      plan.updates.brief.name = name.trim();
    }

    const { versions: vMap } = await applyUpdatesToProject(pid, plan.updates, {
      summaryNote: `AI Idea Decomposition: "${idea_prompt.trim().slice(0, 80)}"`,
      projectName: name?.trim() || plan.project_name,
    });

    const placements = plan.placements.map((pl) => ({
      ...pl,
      applied: true,
      version: vMap[pl.kind] || 1,
    }));

    const userChatMsg = {
      id: `msg-${Date.now()}-u`,
      role: "user",
      content: idea_prompt.trim(),
      targets: ["auto"],
      created_at: now,
    };
    const assistantChatMsg = {
      id: `msg-${Date.now()}-a`,
      role: "assistant",
      content: plan.reply,
      engine: plan.engine,
      mode: plan.mode,
      applied: true,
      placements,
      created_at: new Date().toISOString(),
    };
    DB.chats[pid].push(userChatMsg, assistantChatMsg);
    await saveChatMessageRecord(pid, 0, userChatMsg);
    await saveChatMessageRecord(pid, 1, assistantChatMsg);
  }

  res.json(newProject);
});

// Mount centralized IDOR & tenant ownership guard across ALL /api/projects/:pid* routes
app.use("/api/projects/:pid", authRequired, requireProjectAccess);

app.get("/api/projects/:pid", (req, res) => {
  const p = req.project;

  const arts = DB.artifacts[p.id] || {};
  const artifactSummaries = {};
  let approvedCount = 0;
  let reviewCount = 0;

  for (const [k, v] of Object.entries(arts)) {
    artifactSummaries[k] = {
      kind: k,
      status: v.artifact?.status || "draft",
      needs_review: !!v.artifact?.needs_review,
      review_reason: v.artifact?.review_reason || null,
      current_version: v.artifact?.current_version || 1,
      approved_version: v.artifact?.approved_version || null,
      updated_at: v.artifact?.updated_at || p.updated_at,
    };
    if (v.artifact?.status === "approved") approvedCount++;
    if (v.artifact?.needs_review) reviewCount++;
  }

  const tasks = arts.roadmap?.content?.tasks || [];
  const endpoints = arts.api?.content?.endpoints || [];
  const completedTasks = tasks.filter((t) => t.status === "completed").length;

  const flaggedEndpoints = endpoints
    .filter((e) => e.needs_review)
    .map((e) => ({ id: e.id, label: `${e.method} ${e.path}`, reason: e.review_reason || "Upstream changed" }));
  const flaggedTasks = tasks
    .filter((t) => t.needs_review)
    .map((t) => ({ id: t.id, title: t.title, reason: t.review_reason || "Upstream changed" }));

  const result = {
    ...p,
    artifacts: artifactSummaries,
    approved: approvedCount,
    needs_review: reviewCount,
    tasks_total: tasks.length,
    tasks_done: completedTasks,
    flagged: {
      endpoints: flaggedEndpoints,
      tasks: flaggedTasks,
    },
    ai_usage: p.ai_usage || { jobs: 0, chars: 0 },
    task_counts: {
      completed: completedTasks,
      review: tasks.filter((t) => t.status === "review").length,
      in_progress: tasks.filter((t) => t.status === "in_progress").length,
      blocked: tasks.filter((t) => t.status === "blocked").length,
      ready: tasks.filter((t) => t.status === "ready" || !t.status).length,
    },
  };

  res.json(result);
});

app.patch("/api/projects/:pid", async (req, res) => {
  const parsed = parseBody(patchProjectSchema, req, res);
  if (!parsed) return;
  const p = req.project;

  if (parsed.name !== undefined) {
    p.name = parsed.name;
  }
  if (parsed.description !== undefined) {
    p.description = parsed.description;
  }
  if (parsed.status !== undefined) {
    p.status = parsed.status;
    p.archived_at = parsed.status === "archived" ? new Date().toISOString() : null;
  }
  p.updated_at = new Date().toISOString();

  await saveProjectRecord(p);
  res.json(p);
});

app.delete("/api/projects/:pid", async (req, res) => {
  DB.projects = DB.projects.filter((pr) => pr.id !== req.params.pid);
  delete DB.artifacts[req.params.pid];
  delete DB.artifact_versions[req.params.pid];
  delete DB.decisions[req.params.pid];
  delete DB.ai_jobs[req.params.pid];
  delete DB.chats[req.params.pid];
  delete DB.module_docs[req.params.pid];
  await deleteProjectRecord(req.params.pid);
  res.json({ ok: true });
});

// ========================
// AI ARCHITECT CHAT PANEL ENDPOINTS
// ========================

app.get("/api/projects/:pid/chat", (req, res) => {
  const list = DB.chats[req.params.pid] || [];
  res.json({
    messages: list,
    has_env_llm: getPublicAiCapabilities().server_ai.configured,
    ai_capabilities: getPublicAiCapabilities(),
  });
});

app.post("/api/projects/:pid/chat", aiRateLimiter, async (req, res) => {
  const p = req.project;
  const parsed = parseBody(chatPostSchema, req, res);
  if (!parsed) return;

  const { message, targets = null, auto_apply = true, llm_config = null } = parsed;
  const quota = await enforceDailyAiQuota(req, res, llm_config);
  if (!quota.allowed) return;

  const arts = DB.artifacts[req.params.pid] || {};
  const existingChats = DB.chats[req.params.pid] || [];
  const isFresh =
    existingChats.length === 0 &&
    !p.is_sample &&
    Object.values(arts).every((a) => (a.artifact?.current_version || 1) <= 1 && a.artifact?.status !== "approved");

  const userMsg = {
    id: `msg-${Date.now()}-u`,
    role: "user",
    content: message,
    targets: targets || ["auto"],
    created_at: new Date().toISOString(),
  };

  const plan = await runArchitectChat({
    message: userMsg.content,
    project: p,
    existingArtifacts: arts,
    explicitTargets: targets,
    isFreshProject: isFresh,
    llmConfig: llm_config,
  });

  let updatedKinds = [];
  let appliedVersions = {};

  if (auto_apply) {
    const applied = await applyUpdatesToProject(req.params.pid, plan.updates, {
      summaryNote: `AI Chat: "${userMsg.content.slice(0, 90)}"`,
      projectName: plan.project_name,
    });
    updatedKinds = applied.updatedKinds;
    appliedVersions = applied.versions;
  }

  const placements = plan.placements.map((pl) => ({
    ...pl,
    applied: Boolean(auto_apply),
    version: appliedVersions[pl.kind] || arts[pl.kind]?.artifact?.current_version || 1,
  }));

  const assistantMsg = {
    id: `msg-${Date.now()}-a`,
    role: "assistant",
    content: plan.reply,
    engine: plan.engine,
    mode: plan.mode,
    applied: Boolean(auto_apply),
    placements,
    pending_updates: auto_apply ? undefined : plan.updates,
    pending_project_name: auto_apply ? undefined : plan.project_name,
    created_at: new Date().toISOString(),
  };

  if (!DB.chats[req.params.pid]) DB.chats[req.params.pid] = [];
  const baseSeq = DB.chats[req.params.pid].length;
  DB.chats[req.params.pid].push(userMsg, assistantMsg);
  await saveChatMessageRecord(req.params.pid, baseSeq, userMsg);
  await saveChatMessageRecord(req.params.pid, baseSeq + 1, assistantMsg);

  res.json({
    user_message: userMsg,
    assistant_message: assistantMsg,
    updated_kinds: updatedKinds,
    project_name: p.name,
  });
});

app.post("/api/projects/:pid/chat/:msgId/apply", async (req, res) => {
  const list = DB.chats[req.params.pid] || [];
  const msgIdx = list.findIndex((m) => m.id === req.params.msgId);
  const msg = msgIdx >= 0 ? list[msgIdx] : null;
  if (!msg || !msg.pending_updates) {
    return res.status(404).json({ detail: "Pending placement not found or already placed" });
  }

  const singleKind = req.body?.kind || null;
  if (singleKind && !VALID_DOC_KINDS.has(singleKind) && singleKind !== "docs") {
    return res.status(400).json({ detail: "Invalid artifact kind" });
  }
  const kindsFilter = singleKind ? [singleKind] : null;

  const { updatedKinds, versions } = await applyUpdatesToProject(req.params.pid, msg.pending_updates, {
    summaryNote: "Placed reviewed AI Chat proposal",
    projectName: msg.pending_project_name,
    kindsFilter,
  });

  msg.placements = (msg.placements || []).map((pl) => {
    if (!singleKind || pl.kind === singleKind) {
      return { ...pl, applied: true, version: versions[pl.kind] || pl.version };
    }
    return pl;
  });

  if (singleKind) {
    delete msg.pending_updates[singleKind];
  }
  const remaining = singleKind ? Object.keys(msg.pending_updates || {}).length : 0;
  if (!remaining) {
    msg.applied = true;
    delete msg.pending_updates;
    delete msg.pending_project_name;
  }

  await saveChatMessageRecord(req.params.pid, msgIdx, msg);
  res.json({
    ok: true,
    message: msg,
    updated_kinds: updatedKinds,
  });
});

app.delete("/api/projects/:pid/chat", async (req, res) => {
  DB.chats[req.params.pid] = [];
  await clearProjectChatRecords(req.params.pid);
  res.json({ ok: true });
});

// ========================
// SEPARATE MODULE MARKDOWN DOCS ENDPOINTS
// ========================

app.get("/api/projects/:pid/docs", (req, res) => {
  const p = req.project;
  const arts = DB.artifacts[req.params.pid] || {};
  const decs = DB.decisions[req.params.pid] || [];
  const customDocs = DB.module_docs[req.params.pid] || {};
  const modules = generateModuleMarkdowns(p, arts, decs, customDocs);
  res.json({ modules });
});

app.put("/api/projects/:pid/docs/:docKind", async (req, res) => {
  const docKind = String(req.params.docKind || "");
  if (!VALID_DOC_KINDS.has(docKind)) {
    return res.status(400).json({ detail: "Invalid document kind" });
  }
  const parsed = parseBody(moduleDocPutSchema, req, res);
  if (!parsed) return;

  const p = req.project;
  if (!DB.module_docs[req.params.pid]) DB.module_docs[req.params.pid] = {};
  const docEntry = {
    notes: parsed.notes,
    updated_at: new Date().toISOString(),
  };
  DB.module_docs[req.params.pid][docKind] = docEntry;
  await saveModuleDocRecord(req.params.pid, docKind, docEntry);

  const arts = DB.artifacts[req.params.pid] || {};
  const decs = DB.decisions[req.params.pid] || [];
  const modules = generateModuleMarkdowns(p, arts, decs, DB.module_docs[req.params.pid]);
  res.json({ ok: true, modules });
});

app.get("/api/projects/:pid/export/markdown/:docKind", (req, res) => {
  const p = req.project;
  const arts = DB.artifacts[req.params.pid] || {};
  const decs = DB.decisions[req.params.pid] || [];
  const customDocs = DB.module_docs[req.params.pid] || {};
  const modules = generateModuleMarkdowns(p, arts, decs, customDocs);
  const found = modules.find((m) => m.kind === req.params.docKind || m.filename === req.params.docKind);
  if (!found) return res.status(404).json({ detail: "Module markdown not found" });
  res.setHeader("Content-Type", "text/markdown; charset=utf-8");
  res.send(found.markdown);
});

// ========================
// ARTIFACTS ENDPOINTS
// ========================

app.get("/api/projects/:pid/artifacts/:kind", (req, res) => {
  if (!VALID_ARTIFACT_KINDS.has(req.params.kind)) {
    return res.status(400).json({ detail: "Invalid artifact kind" });
  }
  const arts = DB.artifacts[req.params.pid];
  if (!arts) return res.status(404).json({ detail: "Project artifacts not found" });
  const art = arts[req.params.kind];
  if (!art) return res.status(404).json({ detail: "Artifact not found" });
  res.json(art);
});

app.put("/api/projects/:pid/artifacts/:kind", async (req, res) => {
  if (!VALID_ARTIFACT_KINDS.has(req.params.kind)) {
    return res.status(400).json({ detail: "Invalid artifact kind" });
  }
  const parsed = parseBody(artifactPutSchema, req, res);
  if (!parsed) return;
  const { content, summary, version = true } = parsed;

  const arts = DB.artifacts[req.params.pid];
  if (!arts || !arts[req.params.kind]) {
    return res.status(404).json({ detail: "Artifact not found" });
  }

  const artObj = arts[req.params.kind];
  artObj.content = content;
  artObj.artifact.status = artObj.artifact.approved_version ? "changed" : "draft";
  artObj.artifact.needs_review = false;
  artObj.artifact.review_reason = null;
  artObj.artifact.updated_at = new Date().toISOString();

  if (version) {
    artObj.artifact.current_version = (artObj.artifact.current_version || 1) + 1;
    if (!DB.artifact_versions[req.params.pid]) DB.artifact_versions[req.params.pid] = {};
    if (!DB.artifact_versions[req.params.pid][req.params.kind]) DB.artifact_versions[req.params.pid][req.params.kind] = [];

    const newVer = {
      version_number: artObj.artifact.current_version,
      content,
      summary: summary || `Saved version ${artObj.artifact.current_version}`,
      created_at: new Date().toISOString(),
    };
    DB.artifact_versions[req.params.pid][req.params.kind].unshift(newVer);
    await appendArtifactVersionRecord(req.params.pid, req.params.kind, newVer);
  }
  await saveArtifactRecord(req.params.pid, req.params.kind, artObj);

  // Cross-artifact impact analysis (Phase 1 + Phase 2 downstream cascade)
  const impact = { artifacts: [], endpoints: 0, tasks: 0 };
  const flagDownstream = async (...kinds) => {
    for (const k of kinds) {
      if (arts[k] && k !== req.params.kind) {
        impact.artifacts.push(k);
        arts[k].artifact.needs_review = true;
        arts[k].artifact.review_reason = `Upstream ${req.params.kind} changed (v${artObj.artifact.current_version})`;
        await saveArtifactRecord(req.params.pid, k, arts[k]);
      }
    }
  };
  if (req.params.kind === "brief") {
    await flagDownstream("spec", "architecture", "deployment");
  } else if (req.params.kind === "spec") {
    await flagDownstream("features", "flows");
  } else if (req.params.kind === "features") {
    await flagDownstream("flows", "ui", "testing");
  } else if (req.params.kind === "architecture") {
    await flagDownstream("security", "deployment");
  } else if (req.params.kind === "schema") {
    impact.endpoints = arts.api?.content?.endpoints?.length || 0;
    await flagDownstream("api", "security", "testing", "deployment");
  } else if (req.params.kind === "api") {
    await flagDownstream("security", "testing");
  } else if (req.params.kind === "security") {
    await flagDownstream("deployment");
  } else if (req.params.kind === "flows") {
    await flagDownstream("ui", "testing");
  }

  res.json({ artifact: artObj.artifact, content: artObj.content, impact });
});

app.post("/api/projects/:pid/artifacts/:kind/approve", async (req, res) => {
  if (!VALID_ARTIFACT_KINDS.has(req.params.kind)) {
    return res.status(400).json({ detail: "Invalid artifact kind" });
  }
  const arts = DB.artifacts[req.params.pid];
  const artObj = arts?.[req.params.kind];
  if (!artObj) return res.status(404).json({ detail: "Artifact not found" });

  artObj.artifact.status = "approved";
  artObj.artifact.needs_review = false;
  artObj.artifact.review_reason = null;
  artObj.artifact.approved_version = artObj.artifact.current_version;
  artObj.artifact.approved_at = new Date().toISOString();
  artObj.approved_content = JSON.parse(JSON.stringify(artObj.content));

  if (!DB.decisions[req.params.pid]) DB.decisions[req.params.pid] = [];
  const dec = {
    id: `dec-${Date.now()}`,
    category: "approval",
    title: `Approved: ${req.params.kind.toUpperCase()}`,
    decision: typeof req.body?.note === "string" && req.body.note.trim()
      ? req.body.note.slice(0, 1000)
      : `Approved version ${artObj.artifact.current_version} of ${req.params.kind}.`,
    reasoning: "User manual sign-off",
    artifact_kind: req.params.kind,
    created_at: new Date().toISOString(),
  };
  DB.decisions[req.params.pid].unshift(dec);

  await saveArtifactRecord(req.params.pid, req.params.kind, artObj);
  await saveDecisionRecord(req.params.pid, dec);
  res.json({ ok: true, artifact: artObj.artifact });
});

app.post("/api/projects/:pid/artifacts/:kind/resolve-review", async (req, res) => {
  if (!VALID_ARTIFACT_KINDS.has(req.params.kind)) {
    return res.status(400).json({ detail: "Invalid artifact kind" });
  }
  const arts = DB.artifacts[req.params.pid];
  const artObj = arts?.[req.params.kind];
  if (artObj) {
    artObj.artifact.needs_review = false;
    artObj.artifact.review_reason = null;
    await saveArtifactRecord(req.params.pid, req.params.kind, artObj);
  }
  res.json({ ok: true });
});

app.get("/api/projects/:pid/artifacts/:kind/versions", (req, res) => {
  if (!VALID_ARTIFACT_KINDS.has(req.params.kind)) {
    return res.status(400).json({ detail: "Invalid artifact kind" });
  }
  const list = DB.artifact_versions[req.params.pid]?.[req.params.kind] || [];
  res.json(list);
});

app.post("/api/projects/:pid/artifacts/:kind/versions/:v/restore", async (req, res) => {
  if (!VALID_ARTIFACT_KINDS.has(req.params.kind)) {
    return res.status(400).json({ detail: "Invalid artifact kind" });
  }
  const vNum = parseInt(req.params.v, 10);
  const list = DB.artifact_versions[req.params.pid]?.[req.params.kind] || [];
  const target = list.find((item) => item.version_number === vNum);
  if (!target) return res.status(404).json({ detail: "Version not found" });

  const artObj = DB.artifacts[req.params.pid][req.params.kind];
  artObj.content = JSON.parse(JSON.stringify(target.content));
  artObj.artifact.current_version = (artObj.artifact.current_version || 1) + 1;
  artObj.artifact.updated_at = new Date().toISOString();

  const restoredVer = {
    version_number: artObj.artifact.current_version,
    content: artObj.content,
    summary: `Restored from v${vNum}`,
    created_at: new Date().toISOString(),
  };
  list.unshift(restoredVer);

  await saveArtifactRecord(req.params.pid, req.params.kind, artObj);
  await appendArtifactVersionRecord(req.params.pid, req.params.kind, restoredVer);
  res.json({ content: artObj.content, artifact: artObj.artifact });
});

app.post("/api/projects/:pid/items/resolve-review", async (req, res) => {
  const { type, id } = req.body || {};
  const arts = DB.artifacts[req.params.pid];
  let touchedKind = null;
  if (arts && type === "endpoint") {
    const ep = arts.api?.content?.endpoints?.find((x) => x.id === id);
    if (ep) {
      ep.needs_review = false;
      ep.review_reason = null;
      touchedKind = "api";
    }
  } else if (arts && type === "task") {
    const t = arts.roadmap?.content?.tasks?.find((x) => x.id === id);
    if (t) {
      t.needs_review = false;
      t.review_reason = null;
      touchedKind = "roadmap";
    }
  } else if (arts && type === "feature") {
    const f = arts.features?.content?.features?.find((x) => x.id === id);
    if (f) {
      f.needs_review = false;
      f.review_reason = null;
      touchedKind = "features";
    }
  } else if (arts && type === "test_case") {
    const tc = arts.testing?.content?.cases?.find((x) => x.id === id);
    if (tc) {
      tc.needs_review = false;
      tc.review_reason = null;
      touchedKind = "testing";
    }
  }
  if (touchedKind && arts?.[touchedKind]) {
    await saveArtifactRecord(req.params.pid, touchedKind, arts[touchedKind]);
  }
  res.json({ ok: true });
});

// ========================
// DECISIONS (ADRs)
// ========================

app.get("/api/projects/:pid/decisions", (req, res) => {
  const list = DB.decisions[req.params.pid] || [];
  res.json(list);
});

app.post("/api/projects/:pid/decisions", async (req, res) => {
  const parsed = parseBody(decisionCreateSchema, req, res);
  if (!parsed) return;

  const newDec = {
    id: `dec-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    title: parsed.title,
    category: parsed.category,
    decision: parsed.decision,
    reasoning: parsed.reasoning,
    artifact_kind: null,
    created_at: new Date().toISOString(),
  };

  if (!DB.decisions[req.params.pid]) DB.decisions[req.params.pid] = [];
  DB.decisions[req.params.pid].unshift(newDec);
  await saveDecisionRecord(req.params.pid, newDec);
  res.json(newDec);
});

// ========================
// TASKS (ROADMAP)
// ========================

app.patch("/api/projects/:pid/tasks/:taskId", async (req, res) => {
  const parsed = parseBody(taskPatchSchema, req, res);
  if (!parsed) return;

  const arts = DB.artifacts[req.params.pid];
  const roadmap = arts?.roadmap?.content?.tasks || [];
  const task = roadmap.find((t) => t.id === req.params.taskId);
  if (!task) return res.status(404).json({ detail: "Task not found" });

  Object.assign(task, parsed);
  if (arts?.roadmap) {
    arts.roadmap.artifact.updated_at = new Date().toISOString();
    await saveArtifactRecord(req.params.pid, "roadmap", arts.roadmap);
  }
  res.json(task);
});

// ========================
// SCHEMA DDL & EXPORTS
// GENERATED CODE (SQL / PRISMA) IS A PRO PAYWALL — Starter (free) plan keeps the
// visual ERD + validation but never receives generated DDL/Prisma payloads.
// ========================

function ddlLockedFor(req) {
  const planConfig = PLANS[req.user?.plan || "free"] || PLANS.free;
  return !planConfig.limits.ddl_exports;
}

app.post("/api/projects/:pid/schema/preview", (req, res) => {
  const schema = req.body?.content || {};
  const issues = validateSchema(schema);
  if (ddlLockedFor(req)) {
    return res.json({ sql: null, prisma: null, issues, ddl_locked: true });
  }
  const sql = generateSql(schema);
  const prisma = generatePrisma(schema);
  res.json({ sql, prisma, issues });
});

app.get("/api/projects/:pid/schema/code", (req, res) => {
  const arts = DB.artifacts[req.params.pid];
  const schema = arts?.schema?.content || {};
  const issues = validateSchema(schema);
  if (ddlLockedFor(req)) {
    return res.json({ sql: null, prisma: null, issues, ddl_locked: true });
  }
  const sql = generateSql(schema);
  const prisma = generatePrisma(schema);
  res.json({ sql, prisma, issues });
});

app.get("/api/projects/:pid/export/markdown", (req, res) => {
  const bundlePlan = PLANS[req.user?.plan || "free"] || PLANS.free;
  if (!bundlePlan.limits.bundle_export) {
    return res.status(403).json({
      code: "BUNDLE_EXPORT_LOCKED",
      detail: "The combined blueprint bundle unlocks on Pro. Individual module .md exports are available on every plan.",
    });
  }
  const p = req.project;
  const arts = DB.artifacts[req.params.pid] || {};
  const decs = DB.decisions[req.params.pid] || [];
  const customDocs = DB.module_docs[req.params.pid] || {};
  const md = generateBlueprintMarkdown(p, arts, decs, customDocs);
  res.setHeader("Content-Type", "text/markdown; charset=utf-8");
  res.send(md);
});

// ========================
// AI WORKFLOWS & JOBS (Single-Artifact Diff Review)
// ========================

const WORKFLOWS = [
  { id: "spec", label: "Create product specification", target: "spec", requires: ["brief"] },
  { id: "scope_review", label: "Review feature scope", target: "features", requires: ["spec"] },
  { id: "flows", label: "Generate user flows & branches", target: "flows", requires: ["spec", "features"] },
  { id: "ui", label: "Generate UI/UX wireframes & tokens", target: "ui", requires: ["features", "flows"] },
  { id: "architecture", label: "Propose architecture", target: "architecture", requires: ["spec"] },
  { id: "schema", label: "Generate database schema", target: "schema", requires: ["spec", "features"] },
  { id: "api", label: "Generate API contracts", target: "api", requires: ["features", "schema"] },
  { id: "security", label: "Run security controls & risk review", target: "security", requires: ["architecture", "api"] },
  { id: "tasks", label: "Create implementation tasks", target: "roadmap", requires: ["spec", "features"] },
  { id: "testing", label: "Generate unit, integration & E2E test plan", target: "testing", requires: ["features", "api"] },
  { id: "deployment", label: "Generate deployment guide, env catalog & CI/CD", target: "deployment", requires: ["architecture", "security"] },
];

app.get("/api/ai/workflows", authRequired, (req, res) => {
  res.json(WORKFLOWS);
});

const aiTestLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 12,
  detail: "Too many AI connection tests. Please wait a minute.",
});

app.get("/api/ai/providers", authRequired, (req, res) => {
  res.json(getPublicAiCapabilities());
});

app.post("/api/ai/test", authRequired, aiTestLimiter, async (req, res) => {
  try {
    const result = await testLlmConnection(req.body?.llm_config || null);
    res.json(result);
  } catch (err) {
    res.status(400).json({ ok: false, detail: err.message || "Failed to connect to AI endpoint" });
  }
});

app.get("/api/projects/:pid/ai/jobs", (req, res) => {
  const jobs = DB.ai_jobs[req.params.pid] || [];
  res.json(jobs);
});

app.get("/api/projects/:pid/ai/jobs/:id", (req, res) => {
  const jobs = DB.ai_jobs[req.params.pid] || [];
  const j = jobs.find((job) => job.id === req.params.id);
  if (!j) return res.status(404).json({ detail: "Job not found" });
  res.json(j);
});

app.post("/api/projects/:pid/ai/:workflow", aiRateLimiter, async (req, res) => {
  const wf = WORKFLOWS.find((w) => w.id === req.params.workflow);
  if (!wf) return res.status(404).json({ detail: "Workflow not found" });

  const llmConfig = req.body?.llm_config || null;
  const quota = await enforceDailyAiQuota(req, res, llmConfig);
  if (!quota.allowed) return;

  const start = Date.now();
  const p = req.project;
  const arts = DB.artifacts[req.params.pid] || {};
  const instructions = String(req.body?.instructions || "").slice(0, 8000);
  const prompt = instructions.trim() || `${wf.label} for ${p?.name || "this project"}: ${p?.description || ""}`;

  const plan = await runArchitectChat({
    message: prompt,
    project: p,
    existingArtifacts: arts,
    explicitTargets: [wf.target],
    isFreshProject: false,
    llmConfig,
  });

  const proposedOutput = plan.updates[wf.target] || arts[wf.target]?.content || {};
  const outStr = JSON.stringify(proposedOutput);

  const job = {
    id: `job-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    workflow: wf.id,
    workflow_id: wf.id,
    target_kind: wf.target,
    engine: plan.engine,
    status: "proposed",
    instructions,
    output: proposedOutput,
    notes: plan.reply,
    input_chars: prompt.length + 600,
    output_chars: outStr.length,
    duration_ms: Math.max(400, Date.now() - start),
    created_at: new Date().toISOString(),
  };

  if (!DB.ai_jobs[req.params.pid]) DB.ai_jobs[req.params.pid] = [];
  DB.ai_jobs[req.params.pid].unshift(job);
  await saveAiJobRecord(req.params.pid, job);

  res.json(job);
});

app.post("/api/projects/:pid/ai/jobs/:id/accept", async (req, res) => {
  const jobs = DB.ai_jobs[req.params.pid] || [];
  const j = jobs.find((job) => job.id === req.params.id);
  if (!j) return res.status(404).json({ detail: "Job not found" });

  if (req.body?.content !== undefined && (typeof req.body.content !== "object" || req.body.content === null || Array.isArray(req.body.content))) {
    return res.status(400).json({ detail: "Invalid artifact content payload" });
  }
  const contentToApply = req.body?.content || j.output;
  const arts = DB.artifacts[req.params.pid];
  const artObj = arts?.[j.target_kind];
  if (!artObj) return res.status(404).json({ detail: "Target artifact not found" });

  artObj.content = contentToApply;
  artObj.artifact.current_version = (artObj.artifact.current_version || 1) + 1;
  artObj.artifact.status = artObj.artifact.approved_version ? "changed" : "draft";
  artObj.artifact.updated_at = new Date().toISOString();

  j.status = "applied";

  if (!DB.decisions[req.params.pid]) DB.decisions[req.params.pid] = [];
  const dec = {
    id: `dec-${Date.now()}`,
    category: "ai",
    title: `Accepted AI proposal: ${j.workflow_id}`,
    decision: j.notes || `Applied AI generated proposal to ${j.target_kind}`,
    reasoning: j.instructions || "Accepted by user",
    artifact_kind: j.target_kind,
    created_at: new Date().toISOString(),
  };
  DB.decisions[req.params.pid].unshift(dec);

  await saveArtifactRecord(req.params.pid, j.target_kind, artObj);
  await saveAiJobRecord(req.params.pid, j);
  await saveDecisionRecord(req.params.pid, dec);
  res.json({ ok: true, artifact: artObj.artifact, impact: { artifacts: [j.target_kind] } });
});

app.post("/api/projects/:pid/ai/jobs/:id/discard", async (req, res) => {
  const jobs = DB.ai_jobs[req.params.pid] || [];
  const j = jobs.find((job) => job.id === req.params.id);
  if (j) {
    j.status = "discarded";
    await saveAiJobRecord(req.params.pid, j);
  }
  res.json({ ok: true });
});

// ========================
// BILLING & SAAS ENDPOINTS
// ========================

app.get("/api/billing/plans", (req, res) => {
  res.json({
    plans: PLANS,
    active_provider: "whop",
  });
});

app.get("/api/billing/subscription", authRequired, async (req, res) => {
  if (req.query.sync === "true") {
    await syncSubscriptionWithWhop(DB, req.user, persistBillingMutation);
  }
  const userPlan = req.user.plan || "free";
  const planConfig = PLANS[userPlan] || PLANS.free;
  const activeProjects = DB.projects.filter(
    (p) => p.user_id === req.user.id && p.status !== "archived" && !p.is_sample
  );
  const userTransactions = (DB.transactions || []).filter((tx) => tx.user_id === req.user.id);
  const aiUsedToday = await getDailyAiUsage(req.user.id);

  res.json({
    plan: userPlan,
    plan_name: planConfig.name,
    subscription: req.user.subscription || null,
    usage: {
      active_projects: activeProjects.length,
      max_projects: Number.isFinite(planConfig.limits.max_active_projects)
        ? planConfig.limits.max_active_projects
        : null,
      ai_used_today: aiUsedToday,
      ai_daily_limit: planConfig.limits.daily_ai_requests ?? 20,
    },
    limits: planConfig.limits,
    transactions: userTransactions,
  });
});

app.post("/api/billing/sync", authRequired, async (req, res) => {
  const result = await syncSubscriptionWithWhop(DB, req.user, persistBillingMutation);
  res.json({
    success: true,
    plan: result.plan,
    subscription: result.subscription,
    synced: result.synced,
  });
});

app.post("/api/billing/checkout", authRequired, checkoutLimiter, async (req, res) => {
  const parsed = parseBody(checkoutSchema, req, res);
  if (!parsed) return;
  try {
    const { plan, interval, redirect_url } = parsed;
    const session = await createCheckoutSession({
      user: req.user,
      planId: plan,
      interval,
      redirectUrl: redirect_url,
    });
    res.json(session);
  } catch (err) {
    res.status(400).json({ detail: err.message || "Failed to create checkout session" });
  }
});

app.post("/api/billing/webhook/whop", async (req, res) => {
  const secret = process.env.WHOP_WEBHOOK_SECRET;

  if (secret) {
    const verification = verifyWhopWebhookSignature(req.rawBody, req.headers, secret);
    if (!verification.valid) {
      console.warn("[Whop Webhook] Cryptographic signature check rejected:", verification.reason);
      return res.status(401).json({ error: "Invalid signature", detail: verification.reason });
    }
  } else if (IS_PROD) {
    console.error("[Whop Webhook] FATAL: WHOP_WEBHOOK_SECRET not set in production");
    return res.status(500).json({ error: "Webhook secret key not configured" });
  }

  try {
    const headerWebhookId = String(req.headers["webhook-id"] || "");
    const result = await handleWhopWebhookEvent(DB, req.body, persistBillingMutation, headerWebhookId);
    res.json({ received: true, ...result });
  } catch (err) {
    console.error("Error processing Whop webhook:", err);
    res.status(500).json({ error: "Internal webhook processing error" });
  }
});

app.get("/api/billing/portal", authRequired, async (req, res) => {
  try {
    const portalUrl = await getCustomerPortalUrl(req.user.subscription);
    res.json({ portal_url: portalUrl, message: "Manage subscriptions on Whop billing portal" });
  } catch (err) {
    res.json({ portal_url: "https://whop.com/billing", message: "Manage subscriptions on Whop billing portal" });
  }
});

app.get("/api/health", async (req, res) => {
  const database = await getDatabaseHealth();
  res.json({
    ok: database.ok,
    env: IS_PROD ? "production" : "development",
    database,
  });
});

// --- Production Static SPA Bundle Serving ---
const DIST_DIR = path.resolve(__dirname, "..", "dist");
if (fs.existsSync(DIST_DIR)) {
  app.use(express.static(DIST_DIR));
  app.use((req, res, next) => {
    if ((req.method === "GET" || req.method === "HEAD") && !req.path.startsWith("/api")) {
      return res.sendFile(path.join(DIST_DIR, "index.html"));
    }
    next();
  });
}

// --- Global JSON Error Handler ---
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err?.type === "entity.parse.failed" || err instanceof SyntaxError) {
    return res.status(400).json({ detail: "Malformed JSON request body" });
  }
  if (err?.type === "entity.too.large") {
    return res.status(413).json({ detail: "Request payload exceeds 5MB limit" });
  }
  console.error("[Server Error]", err);
  return res.status(err?.status || 500).json({
    detail: IS_PROD ? "Internal server error" : err?.message || "Internal server error",
  });
});

const PORT = process.env.PORT || 3001;

export function startServer(port = PORT) {
  const server = app.listen(port, () => {
    console.log(`Skemat API Server listening on http://localhost:${port} [${IS_PROD ? "production" : "development"}]`);
  });

  const shutdown = (signal) => {
    console.log(`[Shutdown] Received ${signal}, draining connections and closing database...`);
    server.close(async () => {
      await closeDatabase();
      process.exit(0);
    });
    setTimeout(async () => {
      await closeDatabase();
      process.exit(1);
    }, 8000).unref();
  };

  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
  return server;
}

export { app, DB };

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  startServer();
}
