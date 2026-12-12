import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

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

export const WHOP_API_BASE = process.env.WHOP_API_BASE || "https://api.whop.com/api/v1";
export const WHOP_PORTAL_FALLBACK = "https://whop.com/billing";

export const PLANS = {
  free: {
    id: "free",
    name: "Starter",
    coming_soon: false,
    description: "For evaluating the 12-module blueprint workbench on your first project.",
    price: { monthly: 0, yearly: 0 },
    limits: {
      max_active_projects: 1,
      daily_ai_requests: 20,
      modular_markdown_exports: true,
      bundle_export: false,
      ddl_exports: false,
      ai_architect_priority: "standard",
      team_seats: 1,
    },
    features: [
      "1 active blueprint project",
      "All 12 modular engineering panels",
      "Individual Markdown (.md) exports",
      "20 AI Architect runs / day",
    ],
  },
  pro: {
    id: "pro",
    name: "Pro Builder",
    coming_soon: false,
    description: "For founders and engineers shipping production full-stack systems.",
    price: { monthly: 19, yearly: 190 },
    limits: {
      max_active_projects: Infinity,
      daily_ai_requests: 200,
      modular_markdown_exports: true,
      bundle_export: true,
      ddl_exports: true,
      ai_architect_priority: "high",
      team_seats: 1,
    },
    features: [
      "Unlimited active blueprint projects",
      "PostgreSQL DDL & Prisma schema generators",
      "14-file separated .md & CI/CD bundle export",
      "200 priority AI Architect runs / day",
      "Version history & impact cascade tracking",
    ],
    get whop_plan_ids() {
      return {
        monthly: normalizeWhopPlanId(process.env.WHOP_PRO_MONTHLY_PLAN_ID || process.env.WHOP_PRO_MONTHLY_URL),
        yearly: normalizeWhopPlanId(process.env.WHOP_PRO_YEARLY_PLAN_ID || process.env.WHOP_PRO_YEARLY_URL),
      };
    },
    get whop_checkout_urls() {
      return {
        monthly: process.env.WHOP_PRO_MONTHLY_URL || "",
        yearly: process.env.WHOP_PRO_YEARLY_URL || "",
      };
    },
  },
  team: {
    id: "team",
    name: "Team Studio",
    coming_soon: true,
    description: "Multi-seat shared team workspaces — launching soon. Contact sales for early access.",
    price: { monthly: 49, yearly: 490 },
    limits: {
      max_active_projects: Infinity,
      daily_ai_requests: 500,
      modular_markdown_exports: true,
      bundle_export: true,
      ddl_exports: true,
      ai_architect_priority: "dedicated",
      team_seats: 10,
    },
    features: [
      "Everything in Pro Builder",
      "Up to 10 member seats (coming soon)",
      "Shared team blueprint workspace (coming soon)",
      "Centralized invoicing & VAT receipts",
      "Priority engineering support",
    ],
    get whop_plan_ids() {
      return {
        monthly: normalizeWhopPlanId(process.env.WHOP_TEAM_MONTHLY_PLAN_ID || process.env.WHOP_TEAM_MONTHLY_URL),
        yearly: normalizeWhopPlanId(process.env.WHOP_TEAM_YEARLY_PLAN_ID || process.env.WHOP_TEAM_YEARLY_URL),
      };
    },
    get whop_checkout_urls() {
      return {
        monthly: process.env.WHOP_TEAM_MONTHLY_URL || "",
        yearly: process.env.WHOP_TEAM_YEARLY_URL || "",
      };
    },
  },
};

function normalizeWhopPlanId(raw) {
  const val = String(raw || "").trim();
  if (!val) return "";
  // Allow users to paste either `plan_xxx` or a full `https://whop.com/checkout/plan_xxx` link
  const match = val.match(/(plan_[a-zA-Z0-9_-]+)/);
  return match ? match[1] : val;
}

