# Skemat (Formora) — Security & Production Readiness Audit

**Audit Date:** 2026-12-09  
**Status:** **READY FOR PRODUCTION LAUNCH (Zero `[BLOCKER]` Issues Remaining)**  
**Verification:**
- `node --test tests/security-and-api.test.js`: **8/8 PASS**
- `vite build`: **PASS** (`index` bundle reduced 78% from `585 kB` → `128 kB` via route-level `React.lazy`)
- Node.js syntax checks (`server/*.js`): **9/9 PASS**

---

## Resolved `[BLOCKER]` Issues

1. **Docker Secret & Database Leak Prevention (`.dockerignore`)**
   - Excluded `.env`, `.env.*` (except `.env.example`), `server/data`, `server/db.json`, `*.sqlite*`, `replica`, and `tests` from Docker build contexts.
2. **OAuth Hardening & Removal of External `emergentagent.com` Auth Backdoor (`server/server.js`, `src/pages/Login.jsx`, `src/pages/AuthCallback.jsx`)**
   - Removed `POST /api/auth/google/session` and all `emergentagent.com` fallback URLs.
   - Added cryptographic `oauth_state` `httpOnly` cookie + `crypto.timingSafeEqual` verification to prevent OAuth Login CSRF.
   - Added strict `redirect_uri` origin allowlist validation.
   - Enforced `profile.email_verified === true` and neutralized pre-account takeover by invalidating unverified password hashes and revoking existing refresh tokens when a verified Google owner claims the account.
3. **Team Studio (`$49/mo`) Gated Until Multi-Seat Workspaces Launch (`server/billing.js`, `src/pages/Billing.jsx`, `src/pages/Landing.jsx`)**
   - Marked `PLANS.team.coming_soon = true`, rejected `team` checkout on the API, and switched Pricing/Billing cards to *"Request Early Access"* (`mailto:sales@skemat.online`).
4. **Targeted Incremental SQLite WAL Persistence (`server/database.js`, `server/server.js`)**
   - Replaced full-database wipe-and-reinsert (`persistStateToSqlite` on every request) with targeted per-entity SQL upserts/deletes and atomic project/billing transactions.
   - Created `path.dirname(SQLITE_PATH)` automatically on boot for custom mounted volumes.
   - Added `SIGTERM`/`SIGINT` graceful shutdown (`PRAGMA wal_checkpoint(TRUNCATE)` + `sqlite.close()`).
5. **AI Cost Protection & DNS-Backed SSRF Defense (`server/server.js`, `server/llmProviders.js`)**
   - Added per-user AI rate limiting (`aiRateLimiter`) and persistent daily AI quotas (`ai_usage_daily`: Starter 20/day, Pro 200/day).
   - Fixed `runUnifiedLiveLlm` to honor explicit `mode: "builtin"` without invoking external paid LLMs.
   - Hardened client custom endpoint validation with async `dns.lookup(..., { all: true })`, IPv6-mapped IPv4 / CGNAT / metadata IP blocking, and `redirect: "error"` on outbound client-override `fetch()` calls.
6. **Reverse Proxy Support (`server/server.js`)**
   - Enabled `app.set("trust proxy", 1)` so rate limiters and Paddle `customer_ip_address` operate per real client IP behind Railway/Nginx/Vercel.

---

## Resolved `[HIGH]` Issues

- **Paddle Billing Lifecycle Fixes (`server/billing.js`, `server/database.js`, `server/server.js`):**
  - Authoritative plan/interval matching by configured `PADDLE_*_PRICE_ID`.
  - Single-event deterministic transaction recording (`transaction.completed` keyed by `tx_${data.id}`) eliminating duplicate ledger rows.
  - Persisted `receipt_url` cleanly in SQLite (`invoice_url` column).
  - Downgraded `user.plan = "free"` on `paused` and `canceled` subscriptions.
  - Strictly rejected invalid Paddle webhook signatures (`401`) whenever `PADDLE_WEBHOOK_SECRET_KEY` is configured (in both dev and prod).
  - Wired `POST /api/billing/sync` and `GET /api/billing/subscription?sync=true` to live Paddle `GET /subscriptions/:id`.
- **Zod Input Validation & Prototype Pollution Defense (`server/server.js`):**
  - Added strict `zod` validation schemas across auth, projects, artifacts, docs, decisions, tasks, chat, and checkout endpoints.
  - Strictly allowlisted `:kind` and `:docKind` params to block `__proto__`/`constructor` injection.
- **Password Reset Flow (`server/database.js`, `server/server.js`, `src/pages/Login.jsx`):**
  - Added `POST /api/auth/forgot-password` and `POST /api/auth/reset-password` with single-use SHA-256 hashed 30-min tokens, optional Resend email delivery, and full session revocation on reset.
- **Strict Production CORS, Global JSON Error Handler & React `ErrorBoundary`:**
  - Removed permissive `origin: true` CORS fallback in production.
  - Added 4-argument Express JSON error handler and frontend `src/components/ErrorBoundary.jsx`.
- **Automated Security & API Test Suite (`tests/security-and-api.test.js`):**
  - Added `npm test` covering auth, refresh rotation, password reset, OAuth CSRF/allowlist, multi-tenant IDOR, SSRF, Paddle HMAC/idempotency/ledger, and builtin AI engine persistence.

---

## Remaining Post-Launch Ops Recommendations
- **Error Telemetry:** Add `@sentry/node` and `@sentry/react` DSNs before scaling paid traffic.
- **Transactional Email:** Set `RESEND_API_KEY` in Railway/production env to deliver password reset emails live.
- **Automated Backups:** Enable the daily SQLite WAL backup cron documented in `PRODUCTION.md` (or Railway volume snapshots).
- **Hero Video Compression:** Compress `src/assets/kling-hero.mp4` (6.09 MB) to WebM/H.264 < 1.5 MB for faster mobile playback (`preload="metadata"` is now enabled).
