import test, { describe } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import {
  PLANS,
  createCheckoutSession,
  verifyWhopWebhookSignature,
  handleWhopWebhookEvent,
  getCustomerPortalUrl,
} from "../server/billing.js";

function makeWhopHeaders(rawBody, secret, { msgId = "msg_test_001", ts = Math.floor(Date.now() / 1000) } = {}) {
  const key = secret.startsWith("whsec_")
    ? Buffer.from(secret.slice("whsec_".length), "base64")
    : Buffer.from(secret, "utf8");
  const sig = crypto.createHmac("sha256", key).update(`${msgId}.${ts}.${rawBody}`).digest("base64");
  return {
    "webhook-id": msgId,
    "webhook-timestamp": String(ts),
    "webhook-signature": `v1,${sig}`,
  };
}

describe("Whop Billing Unit & Lifecycle Suite", () => {
  test("verifyWhopWebhookSignature validates Standard Webhooks with ws_ literal secret, rotation, and replay window", () => {
    const secret = "ws_01test_whop_secret_literal_bytes_key";
    const payload = JSON.stringify({ id: "msg_1", type: "membership.activated", data: { id: "mber_1" } });

    // Valid signature
    const headers = makeWhopHeaders(payload, secret, { msgId: "msg_1" });
    assert.equal(verifyWhopWebhookSignature(payload, headers, secret).valid, true);

    // Multiple space-delimited signatures (key rotation)
    const rotatedHeaders = {
      ...headers,
      "webhook-signature": `v1,fakeOldKeySig== ${headers["webhook-signature"]}`,
    };
    assert.equal(verifyWhopWebhookSignature(payload, rotatedHeaders, secret).valid, true);

    // Tampered body fails
    assert.equal(verifyWhopWebhookSignature(payload + " ", headers, secret).valid, false);

    // Expired timestamp (> 5 min) fails
    const oldHeaders = makeWhopHeaders(payload, secret, {
      msgId: "msg_old",
      ts: Math.floor(Date.now() / 1000) - 400,
    });
    assert.equal(verifyWhopWebhookSignature(payload, oldHeaders, secret).valid, false);

    // Missing headers fail
    assert.equal(verifyWhopWebhookSignature(payload, {}, secret).valid, false);
  });

  test("createCheckoutSession falls back cleanly to hosted Whop plan URL with prefill params", async () => {
    const prevKey = process.env.WHOP_API_KEY;
    const prevPlan = process.env.WHOP_PRO_MONTHLY_PLAN_ID;
    const prevUrl = process.env.WHOP_PRO_MONTHLY_URL;
    try {
      delete process.env.WHOP_API_KEY;
      delete process.env.WHOP_PRO_MONTHLY_URL;
      process.env.WHOP_PRO_MONTHLY_PLAN_ID = "plan_test_pro_mo_123";

      const session = await createCheckoutSession({
        user: { id: "u_1", email: "founder@skemat.online" },
        planId: "pro",
        interval: "monthly",
        redirectUrl: "https://skemat.online/billing?checkout=success",
      });
      assert.equal(session.provider, "whop");
      assert.match(session.checkout_url, /^https:\/\/whop\.com\/checkout\/plan_test_pro_mo_123/);
      assert.match(session.checkout_url, /email=founder%40skemat\.online/);
    } finally {
      if (prevKey !== undefined) process.env.WHOP_API_KEY = prevKey;
      else delete process.env.WHOP_API_KEY;
      if (prevPlan !== undefined) process.env.WHOP_PRO_MONTHLY_PLAN_ID = prevPlan;
      else delete process.env.WHOP_PRO_MONTHLY_PLAN_ID;
      if (prevUrl !== undefined) process.env.WHOP_PRO_MONTHLY_URL = prevUrl;
      else delete process.env.WHOP_PRO_MONTHLY_URL;
    }
  });

  test("handleWhopWebhookEvent handles full lifecycle: activate -> payment.succeeded -> payment.failed -> deactivated", async () => {
    const user = { id: "usr_whop_1", email: "dev@skemat.online", plan: "free", subscription: null };
    const db = { users: [user], processed_webhooks: [], subscriptions: {}, transactions: [] };

    // 1. Activate
    const actRes = await handleWhopWebhookEvent(
      db,
      {
        id: "msg_a",
        type: "membership.activated",
        data: {
          id: "mber_100",
          status: "active",
          valid: true,
          manage_url: "https://whop.com/billing/manage/mber_100",
          user: { id: "user_w1", email: "dev@skemat.online" },
          plan: { id: "plan_pro_yr", billing_period: 365 },
          metadata: { user_id: "usr_whop_1", plan: "pro", interval: "yearly" },
        },
      },
      null,
      "msg_a"
    );
    assert.equal(actRes.status, "success");
    assert.equal(user.plan, "pro");
    assert.equal(user.subscription.provider, "whop");
    assert.equal(user.subscription.interval, "yearly");

    // 2. Payment succeeded ($190 -> 19000 cents)
    const payRes = await handleWhopWebhookEvent(
      db,
      {
        id: "msg_p",
        type: "payment.succeeded",
        data: {
          id: "pay_100",
          final_amount: 190,
          currency: "usd",
          receipt_url: "https://whop.com/receipts/pay_100",
          membership: { id: "mber_100" },
        },
      },
      null,
      "msg_p"
    );
    assert.equal(payRes.status, "success");
    assert.equal(db.transactions.length, 1);
    assert.equal(db.transactions[0].amount, 19000);
    assert.equal(db.transactions[0].currency, "USD");

    // 3. Payment failed marks past_due
    const failRes = await handleWhopWebhookEvent(
      db,
      {
        id: "msg_f",
        type: "payment.failed",
        data: { id: "pay_101", membership: { id: "mber_100" } },
      },
      null,
      "msg_f"
    );
    assert.equal(failRes.status, "success");
    assert.equal(user.subscription.status, "past_due");

    // 4. Customer portal returns manage_url
    const portalUrl = await getCustomerPortalUrl(user.subscription, null);
    assert.equal(portalUrl, "https://whop.com/billing/manage/mber_100");

    // 5. Deactivated downgrades to free
    const deactRes = await handleWhopWebhookEvent(
      db,
      {
        id: "msg_d",
        type: "membership.deactivated",
        data: { id: "mber_100", status: "expired", valid: false },
      },
      null,
      "msg_d"
    );
    assert.equal(deactRes.status, "success");
    assert.equal(user.plan, "free");
    assert.equal(user.subscription.status, "expired");
    assert.equal(PLANS.pro.price.monthly, 19);
  });
});