function sanitizeCheckoutRedirectUrl(redirectUrl) {
  const defaultReturn = `${(process.env.FRONTEND_URL || "https://skemat.online").replace(/\/$/, "")}/billing?checkout=success`;
  if (!redirectUrl || typeof redirectUrl !== "string") return defaultReturn;
  try {
    const parsed = new URL(redirectUrl);
    const allowedOrigins = new Set(
      [
        process.env.FRONTEND_URL || "https://skemat.online",
        ...(process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(",") : []),
      ]
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => {
          try {
            return new URL(s).origin;
          } catch {
            return null;
          }
        })
        .filter(Boolean)
    );
    if (process.env.NODE_ENV !== "production" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")) {
      return parsed.toString();
    }
    if (allowedOrigins.has(parsed.origin)) {
      return parsed.toString();
    }
  } catch {
    // Fall through to safe default
  }
  return defaultReturn;
}

/**
 * Resolve plan + interval authoritatively from configured Whop plan IDs first,
 * falling back to metadata or plan/product attributes when plan IDs are unset.
 */
export function resolvePlanFromWhopPayload(data = {}, metadata = {}) {
  const whopPlanId =
    data?.plan?.id ||
    data?.variant?.id ||
    data?.plan_id ||
    data?.variant_id ||
    "";

  const planMap = [
    { id: normalizeWhopPlanId(process.env.WHOP_PRO_MONTHLY_PLAN_ID || process.env.WHOP_PRO_MONTHLY_URL), plan: "pro", interval: "monthly" },
    { id: normalizeWhopPlanId(process.env.WHOP_PRO_YEARLY_PLAN_ID || process.env.WHOP_PRO_YEARLY_URL), plan: "pro", interval: "yearly" },
    { id: normalizeWhopPlanId(process.env.WHOP_TEAM_MONTHLY_PLAN_ID || process.env.WHOP_TEAM_MONTHLY_URL), plan: "team", interval: "monthly" },
    { id: normalizeWhopPlanId(process.env.WHOP_TEAM_YEARLY_PLAN_ID || process.env.WHOP_TEAM_YEARLY_URL), plan: "team", interval: "yearly" },
  ];

  if (whopPlanId) {
    const matched = planMap.find((entry) => entry.id && entry.id === whopPlanId);
    if (matched) {
      return { plan: matched.plan, interval: matched.interval };
    }
  }

  const rawPlan = String(
    metadata?.plan ||
      data?.plan?.metadata?.plan ||
      data?.plan?.metadata?.tier ||
      data?.product?.title ||
      data?.product?.name ||
      ""
  ).toLowerCase();
  const plan = rawPlan.includes("team") ? "team" : "pro";

  const billingPeriodDays = Number(data?.plan?.billing_period || data?.variant?.billing_period || 0);
  const rawInterval = String(
    metadata?.interval ||
      data?.plan?.metadata?.interval ||
      data?.plan?.interval ||
      ""
  ).toLowerCase();

  const interval =
    rawInterval.includes("year") ||
    rawInterval.includes("annual") ||
    billingPeriodDays >= 300
      ? "yearly"
      : "monthly";

  return { plan, interval };
}

/**
 * Creates a live Whop checkout configuration session via Whop API v1,
 * or falls back to a direct hosted Whop checkout link.
 */
