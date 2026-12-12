import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const { Pool, Client } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Auto-load .env in Node 20.6+ (skip in isolated unit tests so test suites don't hit production Neon)
if (process.env.NODE_ENV !== "test") {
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
}

const USE_POSTGRES = Boolean(
  process.env.DATABASE_URL &&
    !(process.env.NODE_ENV === "test" && process.env.DATABASE_PATH && process.env.TEST_POSTGRES !== "true")
);

function normalizeNeonConnectionString(rawUrl) {
  if (!rawUrl) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.searchParams.get("sslmode") === "require") {
      parsed.searchParams.set("sslmode", "verify-full");
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function hashToken(rawToken) {
  return crypto.createHash("sha256").update(String(rawToken)).digest("hex");
}

function safeJsonParse(str, fallback) {
  if (!str) return fallback;
  if (typeof str === "object") return str;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

// ============================================================================
// ENGINE INITIALIZATION (Neon Postgres primary, SQLite WAL fallback)
// ============================================================================

let pgPool = null;
let pgSchemaReady = false;
let sqlite = null;
let SQLITE_PATH = "";
const LEGACY_JSON_PATH = path.join(__dirname, "db.json");

let sqliteStmts = null;

if (USE_POSTGRES) {
  pgPool = new Pool({
    connectionString: normalizeNeonConnectionString(process.env.DATABASE_URL),
    max: Number(process.env.PG_POOL_MAX || 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
  });

  pgPool.on("error", (err) => {
    console.error("[Neon Postgres] Unexpected idle pool client error:", err.message);
  });
} else {
  const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
  const defaultDbName = fs.existsSync(path.join(DATA_DIR, "skemat.sqlite"))
    ? "skemat.sqlite"
    : fs.existsSync(path.join(DATA_DIR, "formora.sqlite"))
    ? "formora.sqlite"
    : "skemat.sqlite";
  SQLITE_PATH = process.env.DATABASE_PATH || path.join(DATA_DIR, defaultDbName);

  const sqliteDir = path.dirname(SQLITE_PATH);
  if (SQLITE_PATH !== ":memory:" && !fs.existsSync(sqliteDir)) {
    fs.mkdirSync(sqliteDir, { recursive: true });
  }

  sqlite = new DatabaseSync(SQLITE_PATH);
  sqlite.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
  `);

  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT,
      name TEXT NOT NULL,
      picture TEXT,
      auth_provider TEXT NOT NULL DEFAULT 'password',
      plan TEXT NOT NULL DEFAULT 'free',
      email_verified INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS refresh_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ai_usage_daily (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      day TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, day)
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      is_sample INTEGER NOT NULL DEFAULT 0,
      archived_at TEXT,
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      current_version INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'draft',
      needs_review INTEGER NOT NULL DEFAULT 0,
      review_reason TEXT,
      approved_version INTEGER,
      approved_at TEXT,
      content_json TEXT NOT NULL DEFAULT '{}',
      approved_content_json TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(project_id, kind)
    );

    CREATE TABLE IF NOT EXISTS artifact_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      version_number INTEGER NOT NULL,
      content_json TEXT NOT NULL DEFAULT '{}',
      summary TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS decisions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'architecture',
      decision TEXT NOT NULL,
      reasoning TEXT,
      artifact_kind TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ai_jobs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      workflow_id TEXT NOT NULL,
      target_kind TEXT NOT NULL,
      instructions TEXT,
      status TEXT NOT NULL,
      job_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      msg_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS module_docs (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      doc_kind TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, doc_kind)
    );

    CREATE TABLE IF NOT EXISTS subscriptions (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      subscription_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      event_name TEXT NOT NULL,
      amount INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'USD',
      status TEXT NOT NULL,
      invoice_url TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS processed_webhooks (
      event_id TEXT PRIMARY KEY,
      processed_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_projects_user_id ON projects(user_id);
    CREATE INDEX IF NOT EXISTS idx_artifacts_project_id ON artifacts(project_id);
    CREATE INDEX IF NOT EXISTS idx_versions_project_kind ON artifact_versions(project_id, kind);
    CREATE INDEX IF NOT EXISTS idx_decisions_project_id ON decisions(project_id);
    CREATE INDEX IF NOT EXISTS idx_ai_jobs_project_id ON ai_jobs(project_id);
    CREATE INDEX IF NOT EXISTS idx_chat_project_seq ON chat_messages(project_id, seq);
    CREATE INDEX IF NOT EXISTS idx_refresh_user_id ON refresh_tokens(user_id);
    CREATE INDEX IF NOT EXISTS idx_reset_user_id ON password_reset_tokens(user_id);
    CREATE INDEX IF NOT EXISTS idx_tx_user_id ON transactions(user_id);
  `);

  try {
    const userCols = sqlite.prepare("PRAGMA table_info(users)").all();
    if (!userCols.some((c) => c.name === "email_verified")) {
      sqlite.exec("ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0");
    }
  } catch {
    // Column already exists
  }

  sqliteStmts = {
    upsertUser: sqlite.prepare(`
      INSERT INTO users (id, email, password_hash, name, picture, auth_provider, plan, email_verified, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        email = excluded.email,
        password_hash = excluded.password_hash,
        name = excluded.name,
        picture = excluded.picture,
        auth_provider = excluded.auth_provider,
        plan = excluded.plan,
        email_verified = excluded.email_verified,
        updated_at = excluded.updated_at
    `),
    upsertProject: sqlite.prepare(`
      INSERT INTO projects (id, user_id, name, description, status, is_sample, archived_at, meta_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        user_id = excluded.user_id,
        name = excluded.name,
        description = excluded.description,
        status = excluded.status,
        is_sample = excluded.is_sample,
        archived_at = excluded.archived_at,
        meta_json = excluded.meta_json,
        updated_at = excluded.updated_at
    `),
    upsertArtifact: sqlite.prepare(`
      INSERT INTO artifacts (
        id, project_id, kind, current_version, status, needs_review, review_reason,
        approved_version, approved_at, content_json, approved_content_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, kind) DO UPDATE SET
        current_version = excluded.current_version,
        status = excluded.status,
        needs_review = excluded.needs_review,
        review_reason = excluded.review_reason,
        approved_version = excluded.approved_version,
        approved_at = excluded.approved_at,
        content_json = excluded.content_json,
        approved_content_json = excluded.approved_content_json,
        updated_at = excluded.updated_at
    `),
    insertVersion: sqlite.prepare(`
      INSERT INTO artifact_versions (project_id, kind, version_number, content_json, summary, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
    upsertDecision: sqlite.prepare(`
      INSERT OR REPLACE INTO decisions (id, project_id, title, category, decision, reasoning, artifact_kind, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    upsertAiJob: sqlite.prepare(`
      INSERT OR REPLACE INTO ai_jobs (id, project_id, workflow_id, target_kind, instructions, status, job_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    upsertChat: sqlite.prepare(`
      INSERT OR REPLACE INTO chat_messages (id, project_id, seq, role, content, msg_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `),
    upsertModuleDoc: sqlite.prepare(`
      INSERT INTO module_docs (project_id, doc_kind, notes, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(project_id, doc_kind) DO UPDATE SET
        notes = excluded.notes,
        updated_at = excluded.updated_at
    `),
    upsertSubscription: sqlite.prepare(`
      INSERT INTO subscriptions (user_id, subscription_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        subscription_json = excluded.subscription_json,
        updated_at = excluded.updated_at
    `),
    insertTransaction: sqlite.prepare(`
      INSERT OR IGNORE INTO transactions (id, user_id, event_name, amount, currency, status, invoice_url, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    insertWebhook: sqlite.prepare(`
      INSERT OR IGNORE INTO processed_webhooks (event_id, processed_at)
      VALUES (?, ?)
    `),
  };
}

// ============================================================================
// NEON POSTGRES DDL MIGRATION (Runs over DATABASE_URL_UNPOOLED)
// ============================================================================

const POSTGRES_DDL = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    password_hash TEXT,
    name TEXT NOT NULL,
    picture TEXT,
    auth_provider TEXT NOT NULL DEFAULT 'password',
    plan TEXT NOT NULL DEFAULT 'free',
    email_verified INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users (LOWER(email));

  CREATE TABLE IF NOT EXISTS refresh_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS password_reset_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ai_usage_daily (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, day)
  );

  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    is_sample INTEGER NOT NULL DEFAULT 0,
    archived_at TEXT,
    meta_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    current_version INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'draft',
    needs_review INTEGER NOT NULL DEFAULT 0,
    review_reason TEXT,
    approved_version INTEGER,
    approved_at TEXT,
    content_json TEXT NOT NULL DEFAULT '{}',
    approved_content_json TEXT,
    updated_at TEXT NOT NULL,
    UNIQUE(project_id, kind)
  );

  CREATE TABLE IF NOT EXISTS artifact_versions (
    id BIGSERIAL PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    version_number INTEGER NOT NULL,
    content_json TEXT NOT NULL DEFAULT '{}',
    summary TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS decisions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'architecture',
    decision TEXT NOT NULL,
    reasoning TEXT,
    artifact_kind TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ai_jobs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    workflow_id TEXT NOT NULL,
    target_kind TEXT NOT NULL,
    instructions TEXT,
    status TEXT NOT NULL,
    job_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS chat_messages (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    msg_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS module_docs (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    doc_kind TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (project_id, doc_kind)
  );

  CREATE TABLE IF NOT EXISTS subscriptions (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    subscription_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS transactions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    event_name TEXT NOT NULL,
    amount INTEGER NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'USD',
    status TEXT NOT NULL,
    invoice_url TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS app_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS processed_webhooks (
    event_id TEXT PRIMARY KEY,
    processed_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_projects_user_id ON projects(user_id);
  CREATE INDEX IF NOT EXISTS idx_artifacts_project_id ON artifacts(project_id);
  CREATE INDEX IF NOT EXISTS idx_versions_project_kind ON artifact_versions(project_id, kind);
  CREATE INDEX IF NOT EXISTS idx_decisions_project_id ON decisions(project_id);
  CREATE INDEX IF NOT EXISTS idx_ai_jobs_project_id ON ai_jobs(project_id);
  CREATE INDEX IF NOT EXISTS idx_chat_project_seq ON chat_messages(project_id, seq);
  CREATE INDEX IF NOT EXISTS idx_refresh_user_id ON refresh_tokens(user_id);
  CREATE INDEX IF NOT EXISTS idx_reset_user_id ON password_reset_tokens(user_id);
  CREATE INDEX IF NOT EXISTS idx_tx_user_id ON transactions(user_id);
`;

async function ensurePostgresSchema() {
  if (!USE_POSTGRES || pgSchemaReady) return;
  const migrationUrl = normalizeNeonConnectionString(
    process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL
  );
  const directClient = new Client({
    connectionString: migrationUrl,
    connectionTimeoutMillis: 15_000,
  });
  await directClient.connect();
  try {
    await directClient.query(POSTGRES_DDL);
    pgSchemaReady = true;
  } finally {
    await directClient.end();
  }
}

async function withPgTransaction(fn) {
  const client = await pgPool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Ignore rollback errors
    }
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// TARGETED INCREMENTAL WRITE OPERATIONS
// ============================================================================

async function pgUpsertUser(executor, u) {
  const now = new Date().toISOString();
  await executor.query(
    `INSERT INTO users (id, email, password_hash, name, picture, auth_provider, plan, email_verified, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT(id) DO UPDATE SET
       email = EXCLUDED.email,
       password_hash = EXCLUDED.password_hash,
       name = EXCLUDED.name,
       picture = EXCLUDED.picture,
       auth_provider = EXCLUDED.auth_provider,
       plan = EXCLUDED.plan,
       email_verified = EXCLUDED.email_verified,
       updated_at = EXCLUDED.updated_at`,
    [
      u.id,
      u.email,
      u.password_hash || null,
      u.name || "Builder",
      u.picture || null,
      u.auth_provider || "password",
      u.plan || "free",
      u.email_verified ? 1 : 0,
      u.created_at || now,
      u.updated_at || now,
    ]
  );
}

async function pgUpsertProject(executor, p) {
  const now = new Date().toISOString();
  const meta = {
    brief_status: p.brief_status || "draft",
    ai_usage: p.ai_usage || { jobs: 0, chars: 0 },
  };
  await executor.query(
    `INSERT INTO projects (id, user_id, name, description, status, is_sample, archived_at, meta_json, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT(id) DO UPDATE SET
       user_id = EXCLUDED.user_id,
       name = EXCLUDED.name,
       description = EXCLUDED.description,
       status = EXCLUDED.status,
       is_sample = EXCLUDED.is_sample,
       archived_at = EXCLUDED.archived_at,
       meta_json = EXCLUDED.meta_json,
       updated_at = EXCLUDED.updated_at`,
    [
      p.id,
      p.user_id || null,
      p.name || "Untitled Project",
      p.description || "",
      p.status || "active",
      p.is_sample ? 1 : 0,
      p.archived_at || null,
      JSON.stringify(meta),
      p.created_at || now,
      p.updated_at || now,
    ]
  );
}

async function pgUpsertArtifact(executor, projectId, kind, entry) {
  const now = new Date().toISOString();
  const meta = entry.artifact || {};
  await executor.query(
    `INSERT INTO artifacts (
       id, project_id, kind, current_version, status, needs_review, review_reason,
       approved_version, approved_at, content_json, approved_content_json, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT(project_id, kind) DO UPDATE SET
       current_version = EXCLUDED.current_version,
       status = EXCLUDED.status,
       needs_review = EXCLUDED.needs_review,
       review_reason = EXCLUDED.review_reason,
       approved_version = EXCLUDED.approved_version,
       approved_at = EXCLUDED.approved_at,
       content_json = EXCLUDED.content_json,
       approved_content_json = EXCLUDED.approved_content_json,
       updated_at = EXCLUDED.updated_at`,
    [
      meta.id || `art-${projectId}-${kind}`,
      projectId,
      kind,
      meta.current_version || 1,
      meta.status || "draft",
      meta.needs_review ? 1 : 0,
      meta.review_reason || null,
      meta.approved_version ?? null,
      meta.approved_at || null,
      JSON.stringify(entry.content || {}),
      entry.approved_content ? JSON.stringify(entry.approved_content) : null,
      meta.updated_at || now,
    ]
  );
}

async function pgInsertVersion(executor, projectId, kind, versionEntry) {
  const now = new Date().toISOString();
  await executor.query(
    `INSERT INTO artifact_versions (project_id, kind, version_number, content_json, summary, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      projectId,
      kind,
      versionEntry.version_number || 1,
      JSON.stringify(versionEntry.content || {}),
      versionEntry.summary || "",
      versionEntry.created_at || now,
    ]
  );
}

async function pgUpsertDecision(executor, projectId, d) {
  const now = new Date().toISOString();
  await executor.query(
    `INSERT INTO decisions (id, project_id, title, category, decision, reasoning, artifact_kind, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT(id) DO UPDATE SET
       title = EXCLUDED.title,
       category = EXCLUDED.category,
       decision = EXCLUDED.decision,
       reasoning = EXCLUDED.reasoning,
       artifact_kind = EXCLUDED.artifact_kind`,
    [
      d.id || `dec-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      projectId,
      d.title || "Decision",
      d.category || "architecture",
      d.decision || "",
      d.reasoning || "",
      d.artifact_kind || null,
      d.created_at || now,
    ]
  );
}

async function pgUpsertAiJob(executor, projectId, j) {
  const now = new Date().toISOString();
  await executor.query(
    `INSERT INTO ai_jobs (id, project_id, workflow_id, target_kind, instructions, status, job_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT(id) DO UPDATE SET
       workflow_id = EXCLUDED.workflow_id,
       target_kind = EXCLUDED.target_kind,
       instructions = EXCLUDED.instructions,
       status = EXCLUDED.status,
       job_json = EXCLUDED.job_json`,
    [
      j.id || `job-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      projectId,
      j.workflow_id || j.workflow || "spec",
      j.target_kind || "spec",
      j.instructions || "",
      j.status || "proposed",
      JSON.stringify(j),
      j.created_at || now,
    ]
  );
}

async function pgUpsertChat(executor, projectId, seq, m) {
  const now = new Date().toISOString();
  await executor.query(
    `INSERT INTO chat_messages (id, project_id, seq, role, content, msg_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT(id) DO UPDATE SET
       seq = EXCLUDED.seq,
       role = EXCLUDED.role,
       content = EXCLUDED.content,
       msg_json = EXCLUDED.msg_json`,
    [
      m.id || `msg-${projectId}-${seq}`,
      projectId,
      seq,
      m.role || "user",
      m.content || "",
      JSON.stringify(m),
      m.created_at || now,
    ]
  );
}

async function pgUpsertModuleDoc(executor, projectId, docKind, docObj) {
  const now = new Date().toISOString();
  await executor.query(
    `INSERT INTO module_docs (project_id, doc_kind, notes, updated_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT(project_id, doc_kind) DO UPDATE SET
       notes = EXCLUDED.notes,
       updated_at = EXCLUDED.updated_at`,
    [projectId, docKind, docObj?.notes || "", docObj?.updated_at || now]
  );
}

async function pgUpsertSubscription(executor, userId, sub) {
  const now = new Date().toISOString();
  if (!sub) {
    await executor.query("DELETE FROM subscriptions WHERE user_id = $1", [userId]);
    return;
  }
  await executor.query(
    `INSERT INTO subscriptions (user_id, subscription_json, updated_at)
     VALUES ($1, $2, $3)
     ON CONFLICT(user_id) DO UPDATE SET
       subscription_json = EXCLUDED.subscription_json,
       updated_at = EXCLUDED.updated_at`,
    [userId, JSON.stringify(sub), sub.updated_at || now]
  );
}

async function pgInsertTransaction(executor, tx) {
  const now = new Date().toISOString();
  await executor.query(
    `INSERT INTO transactions (id, user_id, event_name, amount, currency, status, invoice_url, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT(id) DO NOTHING`,
    [
      tx.id,
      tx.user_id,
      tx.event_name || "payment",
      tx.amount || 0,
      tx.currency || "USD",
      tx.status || "succeeded",
      tx.receipt_url || tx.invoice_url || null,
      tx.created_at || now,
    ]
  );
}

async function pgMarkWebhook(executor, eventId) {
  const now = new Date().toISOString();
  await executor.query(
    `INSERT INTO processed_webhooks (event_id, processed_at)
     VALUES ($1, $2)
     ON CONFLICT(event_id) DO NOTHING`,
    [String(eventId), now]
  );
}

export async function saveUserRecord(u) {
  if (USE_POSTGRES) {
    return pgUpsertUser(pgPool, u);
  }
  const now = new Date().toISOString();
  sqliteStmts.upsertUser.run(
    u.id,
    u.email,
    u.password_hash || null,
    u.name || "Builder",
    u.picture || null,
    u.auth_provider || "password",
    u.plan || "free",
    u.email_verified ? 1 : 0,
    u.created_at || now,
    u.updated_at || now
  );
}

export async function deleteUserRecord(userId) {
  if (USE_POSTGRES) {
    await pgPool.query("DELETE FROM users WHERE id = $1", [userId]);
    return;
  }
  sqlite.prepare("DELETE FROM users WHERE id = ?").run(userId);
}

export async function saveProjectRecord(p) {
  if (USE_POSTGRES) {
    return pgUpsertProject(pgPool, p);
  }
  const now = new Date().toISOString();
  const meta = {
    brief_status: p.brief_status || "draft",
    ai_usage: p.ai_usage || { jobs: 0, chars: 0 },
  };
  sqliteStmts.upsertProject.run(
    p.id,
    p.user_id || null,
    p.name || "Untitled Project",
    p.description || "",
    p.status || "active",
    p.is_sample ? 1 : 0,
    p.archived_at || null,
    JSON.stringify(meta),
    p.created_at || now,
    p.updated_at || now
  );
}

export async function deleteProjectRecord(projectId) {
  if (USE_POSTGRES) {
    await pgPool.query("DELETE FROM projects WHERE id = $1", [projectId]);
    return;
  }
  sqlite.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
}

export async function saveArtifactRecord(projectId, kind, entry) {
  if (USE_POSTGRES) {
    return pgUpsertArtifact(pgPool, projectId, kind, entry);
  }
  const now = new Date().toISOString();
  const meta = entry.artifact || {};
  sqliteStmts.upsertArtifact.run(
    meta.id || `art-${projectId}-${kind}`,
    projectId,
    kind,
    meta.current_version || 1,
    meta.status || "draft",
    meta.needs_review ? 1 : 0,
    meta.review_reason || null,
    meta.approved_version ?? null,
    meta.approved_at || null,
    JSON.stringify(entry.content || {}),
    entry.approved_content ? JSON.stringify(entry.approved_content) : null,
    meta.updated_at || now
  );
}

export async function appendArtifactVersionRecord(projectId, kind, versionEntry) {
  if (USE_POSTGRES) {
    return pgInsertVersion(pgPool, projectId, kind, versionEntry);
  }
  const now = new Date().toISOString();
  sqliteStmts.insertVersion.run(
    projectId,
    kind,
    versionEntry.version_number || 1,
    JSON.stringify(versionEntry.content || {}),
    versionEntry.summary || "",
    versionEntry.created_at || now
  );
}

export async function saveDecisionRecord(projectId, d) {
  if (USE_POSTGRES) {
    return pgUpsertDecision(pgPool, projectId, d);
  }
  const now = new Date().toISOString();
  sqliteStmts.upsertDecision.run(
    d.id || `dec-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    projectId,
    d.title || "Decision",
    d.category || "architecture",
    d.decision || "",
    d.reasoning || "",
    d.artifact_kind || null,
    d.created_at || now
  );
}

export async function saveAiJobRecord(projectId, j) {
  if (USE_POSTGRES) {
    return pgUpsertAiJob(pgPool, projectId, j);
  }
  const now = new Date().toISOString();
  sqliteStmts.upsertAiJob.run(
    j.id || `job-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    projectId,
    j.workflow_id || j.workflow || "spec",
    j.target_kind || "spec",
    j.instructions || "",
    j.status || "proposed",
    JSON.stringify(j),
    j.created_at || now
  );
}

export async function saveChatMessageRecord(projectId, seq, m) {
  if (USE_POSTGRES) {
    return pgUpsertChat(pgPool, projectId, seq, m);
  }
  const now = new Date().toISOString();
  sqliteStmts.upsertChat.run(
    m.id || `msg-${projectId}-${seq}`,
    projectId,
    seq,
    m.role || "user",
    m.content || "",
    JSON.stringify(m),
    m.created_at || now
  );
}

export async function clearProjectChatRecords(projectId) {
  if (USE_POSTGRES) {
    await pgPool.query("DELETE FROM chat_messages WHERE project_id = $1", [projectId]);
    return;
  }
  sqlite.prepare("DELETE FROM chat_messages WHERE project_id = ?").run(projectId);
}

export async function saveModuleDocRecord(projectId, docKind, docObj) {
  if (USE_POSTGRES) {
    return pgUpsertModuleDoc(pgPool, projectId, docKind, docObj);
  }
  const now = new Date().toISOString();
  sqliteStmts.upsertModuleDoc.run(projectId, docKind, docObj?.notes || "", docObj?.updated_at || now);
}

export async function saveSubscriptionRecord(userId, sub) {
  if (USE_POSTGRES) {
    return pgUpsertSubscription(pgPool, userId, sub);
  }
  const now = new Date().toISOString();
  if (!sub) {
    sqlite.prepare("DELETE FROM subscriptions WHERE user_id = ?").run(userId);
    return;
  }
  sqliteStmts.upsertSubscription.run(userId, JSON.stringify(sub), sub.updated_at || now);
}

export async function saveTransactionRecord(tx) {
  if (USE_POSTGRES) {
    return pgInsertTransaction(pgPool, tx);
  }
  const now = new Date().toISOString();
  sqliteStmts.insertTransaction.run(
    tx.id,
    tx.user_id,
    tx.event_name || "payment",
    tx.amount || 0,
    tx.currency || "USD",
    tx.status || "succeeded",
    tx.receipt_url || tx.invoice_url || null,
    tx.created_at || now
  );
}

export async function markWebhookProcessed(eventId) {
  if (USE_POSTGRES) {
    return pgMarkWebhook(pgPool, eventId);
  }
  const now = new Date().toISOString();
  sqliteStmts.insertWebhook.run(String(eventId), now);
}

/**
 * Persist a complete newly-created or bulk-updated project graph atomically in a single transaction
 * without touching any other tenant's data.
 */
export async function persistProjectBundle(project, { artifacts, versions, decisions, chats, moduleDocs } = {}) {
  if (USE_POSTGRES) {
    return withPgTransaction(async (client) => {
      await pgUpsertProject(client, project);
      if (artifacts) {
        for (const [kind, entry] of Object.entries(artifacts)) {
          if (entry) await pgUpsertArtifact(client, project.id, kind, entry);
        }
      }
      if (versions) {
        for (const [kind, list] of Object.entries(versions)) {
          for (const v of list || []) {
            await pgInsertVersion(client, project.id, kind, v);
          }
        }
      }
      if (decisions) {
        for (const d of decisions) {
          await pgUpsertDecision(client, project.id, d);
        }
      }
      if (chats) {
        for (let idx = 0; idx < chats.length; idx++) {
          await pgUpsertChat(client, project.id, idx, chats[idx]);
        }
      }
      if (moduleDocs) {
        for (const [docKind, val] of Object.entries(moduleDocs)) {
          await pgUpsertModuleDoc(client, project.id, docKind, val);
        }
      }
    });
  }

  sqlite.exec("BEGIN IMMEDIATE");
  try {
    await saveProjectRecord(project);
    if (artifacts) {
      for (const [kind, entry] of Object.entries(artifacts)) {
        if (entry) await saveArtifactRecord(project.id, kind, entry);
      }
    }
    if (versions) {
      for (const [kind, list] of Object.entries(versions)) {
        for (const v of list || []) {
          await appendArtifactVersionRecord(project.id, kind, v);
        }
      }
    }
    if (decisions) {
      for (const d of decisions) {
        await saveDecisionRecord(project.id, d);
      }
    }
    if (chats) {
      for (let idx = 0; idx < chats.length; idx++) {
        await saveChatMessageRecord(project.id, idx, chats[idx]);
      }
    }
    if (moduleDocs) {
      for (const [docKind, val] of Object.entries(moduleDocs)) {
        await saveModuleDocRecord(project.id, docKind, val);
      }
    }
    sqlite.exec("COMMIT");
  } catch (err) {
    sqlite.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Atomic transaction wrapper for billing webhook mutations (user + subscription + transaction + webhook id).
 */
export async function persistBillingMutation({ user, subscription, transaction, webhookEventId }) {
  if (USE_POSTGRES) {
    return withPgTransaction(async (client) => {
      if (user) await pgUpsertUser(client, user);
      if (user && subscription !== undefined) await pgUpsertSubscription(client, user.id, subscription);
      if (transaction) await pgInsertTransaction(client, transaction);
      if (webhookEventId) await pgMarkWebhook(client, webhookEventId);
    });
  }

  sqlite.exec("BEGIN IMMEDIATE");
  try {
    if (user) await saveUserRecord(user);
    if (user && subscription !== undefined) await saveSubscriptionRecord(user.id, subscription);
    if (transaction) await saveTransactionRecord(transaction);
    if (webhookEventId) await markWebhookProcessed(webhookEventId);
    sqlite.exec("COMMIT");
  } catch (err) {
    sqlite.exec("ROLLBACK");
    throw err;
  }
}

/**
 * One-time migration/seed helper (used only on initial empty DB boot, never on hot request paths).
 */
export async function persistStateToDatabase(DB) {
  if (USE_POSTGRES) {
    return withPgTransaction(async (client) => {
      const validUserIdSet = new Set();
      for (const u of DB.users || []) {
        await pgUpsertUser(client, u);
        validUserIdSet.add(u.id);
      }

      const validProjSet = new Set();
      for (const p of DB.projects || []) {
        const ownerId = p.user_id && validUserIdSet.has(p.user_id) ? p.user_id : null;
        await pgUpsertProject(client, { ...p, user_id: ownerId });
        validProjSet.add(p.id);
      }

      for (const [pid, arts] of Object.entries(DB.artifacts || {})) {
        if (!validProjSet.has(pid) || !arts) continue;
        for (const [kind, entry] of Object.entries(arts)) {
          if (entry) await pgUpsertArtifact(client, pid, kind, entry);
        }
      }

      for (const [pid, byKind] of Object.entries(DB.artifact_versions || {})) {
        if (!validProjSet.has(pid) || !byKind) continue;
        for (const [kind, list] of Object.entries(byKind)) {
          for (const v of list || []) {
            await pgInsertVersion(client, pid, kind, v);
          }
        }
      }

      for (const [pid, list] of Object.entries(DB.decisions || {})) {
        if (!validProjSet.has(pid)) continue;
        for (const d of list || []) await pgUpsertDecision(client, pid, d);
      }

      for (const [pid, list] of Object.entries(DB.ai_jobs || {})) {
        if (!validProjSet.has(pid)) continue;
        for (const j of list || []) await pgUpsertAiJob(client, pid, j);
      }

      for (const [pid, list] of Object.entries(DB.chats || {})) {
        if (!validProjSet.has(pid)) continue;
        for (let idx = 0; idx < (list || []).length; idx++) {
          await pgUpsertChat(client, pid, idx, list[idx]);
        }
      }

      for (const [pid, docMap] of Object.entries(DB.module_docs || {})) {
        if (!validProjSet.has(pid) || !docMap) continue;
        for (const [docKind, val] of Object.entries(docMap)) {
          await pgUpsertModuleDoc(client, pid, docKind, val);
        }
      }

      for (const [uid, sub] of Object.entries(DB.subscriptions || {})) {
        if (!validUserIdSet.has(uid) || !sub) continue;
        await pgUpsertSubscription(client, uid, sub);
      }

      for (const tx of DB.transactions || []) {
        if (!validUserIdSet.has(tx.user_id)) continue;
        await pgInsertTransaction(client, tx);
      }

      for (const evtId of DB.processed_webhooks || []) {
        await pgMarkWebhook(client, evtId);
      }
    });
  }

  const now = new Date().toISOString();
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    const validUserIdSet = new Set();
    for (const u of DB.users || []) {
      await saveUserRecord(u);
      validUserIdSet.add(u.id);
    }

    const validProjSet = new Set();
    for (const p of DB.projects || []) {
      const ownerId = p.user_id && validUserIdSet.has(p.user_id) ? p.user_id : null;
      await saveProjectRecord({ ...p, user_id: ownerId });
      validProjSet.add(p.id);
    }

    for (const [pid, arts] of Object.entries(DB.artifacts || {})) {
      if (!validProjSet.has(pid) || !arts) continue;
      for (const [kind, entry] of Object.entries(arts)) {
        if (entry) await saveArtifactRecord(pid, kind, entry);
      }
    }

    for (const [pid, byKind] of Object.entries(DB.artifact_versions || {})) {
      if (!validProjSet.has(pid) || !byKind) continue;
      for (const [kind, list] of Object.entries(byKind)) {
        for (const v of list || []) {
          await appendArtifactVersionRecord(pid, kind, v);
        }
      }
    }

    for (const [pid, list] of Object.entries(DB.decisions || {})) {
      if (!validProjSet.has(pid)) continue;
      for (const d of list || []) await saveDecisionRecord(pid, d);
    }

    for (const [pid, list] of Object.entries(DB.ai_jobs || {})) {
      if (!validProjSet.has(pid)) continue;
      for (const j of list || []) await saveAiJobRecord(pid, j);
    }

    for (const [pid, list] of Object.entries(DB.chats || {})) {
      if (!validProjSet.has(pid)) continue;
      for (let idx = 0; idx < (list || []).length; idx++) {
        await saveChatMessageRecord(pid, idx, list[idx]);
      }
    }

    for (const [pid, docMap] of Object.entries(DB.module_docs || {})) {
      if (!validProjSet.has(pid) || !docMap) continue;
      for (const [docKind, val] of Object.entries(docMap)) {
        await saveModuleDocRecord(pid, docKind, val);
      }
    }

    for (const [uid, sub] of Object.entries(DB.subscriptions || {})) {
      if (!validUserIdSet.has(uid) || !sub) continue;
      await saveSubscriptionRecord(uid, sub);
    }

    for (const tx of DB.transactions || []) {
      if (!validUserIdSet.has(tx.user_id)) continue;
      await saveTransactionRecord(tx);
    }

    for (const evtId of DB.processed_webhooks || []) {
      sqliteStmts.insertWebhook.run(String(evtId), now);
    }

    sqlite.exec("COMMIT");
  } catch (err) {
    sqlite.exec("ROLLBACK");
    throw err;
  }
}

export const persistStateToSqlite = persistStateToDatabase;

function hydrateStateFromRows({
  userRows,
  subRows,
  projectRows,
  artifactRows,
  versionRows,
  decisionRows,
  aiJobRows,
  chatRows,
  docRows,
  txRows,
  webhookRows,
}) {
  const users = userRows.map((row) => ({
    id: row.id,
    email: row.email,
    password_hash: row.password_hash,
    name: row.name,
    picture: row.picture,
    auth_provider: row.auth_provider,
    plan: row.plan || "free",
    email_verified: Boolean(row.email_verified),
    created_at: row.created_at,
    updated_at: row.updated_at,
  }));

  const subscriptions = {};
  for (const row of subRows) {
    subscriptions[row.user_id] = safeJsonParse(row.subscription_json, null);
  }
  for (const u of users) {
    u.subscription = subscriptions[u.id] || null;
  }

  const projects = projectRows.map((row) => {
    const meta = safeJsonParse(row.meta_json, {});
    return {
      id: row.id,
      user_id: row.user_id,
      name: row.name,
      description: row.description,
      status: row.status,
      is_sample: Boolean(row.is_sample),
      archived_at: row.archived_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
      brief_status: meta.brief_status || "draft",
      ai_usage: meta.ai_usage || { jobs: 0, chars: 0 },
      flagged: { endpoints: [], tasks: [] },
    };
  });

  const artifacts = {};
  for (const row of artifactRows) {
    if (!artifacts[row.project_id]) artifacts[row.project_id] = {};
    artifacts[row.project_id][row.kind] = {
      artifact: {
        id: row.id,
        project_id: row.project_id,
        kind: row.kind,
        current_version: Number(row.current_version),
        status: row.status,
        needs_review: Boolean(row.needs_review),
        review_reason: row.review_reason,
        approved_version: row.approved_version !== null ? Number(row.approved_version) : null,
        approved_at: row.approved_at,
        updated_at: row.updated_at,
      },
      content: safeJsonParse(row.content_json, {}),
      approved_content: row.approved_content_json ? safeJsonParse(row.approved_content_json, null) : null,
    };
  }

  const artifact_versions = {};
  for (const row of versionRows) {
    if (!artifact_versions[row.project_id]) artifact_versions[row.project_id] = {};
    if (!artifact_versions[row.project_id][row.kind]) artifact_versions[row.project_id][row.kind] = [];
    artifact_versions[row.project_id][row.kind].push({
      version_number: Number(row.version_number),
      content: safeJsonParse(row.content_json, {}),
      summary: row.summary,
      created_at: row.created_at,
    });
  }

  const decisions = {};
  for (const row of decisionRows) {
    if (!decisions[row.project_id]) decisions[row.project_id] = [];
    decisions[row.project_id].push({
      id: row.id,
      title: row.title,
      category: row.category,
      decision: row.decision,
      reasoning: row.reasoning,
      artifact_kind: row.artifact_kind,
      created_at: row.created_at,
    });
  }

  const ai_jobs = {};
  for (const row of aiJobRows) {
    if (!ai_jobs[row.project_id]) ai_jobs[row.project_id] = [];
    ai_jobs[row.project_id].push(safeJsonParse(row.job_json, { id: row.id, status: row.status }));
  }

  const chats = {};
  for (const row of chatRows) {
    if (!chats[row.project_id]) chats[row.project_id] = [];
    chats[row.project_id].push(
      safeJsonParse(row.msg_json, {
        id: row.id,
        role: row.role,
        content: row.content,
        created_at: row.created_at,
      })
    );
  }

  const module_docs = {};
  for (const row of docRows) {
    if (!module_docs[row.project_id]) module_docs[row.project_id] = {};
    module_docs[row.project_id][row.doc_kind] = {
      notes: row.notes,
      updated_at: row.updated_at,
    };
  }

  const transactions = txRows.map((row) => ({
    ...row,
    amount: Number(row.amount || 0),
    receipt_url: row.invoice_url || null,
  }));

  const processed_webhooks = webhookRows.map((r) => r.event_id);

  return {
    users,
    projects,
    artifacts,
    artifact_versions,
    decisions,
    ai_jobs,
    chats,
    module_docs,
    subscriptions,
    transactions,
    processed_webhooks,
  };
}

/**
 * Hydrate structured state from Neon Postgres or SQLite tables.
 */
export async function loadStateFromDatabase() {
  if (USE_POSTGRES) {
    await ensurePostgresSchema();
    const [
      usersRes,
      subsRes,
      projectsRes,
      artifactsRes,
      versionsRes,
      decisionsRes,
      aiJobsRes,
      chatsRes,
      docsRes,
      txsRes,
      webhooksRes,
    ] = await Promise.all([
      pgPool.query("SELECT * FROM users ORDER BY created_at ASC"),
      pgPool.query("SELECT * FROM subscriptions"),
      pgPool.query("SELECT * FROM projects ORDER BY created_at DESC"),
      pgPool.query("SELECT * FROM artifacts"),
      pgPool.query("SELECT * FROM artifact_versions ORDER BY version_number DESC"),
      pgPool.query("SELECT * FROM decisions ORDER BY created_at DESC"),
      pgPool.query("SELECT * FROM ai_jobs ORDER BY created_at DESC"),
      pgPool.query("SELECT * FROM chat_messages ORDER BY seq ASC"),
      pgPool.query("SELECT * FROM module_docs"),
      pgPool.query("SELECT * FROM transactions ORDER BY created_at DESC"),
      pgPool.query("SELECT event_id FROM processed_webhooks"),
    ]);

    return hydrateStateFromRows({
      userRows: usersRes.rows,
      subRows: subsRes.rows,
      projectRows: projectsRes.rows,
      artifactRows: artifactsRes.rows,
      versionRows: versionsRes.rows,
      decisionRows: decisionsRes.rows,
      aiJobRows: aiJobsRes.rows,
      chatRows: chatsRes.rows,
      docRows: docsRes.rows,
      txRows: txsRes.rows,
      webhookRows: webhooksRes.rows,
    });
  }

  return hydrateStateFromRows({
    userRows: sqlite.prepare("SELECT * FROM users ORDER BY created_at ASC").all(),
    subRows: sqlite.prepare("SELECT * FROM subscriptions").all(),
    projectRows: sqlite.prepare("SELECT * FROM projects ORDER BY created_at DESC").all(),
    artifactRows: sqlite.prepare("SELECT * FROM artifacts").all(),
    versionRows: sqlite.prepare("SELECT * FROM artifact_versions ORDER BY version_number DESC").all(),
    decisionRows: sqlite.prepare("SELECT * FROM decisions ORDER BY created_at DESC").all(),
    aiJobRows: sqlite.prepare("SELECT * FROM ai_jobs ORDER BY created_at DESC").all(),
    chatRows: sqlite.prepare("SELECT * FROM chat_messages ORDER BY seq ASC").all(),
    docRows: sqlite.prepare("SELECT * FROM module_docs").all(),
    txRows: sqlite.prepare("SELECT * FROM transactions ORDER BY created_at DESC").all(),
    webhookRows: sqlite.prepare("SELECT event_id FROM processed_webhooks").all(),
  });
}

export const loadStateFromSqlite = loadStateFromDatabase;

/**
 * Initialize database: run Neon Postgres schema DDL if configured, hydrate if populated,
 * otherwise migrate legacy db.json or seed initial dataset.
 */
export async function initializeDatabase(createInitialSeedState) {
  if (USE_POSTGRES) {
    await ensurePostgresSchema();
    const metaRes = await pgPool.query("SELECT value FROM app_meta WHERE key = 'initialized'");
    const countRes = await pgPool.query("SELECT COUNT(*)::int AS cnt FROM users");
    if (metaRes.rows[0]?.value === "1" || (countRes.rows[0]?.cnt || 0) > 0) {
      await pgPool.query(
        "INSERT INTO app_meta (key, value) VALUES ('initialized', '1') ON CONFLICT(key) DO UPDATE SET value = '1'"
      );
      console.log(`[DB] Connected to Neon Postgres (branch: ${process.env.NEON_BRANCH || "default"})`);
      return loadStateFromDatabase();
    }

    const initialState = createInitialSeedState();
    await persistStateToDatabase(initialState);
    await pgPool.query(
      "INSERT INTO app_meta (key, value) VALUES ('initialized', '1') ON CONFLICT(key) DO UPDATE SET value = '1'"
    );
    console.log(`[DB] Initialized fresh Neon Postgres schema (branch: ${process.env.NEON_BRANCH || "default"})`);
    return loadStateFromDatabase();
  }

  const initMeta = sqlite.prepare("SELECT value FROM app_meta WHERE key = 'initialized'").get();
  const countRow = sqlite.prepare("SELECT COUNT(*) AS cnt FROM users").get();
  if (initMeta?.value === "1" || (countRow && countRow.cnt > 0)) {
    sqlite.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('initialized', '1')").run();
    return loadStateFromDatabase();
  }

  let initialState = null;
  if (process.env.NODE_ENV !== "test" && fs.existsSync(LEGACY_JSON_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(LEGACY_JSON_PATH, "utf-8"));
      if (Array.isArray(parsed.users) && parsed.users.length > 0) {
        parsed.chats = parsed.chats || {};
        parsed.module_docs = parsed.module_docs || {};
        parsed.artifact_versions = parsed.artifact_versions || {};
        parsed.decisions = parsed.decisions || {};
        parsed.ai_jobs = parsed.ai_jobs || {};
        parsed.processed_webhooks = parsed.processed_webhooks || [];
        parsed.subscriptions = parsed.subscriptions || {};
        parsed.transactions = parsed.transactions || [];
        for (const u of parsed.users) {
          if (!u.plan) u.plan = "free";
        }
        initialState = parsed;
        console.log("[DB] Migrated legacy db.json into relational SQLite WAL store.");
      }
    } catch (err) {
      console.warn("[DB] Failed reading legacy db.json, falling back to clean seed:", err.message);
    }
  }

  if (!initialState) {
    initialState = createInitialSeedState();
  }

  await persistStateToDatabase(initialState);
  sqlite.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('initialized', '1')").run();
  return loadStateFromDatabase();
}

export const initializeSqliteDatabase = initializeDatabase;

/**
 * Refresh token rotation & server-side revocation
 */
export async function storeRefreshToken(rawToken, userId, expiresAtIso) {
  const tokenHash = hashToken(rawToken);
  const now = new Date().toISOString();
  if (USE_POSTGRES) {
    await pgPool.query("DELETE FROM refresh_tokens WHERE expires_at < $1 OR revoked = 1", [now]);
    await pgPool.query(
      `INSERT INTO refresh_tokens (token_hash, user_id, expires_at, revoked, created_at)
       VALUES ($1, $2, $3, 0, $4)
       ON CONFLICT(token_hash) DO UPDATE SET
         user_id = EXCLUDED.user_id,
         expires_at = EXCLUDED.expires_at,
         revoked = 0,
         created_at = EXCLUDED.created_at`,
      [tokenHash, userId, expiresAtIso, now]
    );
    return;
  }
  sqlite.prepare("DELETE FROM refresh_tokens WHERE expires_at < ? OR revoked = 1").run(now);
  sqlite
    .prepare(
      `INSERT OR REPLACE INTO refresh_tokens (token_hash, user_id, expires_at, revoked, created_at)
       VALUES (?, ?, ?, 0, ?)`
    )
    .run(tokenHash, userId, expiresAtIso, now);
}

export async function consumeRefreshToken(rawToken) {
  const tokenHash = hashToken(rawToken);
  const now = new Date().toISOString();
  if (USE_POSTGRES) {
    const res = await pgPool.query(
      "SELECT * FROM refresh_tokens WHERE token_hash = $1 AND revoked = 0",
      [tokenHash]
    );
    const row = res.rows[0];
    if (!row) return null;
    if (row.expires_at < now) {
      await pgPool.query("DELETE FROM refresh_tokens WHERE token_hash = $1", [tokenHash]);
      return null;
    }
    await pgPool.query("UPDATE refresh_tokens SET revoked = 1 WHERE token_hash = $1", [tokenHash]);
    return row;
  }
  const row = sqlite
    .prepare("SELECT * FROM refresh_tokens WHERE token_hash = ? AND revoked = 0")
    .get(tokenHash);
  if (!row) return null;
  if (row.expires_at < now) {
    sqlite.prepare("DELETE FROM refresh_tokens WHERE token_hash = ?").run(tokenHash);
    return null;
  }
  sqlite.prepare("UPDATE refresh_tokens SET revoked = 1 WHERE token_hash = ?").run(tokenHash);
  return row;
}

export async function revokeRefreshToken(rawToken) {
  if (!rawToken) return;
  const tokenHash = hashToken(rawToken);
  if (USE_POSTGRES) {
    await pgPool.query("UPDATE refresh_tokens SET revoked = 1 WHERE token_hash = $1", [tokenHash]);
    return;
  }
  sqlite.prepare("UPDATE refresh_tokens SET revoked = 1 WHERE token_hash = ?").run(tokenHash);
}

export async function revokeAllUserRefreshTokens(userId) {
  if (!userId) return;
  if (USE_POSTGRES) {
    await pgPool.query("UPDATE refresh_tokens SET revoked = 1 WHERE user_id = $1", [userId]);
    return;
  }
  sqlite.prepare("UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ?").run(userId);
}

/**
 * Password Reset Tokens (single-use, SHA-256 hashed, 30-min TTL)
 */
export async function createPasswordResetToken(userId, ttlMs = 30 * 60 * 1000) {
  const rawToken = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashToken(rawToken);
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();

  if (USE_POSTGRES) {
    await pgPool.query(
      "DELETE FROM password_reset_tokens WHERE user_id = $1 OR expires_at < $2 OR used = 1",
      [userId, now]
    );
    await pgPool.query(
      `INSERT INTO password_reset_tokens (token_hash, user_id, expires_at, used, created_at)
       VALUES ($1, $2, $3, 0, $4)`,
      [tokenHash, userId, expiresAt, now]
    );
    return { rawToken, expiresAt };
  }

  sqlite.prepare("DELETE FROM password_reset_tokens WHERE user_id = ? OR expires_at < ? OR used = 1").run(userId, now);
  sqlite
    .prepare(
      `INSERT INTO password_reset_tokens (token_hash, user_id, expires_at, used, created_at)
       VALUES (?, ?, ?, 0, ?)`
    )
    .run(tokenHash, userId, expiresAt, now);

  return { rawToken, expiresAt };
}

export async function consumePasswordResetToken(rawToken) {
  if (!rawToken || typeof rawToken !== "string") return null;
  const tokenHash = hashToken(rawToken);
  const now = new Date().toISOString();

  if (USE_POSTGRES) {
    const res = await pgPool.query(
      "SELECT * FROM password_reset_tokens WHERE token_hash = $1 AND used = 0",
      [tokenHash]
    );
    const row = res.rows[0];
    if (!row) return null;
    if (row.expires_at < now) {
      await pgPool.query("DELETE FROM password_reset_tokens WHERE token_hash = $1", [tokenHash]);
      return null;
    }
    await pgPool.query("UPDATE password_reset_tokens SET used = 1 WHERE token_hash = $1", [tokenHash]);
    return row;
  }

  const row = sqlite
    .prepare("SELECT * FROM password_reset_tokens WHERE token_hash = ? AND used = 0")
    .get(tokenHash);
  if (!row) return null;
  if (row.expires_at < now) {
    sqlite.prepare("DELETE FROM password_reset_tokens WHERE token_hash = ?").run(tokenHash);
    return null;
  }
  sqlite.prepare("UPDATE password_reset_tokens SET used = 1 WHERE token_hash = ?").run(tokenHash);
  return row;
}

/**
 * Per-User Daily AI Usage Quotas (persistent across restarts)
 */
export async function getDailyAiUsage(userId, day = new Date().toISOString().slice(0, 10)) {
  if (USE_POSTGRES) {
    const res = await pgPool.query(
      "SELECT count FROM ai_usage_daily WHERE user_id = $1 AND day = $2",
      [userId, day]
    );
    return Number(res.rows[0]?.count || 0);
  }
  const row = sqlite
    .prepare("SELECT count FROM ai_usage_daily WHERE user_id = ? AND day = ?")
    .get(userId, day);
  return row?.count || 0;
}

export async function incrementDailyAiUsage(userId, day = new Date().toISOString().slice(0, 10)) {
  const now = new Date().toISOString();
  if (USE_POSTGRES) {
    const res = await pgPool.query(
      `INSERT INTO ai_usage_daily (user_id, day, count, updated_at)
       VALUES ($1, $2, 1, $3)
       ON CONFLICT(user_id, day) DO UPDATE SET
         count = ai_usage_daily.count + 1,
         updated_at = EXCLUDED.updated_at
       RETURNING count`,
      [userId, day, now]
    );
    return Number(res.rows[0]?.count || 1);
  }
  sqlite
    .prepare(
      `INSERT INTO ai_usage_daily (user_id, day, count, updated_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(user_id, day) DO UPDATE SET
         count = count + 1,
         updated_at = excluded.updated_at`
    )
    .run(userId, day, now);
  return getDailyAiUsage(userId, day);
}

export async function getDatabaseHealth() {
  if (USE_POSTGRES) {
    const [pingRes, usersRes, projectsRes, metaRes] = await Promise.all([
      pgPool.query("SELECT 1 AS ok"),
      pgPool.query("SELECT COUNT(*)::int AS c FROM users"),
      pgPool.query("SELECT COUNT(*)::int AS c FROM projects"),
      pgPool.query("SELECT current_database() AS db, current_setting('server_version') AS version"),
    ]);
    return {
      ok: pingRes.rows[0]?.ok === 1,
      engine: "neon-postgres",
      database: metaRes.rows[0]?.db || "neondb",
      version: metaRes.rows[0]?.version || "postgres",
      branch: process.env.NEON_BRANCH || "production",
      counts: {
        users: usersRes.rows[0]?.c || 0,
        projects: projectsRes.rows[0]?.c || 0,
      },
    };
  }

  const ping = sqlite.prepare("SELECT 1 AS ok").get();
  const users = sqlite.prepare("SELECT COUNT(*) AS c FROM users").get().c;
  const projects = sqlite.prepare("SELECT COUNT(*) AS c FROM projects").get().c;
  const journal = sqlite.prepare("PRAGMA journal_mode").get();
  return {
    ok: ping?.ok === 1,
    engine: "sqlite-wal",
    journal_mode: journal?.journal_mode || "wal",
    path: path.basename(SQLITE_PATH),
    counts: { users, projects },
  };
}

export async function closeDatabase() {
  if (USE_POSTGRES) {
    if (pgPool) {
      await pgPool.end().catch(() => {});
    }
    return;
  }
  try {
    sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch {
    // Ignore if already closed or in-memory
  }
  try {
    sqlite.close();
  } catch {
    // Ignore double-close
  }
}
