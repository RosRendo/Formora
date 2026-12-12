import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolate test environment BEFORE importing server modules
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skemat-test-"));
const testDbPath = path.join(tmpDir, "test-skemat.sqlite");

process.env.NODE_ENV = "test";
process.env.DATABASE_PATH = testDbPath;
process.env.JWT_SECRET = "test-super-secret-key-at-least-32-chars-long-123456";
process.env.FRONTEND_URL = "https://skemat.online";
process.env.CORS_ORIGIN = "https://skemat.online,https://app.skemat.online";
process.env.WHOP_WEBHOOK_SECRET = "ws_test_webhook_secret_key_for_unit_tests_whop";
process.env.WHOP_PRO_MONTHLY_PLAN_ID = "plan_test_pro_monthly";
process.env.WHOP_PRO_YEARLY_PLAN_ID = "plan_test_pro_yearly";
process.env.GOOGLE_CLIENT_ID = "test-google-client-id.apps.googleusercontent.com";
process.env.GOOGLE_CLIENT_SECRET = "test-google-secret";
process.env.EXPOSE_RESET_TOKEN_FOR_TEST = "true";

const { startServer } = await import("../server/server.js");
const { closeDatabase, loadStateFromSqlite } = await import("../server/database.js");
const { validateClientEndpointUrl, isPrivateOrReservedIp } = await import("../server/llmProviders.js");

let server;
let baseUrl;

function extractCookies(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return raw.map((c) => c.split(";")[0]).join("; ");
}

function mergeCookies(existing, res) {
  const map = new Map();
  for (const part of String(existing || "").split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf("=");
    if (idx > 0) map.set(trimmed.slice(0, idx), trimmed.slice(idx + 1));
  }
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const c of raw) {
    const kv = c.split(";")[0].trim();
    const idx = kv.indexOf("=");
    if (idx > 0) {
      const k = kv.slice(0, idx);
      const v = kv.slice(idx + 1);
      if (v === "") map.delete(k);
      else map.set(k, v);
    }
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function signWhopBody(bodyStr, secret, { msgId = `msg_${crypto.randomUUID()}`, ts = Math.floor(Date.now() / 1000) } = {}) {
  const sig = crypto.createHmac("sha256", Buffer.from(secret, "utf8")).update(`${msgId}.${ts}.${bodyStr}`).digest("base64");
  return {
    "webhook-id": msgId,
    "webhook-timestamp": String(ts),
    "webhook-signature": `v1,${sig}`,
  };
}

async function api(route, { method = "GET", body, cookie, headers = {} } = {}) {
  const reqHeaders = { ...headers };
  if (body !== undefined && !reqHeaders["Content-Type"]) {
    reqHeaders["Content-Type"] = "application/json";
  }
  if (cookie) reqHeaders.Cookie = cookie;
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: reqHeaders,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, data: json, cookie: mergeCookies(cookie, res) };
}