export async function createCheckoutSession({ user, planId, interval = "monthly", redirectUrl }) {
  const plan = PLANS[planId];
  if (!plan || planId === "free") {
    throw new Error("Invalid plan selection");
  }
  if (plan.coming_soon) {
    throw new Error(
      `${plan.name} multi-seat workspaces are launching soon. Please contact sales@skemat.online or choose Pro Builder.`
    );
  }
  if (interval !== "monthly" && interval !== "yearly") {
    throw new Error("Billing interval must be 'monthly' or 'yearly'");
  }

  const returnUrl = sanitizeCheckoutRedirectUrl(redirectUrl);
  const whopPlanId = plan.whop_plan_ids?.[interval];
  const directUrl = plan.whop_checkout_urls?.[interval];
  const apiKey = process.env.WHOP_API_KEY;
  const companyId = process.env.WHOP_COMPANY_ID || "";

  // Option A: Whop API v1 Checkout Configuration (attaches user_id metadata reliably for webhooks)
  if (apiKey && whopPlanId) {
    const basePayload = {
      mode: "payment",
      plan_id: whopPlanId,
      redirect_url: returnUrl,
      metadata: {
        user_id: user?.id || "",
        email: user?.email || "",
        plan: planId,
        interval,
      },
    };
    if (companyId) {
      basePayload.company_id = companyId;
    }

    try {
      let resp = await fetch(`${WHOP_API_BASE}/checkout_configurations`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(12000),
        body: JSON.stringify(basePayload),
      });

      let data = await resp.json().catch(() => ({}));

      // Fallback for newer Whop API revisions using variant_id/account_id
      if (!resp.ok && resp.status === 400) {
        const errText = JSON.stringify(data).toLowerCase();
        if (errText.includes("variant_id") || errText.includes("account_id")) {
          const v2Payload = {
            mode: "payment",
            variant_id: whopPlanId,
            redirect_url: returnUrl,
            metadata: basePayload.metadata,
          };
          if (companyId) v2Payload.account_id = companyId;
          resp = await fetch(`${WHOP_API_BASE}/checkout_configurations`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json",
            },
            signal: AbortSignal.timeout(12000),
            body: JSON.stringify(v2Payload),
          });
          data = await resp.json().catch(() => ({}));
        }
      }

      if (!resp.ok) {
        const errorDetail = data?.error?.message || data?.message || JSON.stringify(data);
        console.error("Whop API checkout configuration error:", errorDetail);
        throw new Error(`Whop checkout creation failed: ${errorDetail}`);
      }

      const checkoutUrl = data?.purchase_url || data?.checkout_url || data?.url;
      if (checkoutUrl) {
        const finalUrl = appendWhopPrefillParams(checkoutUrl, { user, returnUrl });
        return {
          checkout_url: finalUrl,
          url: finalUrl,
          session_id: data?.id || null,
          provider: "whop",
          mode: process.env.NODE_ENV === "production" ? "live" : "test",
        };
      }
    } catch (err) {
      if (!directUrl && !whopPlanId) throw err;
      if (!directUrl) {
        console.warn("Whop checkout configuration API failed, falling back to hosted plan URL:", err.message);
      } else {
        console.warn("Whop API call failed, falling back to direct URL:", err.message);
      }
    }
  }

  // Option B: Direct Whop Checkout URL or hosted plan link (https://whop.com/checkout/plan_...)
  const fallbackBaseUrl = directUrl || (whopPlanId ? `https://whop.com/checkout/${encodeURIComponent(whopPlanId)}` : "");
  if (fallbackBaseUrl) {
    const checkoutUrl = appendWhopPrefillParams(fallbackBaseUrl, { user, returnUrl });
    return {
      checkout_url: checkoutUrl,
      url: checkoutUrl,
      provider: "whop",
      mode: process.env.NODE_ENV === "production" ? "live" : "test",
    };
  }

  const planVarName = `WHOP_${planId.toUpperCase()}_${interval.toUpperCase()}_PLAN_ID`;
  const urlVarName = `WHOP_${planId.toUpperCase()}_${interval.toUpperCase()}_URL`;
  console.error(`[Whop Checkout] Missing ${planVarName} (and WHOP_API_KEY) or ${urlVarName}`);
  if (process.env.NODE_ENV === "production") {
    throw new Error("Whop checkout is being finalized for this plan. Please try again shortly or contact billing@skemat.online.");
  }
  throw new Error(
    `Whop configuration missing in .env. Please set ${planVarName} (and WHOP_API_KEY) or ${urlVarName} in your environment variables.`
  );
}

function appendWhopPrefillParams(rawUrl, { user, returnUrl }) {
  try {
    const parsed = new URL(rawUrl);
    if (user?.email && !parsed.searchParams.has("email")) {
      parsed.searchParams.set("email", user.email);
    }
    if (returnUrl && !parsed.searchParams.has("redirect_url")) {
      parsed.searchParams.set("redirect_url", returnUrl);
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function getHeaderCaseInsensitive(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const lower = name.toLowerCase();
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return Array.isArray(val) ? String(val[0] || "") : String(val || "");
    }
  }
  return "";
}

/**
 * Cryptographically verifies a Whop Standard Webhooks signature.
 *
 * Headers:
 *   - `webhook-id`: unique message ID (e.g. `msg_...`)
 *   - `webhook-timestamp`: Unix timestamp in seconds
 *   - `webhook-signature`: space-delimited list of `v1,<base64>` signatures
 *
 * Signed string: `${webhookId}.${webhookTimestamp}.${rawBody}`
 * Key handling: Whop `ws_...` secrets are used as raw UTF-8 bytes directly (per Whop docs).
 * Standard `whsec_...` secrets (if used) are base64-decoded after stripping the prefix.
 */
export function verifyWhopWebhookSignature(rawBody, headersOrSignature, secretKey) {
  if (!secretKey) {
    return { valid: false, reason: "Secret key missing" };
  }

  const webhookId = getHeaderCaseInsensitive(headersOrSignature, "webhook-id");
  const webhookTimestamp = getHeaderCaseInsensitive(headersOrSignature, "webhook-timestamp");
  const signatureHeader = getHeaderCaseInsensitive(headersOrSignature, "webhook-signature");

  if (!webhookId || !webhookTimestamp || !signatureHeader) {
    return {
      valid: false,
      reason: "Missing required Whop Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature)",
    };
  }

  // Replay attack prevention: 5-minute (300 second) tolerance window
  const tsNum = parseInt(webhookTimestamp, 10);
  const nowSec = Math.floor(Date.now() / 1000);
  if (Number.isNaN(tsNum) || Math.abs(nowSec - tsNum) > 300) {
    return { valid: false, reason: "Timestamp outside 5-minute tolerance window" };
  }

  const rawBodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody || "");
  const payloadToSign = `${webhookId}.${webhookTimestamp}.${rawBodyStr}`;

  // Whop uses literal UTF-8 bytes of `ws_...` secret; support `whsec_` base64 fallback just in case
  const hmacKey = secretKey.startsWith("whsec_")
    ? Buffer.from(secretKey.slice("whsec_".length), "base64")
    : Buffer.from(secretKey, "utf8");

  try {
    const computedBase64 = crypto
      .createHmac("sha256", hmacKey)
      .update(payloadToSign)
      .digest("base64");
    const computedBuf = Buffer.from(computedBase64, "utf8");

    const signatures = signatureHeader.trim().split(/\s+/).filter(Boolean);
    for (const token of signatures) {
      const commaIdx = token.indexOf(",");
      if (commaIdx <= 0) continue;
      const version = token.slice(0, commaIdx).trim();
      const sigValue = token.slice(commaIdx + 1).trim();
      if (version !== "v1" || !sigValue) continue;

      const sigBuf = Buffer.from(sigValue, "utf8");
      if (sigBuf.length === computedBuf.length && crypto.timingSafeEqual(computedBuf, sigBuf)) {
        return { valid: true, webhookId };
      }
    }

    return { valid: false, reason: "Cryptographic signature mismatch" };
  } catch (err) {
    return { valid: false, reason: `Verification error: ${err.message}` };
  }
}

/**
 * Returns the Whop Customer Billing Management URL for the user's membership.
 * Fetches fresh `manage_url` from Whop API if available, otherwise uses stored URL.
 */