before(async () => {
  server = startServer(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await closeDatabase();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("Skemat Production Readiness & Security Suite", () => {
  let userACookie = "";
  let userAId = "";
  let userBCookie = "";
  let projectAId = "";

  test("Health endpoint returns OK with security headers and no x-powered-by", async () => {
    const res = await api("/api/health");
    assert.equal(res.status, 200);
    assert.equal(res.data.ok, true);
    assert.equal(res.data.database.engine, "sqlite-wal");
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-powered-by"), null);
  });

  test("Zod validation rejects invalid registration and malformed JSON cleanly", async () => {
    const badReg = await api("/api/auth/register", {
      method: "POST",
      body: { email: "not-an-email", name: "A", password: "123" },
    });
    assert.equal(badReg.status, 400);
    assert.ok(badReg.data.detail);

    const badJson = await api("/api/auth/login", {
      method: "POST",
      body: "{ broken json",
      headers: { "Content-Type": "application/json" },
    });
    assert.equal(badJson.status, 400);
    assert.match(badJson.data.detail, /malformed json/i);
  });

  test("Register, Login, Refresh rotation, and Password Reset work end-to-end", async () => {
    const regA = await api("/api/auth/register", {
      method: "POST",
      body: { email: "alice@example.com", name: "Alice Builder", password: "StrongPassword123!" },
    });
    assert.equal(regA.status, 200);
    assert.equal(regA.data.email, "alice@example.com");
    assert.equal(regA.data.password_hash, undefined);
    userAId = regA.data.id;
    userACookie = regA.cookie;

    // Refresh token rotation works and invalidates old token
    const oldCookie = userACookie;
    const ref1 = await api("/api/auth/refresh", { method: "POST", cookie: oldCookie });
    assert.equal(ref1.status, 200);
    userACookie = ref1.cookie;

    const replayOld = await api("/api/auth/refresh", { method: "POST", cookie: oldCookie });
    assert.equal(replayOld.status, 401);

    // Forgot + Reset Password flow
    const forgot = await api("/api/auth/forgot-password", {
      method: "POST",
      body: { email: "alice@example.com" },
    });
    assert.equal(forgot.status, 200);
    assert.ok(forgot.data.reset_token);

    const reset = await api("/api/auth/reset-password", {
      method: "POST",
      body: { token: forgot.data.reset_token, password: "NewStrongPassword456!" },
    });
    assert.equal(reset.status, 200);

    // Old password rejected, new password works
    const oldLogin = await api("/api/auth/login", {
      method: "POST",
      body: { email: "alice@example.com", password: "StrongPassword123!" },
    });
    assert.equal(oldLogin.status, 400);

    const newLogin = await api("/api/auth/login", {
      method: "POST",
      body: { email: "alice@example.com", password: "NewStrongPassword456!" },
    });
    assert.equal(newLogin.status, 200);
    userACookie = newLogin.cookie;
  });

  test("OAuth security: emergentagent endpoint removed, redirect_uri allowlisted, state CSRF enforced", async () => {
    // Removed backdoor must 404
    const removed = await api("/api/auth/google/session", {
      method: "POST",
      body: { session_id: "fake" },
    });
    assert.equal(removed.status, 404);

    // Untrusted redirect_uri must be rejected
    const badRedirect = await api(
      "/api/auth/google/url?redirect_uri=" + encodeURIComponent("https://evil.example.com/auth/callback")
    );
    assert.equal(badRedirect.status, 400);

    // Valid redirect_uri sets httpOnly oauth_state cookie
    const okRedirect = await api(
      "/api/auth/google/url?redirect_uri=" + encodeURIComponent("https://skemat.online/auth/callback")
    );
    assert.equal(okRedirect.status, 200);
    assert.equal(okRedirect.data.configured, true);
    const stateCookie = extractCookies(okRedirect);
    assert.match(stateCookie, /oauth_state=/);

    // Mismatched state must be rejected 401
    const badState = await api("/api/auth/google/callback", {
      method: "POST",
      cookie: stateCookie,
      body: {
        code: "fake-code",
        redirect_uri: "https://skemat.online/auth/callback",
        state: "wrong-state-value-1234567890abcdef",
      },
    });
    assert.equal(badState.status, 401);
  });

  test("Multi-tenant IDOR isolation & prototype-pollution defense on docKind", async () => {
    const createA = await api("/api/projects", {
      method: "POST",
      cookie: userACookie,
      body: { name: "Alice Private SaaS", description: "Secret architecture" },
    });
    assert.equal(createA.status, 200);
    projectAId = createA.data.id;

    // Free plan blocks 2nd active project
    const secondA = await api("/api/projects", {
      method: "POST",
      cookie: userACookie,
      body: { name: "Second Project Should Fail" },
    });
    assert.equal(secondA.status, 403);
    assert.equal(secondA.data.code, "TIER_LIMIT_REACHED");

    // Prototype pollution attempt on docKind must fail with 400
    const protoAttempt = await api(`/api/projects/${projectAId}/docs/__proto__`, {
      method: "PUT",
      cookie: userACookie,
      body: { notes: "polluted" },
    });
    assert.equal(protoAttempt.status, 400);

    // Register User B and attempt cross-tenant IDOR on Alice's project
    const regB = await api("/api/auth/register", {
      method: "POST",
      body: { email: "bob@example.com", name: "Bob Attacker", password: "BobPassword123!" },
    });
    assert.equal(regB.status, 200);
    userBCookie = regB.cookie;

    for (const [method, route] of [
      ["GET", `/api/projects/${projectAId}`],
      ["PATCH", `/api/projects/${projectAId}`],
      ["DELETE", `/api/projects/${projectAId}`],
      ["GET", `/api/projects/${projectAId}/artifacts/brief`],
      ["GET", `/api/projects/${projectAId}/chat`],
    ]) {
      const res = await api(route, { method, cookie: userBCookie, body: method === "PATCH" ? { name: "Hacked" } : undefined });
      assert.equal(res.status, 404, `IDOR check failed for ${method} ${route}`);
    }
  });

  test("SSRF validator blocks private, loopback, IPv6-mapped, and metadata targets in production", () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      assert.equal(isPrivateOrReservedIp("127.0.0.1"), true);
      assert.equal(isPrivateOrReservedIp("::ffff:127.0.0.1"), true);
      assert.equal(isPrivateOrReservedIp("169.254.169.254"), true);
      assert.equal(isPrivateOrReservedIp("100.64.0.1"), true);
      assert.equal(isPrivateOrReservedIp("8.8.8.8"), false);

      assert.equal(validateClientEndpointUrl("http://api.openai.com/v1").ok, false);
      assert.equal(validateClientEndpointUrl("https://169.254.169.254/latest").ok, false);
      assert.equal(validateClientEndpointUrl("https://2130706433/v1").ok, false);
      assert.equal(validateClientEndpointUrl("https://[::ffff:127.0.0.1]/v1").ok, false);
      assert.equal(validateClientEndpointUrl("https://api.openai.com/v1").ok, true);
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  test("Whop billing: Team Studio checkout blocked, webhook Standard Webhooks HMAC + idempotency + single ledger row + deactivation downgrade", async () => {
    // Active provider must be whop
    const plansRes = await api("/api/billing/plans");
    assert.equal(plansRes.status, 200);
    assert.equal(plansRes.data.active_provider, "whop");

    // Team checkout must be blocked while coming_soon
    const teamCheckout = await api("/api/billing/checkout", {
      method: "POST",
      cookie: userACookie,
      body: { plan: "team", interval: "monthly" },
    });
    assert.equal(teamCheckout.status, 400);
    assert.match(teamCheckout.data.detail, /launching soon/i);

    const secret = process.env.WHOP_WEBHOOK_SECRET;

    // Invalid signature must be rejected 401 even outside production
    const badSig = await api("/api/billing/webhook/whop", {
      method: "POST",
      body: { id: "msg_bad_1", type: "membership.activated", data: {} },
      headers: {
        "webhook-id": "msg_bad_1",
        "webhook-timestamp": String(Math.floor(Date.now() / 1000)),
        "webhook-signature": "v1,invalidbase64signature==",
      },
    });
    assert.equal(badSig.status, 401);

    // Valid membership.activated upgrades Alice to pro (matched via plan.id) without creating duplicate tx
    const actPayload = JSON.stringify({
      id: "msg_mem_act_1",
      type: "membership.activated",
      data: {
        id: "mber_01test",
        status: "active",
        valid: true,
        manage_url: "https://whop.com/billing/manage/mber_01test",
        user: { id: "user_whop_01test", email: "alice@example.com" },
        plan: { id: "plan_test_pro_monthly" },
        metadata: { user_id: userAId },
      },
    });
    const actRes = await api("/api/billing/webhook/whop", {
      method: "POST",
      body: actPayload,
      headers: signWhopBody(actPayload, secret, { msgId: "msg_mem_act_1" }),
    });
    assert.equal(actRes.status, 200);
    assert.equal(actRes.data.plan, "pro");

    // Valid payment.succeeded records exactly ONE transaction with receipt_url persisted in SQLite
    const txPayload = JSON.stringify({
      id: "msg_pay_done_1",
      type: "payment.succeeded",
      data: {
        id: "pay_01test",
        status: "succeeded",
        currency: "usd",
        final_amount: 19,
        receipt_url: "https://whop.com/receipts/pay_01test",
        user: { id: "user_whop_01test", email: "alice@example.com" },
        membership: { id: "mber_01test" },
      },
    });
    const txHeaders = signWhopBody(txPayload, secret, { msgId: "msg_pay_done_1" });
    const txRes = await api("/api/billing/webhook/whop", {
      method: "POST",
      body: txPayload,
      headers: txHeaders,
    });
    assert.equal(txRes.status, 200);

    // Replay of same webhook-id must be idempotent
    const replayTx = await api("/api/billing/webhook/whop", {
      method: "POST",
      body: txPayload,
      headers: txHeaders,
    });
    assert.equal(replayTx.status, 200);
    assert.equal(replayTx.data.status, "already_processed");

    // Verify SQLite persisted exactly 1 transaction WITH receipt_url intact and amount in cents (1900)
    const reloaded = await loadStateFromSqlite();
    const aliceTxs = reloaded.transactions.filter((t) => t.user_id === userAId);
    assert.equal(aliceTxs.length, 1);
    assert.equal(aliceTxs[0].amount, 1900);
    assert.equal(aliceTxs[0].receipt_url, "https://whop.com/receipts/pay_01test");

    // Deactivated / paused membership must downgrade user plan to free
    const pausePayload = JSON.stringify({
      id: "msg_mem_deact_1",
      type: "membership.updated",
      data: {
        id: "mber_01test",
        status: "paused",
        valid: false,
        user: { id: "user_whop_01test" },
      },
    });
    const pauseRes = await api("/api/billing/webhook/whop", {
      method: "POST",
      body: pausePayload,
      headers: signWhopBody(pausePayload, secret, { msgId: "msg_mem_deact_1" }),
    });
    assert.equal(pauseRes.status, 200);
    assert.equal(pauseRes.data.plan, "free");
  });

  test("AI chat endpoint respects builtin mode (zero external LLM calls) and persists messages", async () => {
    const start = Date.now();
    const builtinChat = await api(`/api/projects/${projectAId}/chat`, {
      method: "POST",
      cookie: userACookie,
      body: {
        message: "Add an invoices table with status and due_date",
        llm_config: { mode: "builtin", provider: "builtin" },
      },
    });
    const elapsed = Date.now() - start;
    assert.equal(builtinChat.status, 200);
    assert.ok(builtinChat.data.assistant_message);
    assert.ok(elapsed < 2000, `Builtin engine should be instant, took ${elapsed}ms`);

    const reloaded = await loadStateFromSqlite();
    assert.ok((reloaded.chats[projectAId] || []).length >= 2);
  });

  test("POST /api/projects with idea_prompt awaits daily AI quota and returns created project", async () => {
    const createWithPrompt = await api("/api/projects", {
      method: "POST",
      cookie: userBCookie,
      body: {
        idea_prompt: "Build a simple task tracker with users and tasks",
        llm_config: { mode: "builtin", provider: "builtin" },
      },
    });
    assert.equal(createWithPrompt.status, 200);
    assert.ok(createWithPrompt.data.id);
    assert.ok(createWithPrompt.data.name);
  });
});