export async function getCustomerPortalUrl(subscription, apiKey = process.env.WHOP_API_KEY) {
  if (!subscription) {
    return WHOP_PORTAL_FALLBACK;
  }

  if (subscription.customer_portal_url && subscription.customer_portal_url.startsWith("https://")) {
    return subscription.customer_portal_url;
  }

  const membershipId = subscription.subscription_id;
  if (apiKey && membershipId && (membershipId.startsWith("mem_") || membershipId.startsWith("mber_"))) {
    try {
      const resp = await fetch(`${WHOP_API_BASE}/memberships/${encodeURIComponent(membershipId)}`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(8000),
      });

      if (resp.ok) {
        const body = await resp.json();
        const data = body?.data || body;
        const manageUrl = data?.manage_url;
        if (manageUrl) return manageUrl;
      }
    } catch {
      // Fall through to default portal
    }
  }

  return subscription.cancel_url || WHOP_PORTAL_FALLBACK;
}

/**
 * Sync an existing user's membership live from Whop API when requested.
 */
export async function syncSubscriptionWithWhop(DB, user, persistBilling) {
  const apiKey = process.env.WHOP_API_KEY;
  const subId = user?.subscription?.subscription_id;
  if (!apiKey || !subId || (!subId.startsWith("mem_") && !subId.startsWith("mber_"))) {
    return { synced: false, plan: user?.plan || "free", subscription: user?.subscription || null };
  }

  try {
    const resp = await fetch(`${WHOP_API_BASE}/memberships/${encodeURIComponent(subId)}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) {
      return { synced: false, plan: user.plan || "free", subscription: user.subscription || null };
    }
    const body = await resp.json();
    const data = body?.data || body;
    if (!data || !data.id) {
      return { synced: false, plan: user.plan || "free", subscription: user.subscription || null };
    }

    const now = new Date().toISOString();
    const status = String(data.status || user.subscription.status || "active").toLowerCase();
    const isValid = data.valid !== undefined ? Boolean(data.valid) : status === "active" || status === "trialing" || status === "completed";
    const { plan: resolvedPlan, interval: resolvedInterval } = resolvePlanFromWhopPayload(
      data,
      data.metadata || {}
    );

    if (!isValid || status === "canceled" || status === "cancelled" || status === "expired" || status === "paused") {
      user.plan = "free";
    } else if (status === "active" || status === "trialing" || status === "completed") {
      user.plan = resolvedPlan;
    }

    user.subscription = {
      ...user.subscription,
      provider: "whop",
      plan: user.plan === "free" ? user.subscription.plan : resolvedPlan,
      interval: resolvedInterval,
      status,
      current_period_end: data.renewal_period_end || user.subscription.current_period_end,
      renews_at: data.cancel_at_period_end ? null : (data.renewal_period_end || user.subscription.renews_at),
      cancel_at_period_end: Boolean(data.cancel_at_period_end),
      customer_portal_url: data.manage_url || user.subscription.customer_portal_url || WHOP_PORTAL_FALLBACK,
      updated_at: now,
    };
    user.updated_at = now;
    DB.subscriptions[user.id] = user.subscription;

    if (persistBilling) {
      await persistBilling({ user, subscription: user.subscription });
    }
    return { synced: true, plan: user.plan, subscription: user.subscription };
  } catch (err) {
    console.warn("[Billing Sync] Whop API check failed:", err.message);
    return { synced: false, plan: user.plan || "free", subscription: user.subscription || null };
  }
}

function normalizeWhopAmountToCents(data, targetPlan, targetInterval) {
  const candidates = [
    data?.final_amount,
    data?.total,
    data?.subtotal,
    data?.amount,
    data?.usd_total,
  ];
  for (const val of candidates) {
    if (val !== undefined && val !== null && val !== "") {
      const num = Number(val);
      if (Number.isFinite(num) && num >= 0) {
        // Whop v1 API sends monetary amounts in major units (e.g. 19 or 19.00 for $19.00)
        return Math.round(num * 100);
      }
    }
  }
  const fallbackDollars =
    targetPlan === "team"
      ? targetInterval === "yearly"
        ? 490
        : 49
      : targetInterval === "yearly"
      ? 190
      : 19;
  return fallbackDollars * 100;
}

/**
 * Handle Whop webhook lifecycle events idempotently.
 * Supports both Whop v1 (`membership.activated`, `membership.updated`, `membership.deactivated`,
 * `payment.succeeded`, `payment.failed`) and legacy event names (`membership.went_valid`,
 * `membership.went_invalid`).
 */
export async function handleWhopWebhookEvent(DB, eventPayload, persistBilling, headerWebhookId = "") {
  DB.processed_webhooks = DB.processed_webhooks || [];
  DB.subscriptions = DB.subscriptions || {};
  DB.transactions = DB.transactions || [];

  const eventType = String(
    eventPayload?.type ||
      eventPayload?.action ||
      eventPayload?.event ||
      "unknown"
  ).toLowerCase();

  // Deterministic event ID fallback so replay attempts cannot bypass idempotency
  const deterministicFallback = `whop_hash_${crypto
    .createHash("sha256")
    .update(JSON.stringify(eventPayload || {}))
    .digest("hex")
    .slice(0, 32)}`;
  const eventId = headerWebhookId || eventPayload?.id || eventPayload?.event_id || deterministicFallback;

  // 1. Strict Webhook Idempotency Check
  if (DB.processed_webhooks.includes(eventId)) {
    return { status: "already_processed", eventId, eventType };
  }

  const data = eventPayload?.data || eventPayload || {};
  const metadata = {
    ...(data?.plan?.metadata || {}),
    ...(data?.product?.metadata || {}),
    ...(data?.metadata || {}),
    ...(eventPayload?.metadata || {}),
  };

  // Extract User Identification (Metadata user_id, Whop user/member ID, or Email)
  const userId = String(metadata.user_id || data.user_id || "");
  const whopUserId = String(data?.user?.id || data?.member?.id || "");
  const membershipId = String(
    data?.membership?.id ||
      (eventType.startsWith("membership.") ? data?.id || "" : "")
  );
  const customerEmail = String(
    data?.user?.email ||
      data?.email ||
      metadata?.email ||
      ""
  ).toLowerCase();

  const user = DB.users.find(
    (u) =>
      (userId && u.id === userId) ||
      (membershipId && u.subscription?.subscription_id === membershipId) ||
      (whopUserId && u.subscription?.customer_id === whopUserId) ||
      (customerEmail && u.email?.toLowerCase() === customerEmail)
  );

  if (!user) {
    console.warn(`Whop Webhook: No user matched for event ${eventType}`, {
      userId,
      whopUserId,
      membershipId,
      customerEmail,
      eventId,
    });
    DB.processed_webhooks.push(eventId);
    if (persistBilling) await persistBilling({ webhookEventId: eventId });
    return { status: "user_not_found", eventId, eventType };
  }

  const now = new Date().toISOString();
  const { plan: targetPlan, interval: targetInterval } = resolvePlanFromWhopPayload(data, metadata);

  // Membership Lifecycle State Machine
  if (
    eventType === "membership.activated" ||
    eventType === "membership.went_valid" ||
    eventType === "membership.created"
  ) {
    user.plan = targetPlan;
    user.updated_at = now;
    user.subscription = {
      provider: "whop",
      subscription_id: String(data.id || user.subscription?.subscription_id || `mber_${Date.now()}`),
      customer_id: String(whopUserId || user.subscription?.customer_id || `user_${Date.now()}`),
      plan: targetPlan,
      interval: targetInterval,
      status: String(data.status || "active").toLowerCase(),
      cancel_at_period_end: Boolean(data.cancel_at_period_end),
      current_period_end:
        data.renewal_period_end ||
        new Date(Date.now() + (targetInterval === "yearly" ? 365 : 30) * 86400000).toISOString(),
      renews_at: data.cancel_at_period_end ? null : (data.renewal_period_end || null),
      customer_portal_url:
        data.manage_url ||
        user.subscription?.customer_portal_url ||
        WHOP_PORTAL_FALLBACK,
      created_at: data.created_at || user.subscription?.created_at || now,
      updated_at: now,
    };
    DB.subscriptions[user.id] = user.subscription;
  } else if (eventType === "membership.updated") {
    const subStatus = String(data.status || "active").toLowerCase();
    const isValid = data.valid !== undefined ? Boolean(data.valid) : true;
    user.updated_at = now;

    if (!isValid || subStatus === "canceled" || subStatus === "cancelled" || subStatus === "expired" || subStatus === "paused") {
      user.plan = "free";
      if (user.subscription) {
        user.subscription.status = subStatus;
        user.subscription.updated_at = now;
      }
    } else if (subStatus === "past_due" || subStatus === "unresolved") {
      if (user.subscription) {
        user.subscription.status = subStatus;
        user.subscription.updated_at = now;
      }
    } else {
      user.plan = targetPlan;
      if (user.subscription) {
        user.subscription.provider = "whop";
        user.subscription.status = subStatus;
        user.subscription.plan = targetPlan;
        user.subscription.interval = targetInterval;
        user.subscription.cancel_at_period_end = Boolean(data.cancel_at_period_end);
        user.subscription.current_period_end =
          data.renewal_period_end || user.subscription.current_period_end;
        user.subscription.renews_at = data.cancel_at_period_end
          ? null
          : (data.renewal_period_end || user.subscription.renews_at);
        if (data.manage_url) {
          user.subscription.customer_portal_url = data.manage_url;
        }
        user.subscription.updated_at = now;
      }
    }
    if (user.subscription) DB.subscriptions[user.id] = user.subscription;
  } else if (
    eventType === "membership.deactivated" ||
    eventType === "membership.went_invalid" ||
    eventType === "membership.canceled" ||
    eventType === "membership.cancelled" ||
    eventType === "membership.expired" ||
    eventType === "membership.paused"
  ) {
    user.plan = "free";
    user.updated_at = now;
    if (user.subscription) {
      const normalizedStatus =
        eventType === "membership.paused"
          ? "paused"
          : String(data.status || "canceled").toLowerCase();
      user.subscription.status = normalizedStatus;
      if (normalizedStatus === "canceled" || normalizedStatus === "cancelled" || normalizedStatus === "expired") {
        user.subscription.canceled_at = data.canceled_at || now;
      }
      user.subscription.renews_at = null;
      user.subscription.updated_at = now;
      DB.subscriptions[user.id] = user.subscription;
    }
  } else if (eventType === "payment.failed") {
    user.updated_at = now;
    if (user.subscription) {
      user.subscription.status = "past_due";
      user.subscription.updated_at = now;
      DB.subscriptions[user.id] = user.subscription;
    }
  }

  // Transaction Ledger Recording — single authoritative event (`payment.succeeded`)
  // keyed deterministically by Whop payment ID so duplicate ledger rows cannot occur.
  let newTransaction = null;
  if (eventType === "payment.succeeded") {
    const txId = data.id ? `tx_${data.id}` : `tx_${eventId}`;
    const alreadyRecorded = DB.transactions.some((tx) => tx.id === txId);
    if (!alreadyRecorded) {
      const amountInt = normalizeWhopAmountToCents(data, targetPlan, targetInterval);
      const receiptUrl = data.receipt_url || data.invoice_url || null;

      newTransaction = {
        id: txId,
        user_id: user.id,
        event_name: eventType,
        amount: amountInt,
        currency: String(data.currency || "USD").toUpperCase(),
        status: "succeeded",
        receipt_url: receiptUrl,
        invoice_url: receiptUrl,
        created_at: data.paid_at || data.created_at || now,
      };
      DB.transactions.unshift(newTransaction);
    }
  }

  // Mark event as processed & persist atomically
  DB.processed_webhooks.push(eventId);
  if (persistBilling) {
    await persistBilling({
      user,
      subscription: user.subscription || undefined,
      transaction: newTransaction || undefined,
      webhookEventId: eventId,
    });
  }

  return {
    status: "success",
    eventId,
    eventType,
    user_id: user.id,
    plan: user.plan,
  };
}
