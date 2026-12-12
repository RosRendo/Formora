# Skemat SaaS Production Deployment Guide

This guide covers production deployment for **Skemat (Blueprint OS)** (`skemat.online`) as a high-performance, single-container full-stack SaaS application.

---

## 1. System Architecture

Skemat runs as a unified, high-efficiency Node.js application:
* **Frontend:** React 19 + Tailwind CSS + Lucide icons pre-compiled with Vite into static assets (`dist/`).
* **Backend:** Node.js 22+ Express API serving both JSON endpoints under `/api/*` and the static SPA bundle for all other routes.
* **Database:** **Neon Postgres** via `pg.Pool` (`DATABASE_URL` pooled PgBouncer for runtime queries, `DATABASE_URL_UNPOOLED` for startup DDL migrations), with local SQLite WAL fallback when `DATABASE_URL` is unset.
* **Billing:** Whop (`whop.com`) Checkout & Subscriptions with Standard Webhooks HMAC-SHA256 signature verification, automated membership lifecycle, and billing portal.
* **AI Engine:** Universal Server AI router supporting OpenRouter, Gemini 2.5, DeepSeek V3, Groq, Anthropic, or OpenAI.

---

## 2. Production Environment Variables Checklist

Before starting, copy `.env.example` to `.env` or set these in your hosting provider's dashboard:

```env
# Server Runtime
NODE_ENV=production
PORT=3001

# Security (CRITICAL: Must be >= 32 random characters in production)
JWT_SECRET=generate-a-strong-random-64-character-secret-key-here
CORS_ORIGIN=https://skemat.online,https://app.skemat.online
FRONTEND_URL=https://skemat.online

# Neon Postgres (Primary — pulled automatically via `neon deploy`)
DATABASE_URL=postgresql://user:password@ep-example-pooler.region.aws.neon.tech/neondb?channel_binding=require&sslmode=require
DATABASE_URL_UNPOOLED=postgresql://user:password@ep-example.region.aws.neon.tech/neondb?channel_binding=require&sslmode=require
NEON_BRANCH=production

# Whop Billing & Subscriptions (whop.com)
BILLING_PROVIDER=whop
WHOP_API_KEY=...
WHOP_COMPANY_ID=biz_...
WHOP_WEBHOOK_SECRET=ws_...
WHOP_PRO_MONTHLY_PLAN_ID=plan_...
WHOP_PRO_YEARLY_PLAN_ID=plan_...
WHOP_TEAM_MONTHLY_PLAN_ID=plan_...
WHOP_TEAM_YEARLY_PLAN_ID=plan_...

# Server-Managed AI Architect (Universal SaaS Default)
AI_PROVIDER=openrouter
AI_MODEL=anthropic/claude-3.5-sonnet
AI_API_KEY=sk-or-v1-...
ALLOW_USER_LLM_CONFIG=true
ALLOW_LOCAL_LLM_ENDPOINTS=false
```

---

## 3. Deployment Option A: Docker & Docker Compose (Recommended)

Skemat includes a production-ready multi-stage `Dockerfile` and `docker-compose.yml`.

### Quick Start:
```bash
# 1. Build and start in detached mode
docker compose up -d --build

# 2. Check logs
docker compose logs -f skemat

# 3. Verify healthcheck
curl http://localhost:3001/api/health
```

### Volume Persistence:
SQLite data is stored in the Docker volume `skemat_data` mounted at `/app/server/data`. Your database will persist across container rebuilds and image updates.

---

## 4. Deployment Option B: Bare VPS (Ubuntu / Debian with PM2 & Nginx)

### Prerequisites:
* Ubuntu 22.04 or 24.04 LTS
* Node.js v22.x or later:
  ```bash
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs nginx certbot python3-certbot-nginx
  sudo npm install -g pm2
  ```

### Build & Run with PM2:
```bash
# 1. Clone repository
git clone https://github.com/your-username/skemat.git /var/www/skemat
cd /var/www/skemat

# 2. Install dependencies & build frontend bundle
npm ci
npm run build

# 3. Configure production environment
cp .env.example .env
nano .env

# 4. Start with PM2
pm2 start ecosystem.config.cjs --env production
pm2 save
pm2 startup
```

### Nginx Configuration (`/etc/nginx/sites-available/skemat`):
```nginx
server {
    server_name skemat.online app.skemat.online;

    client_max_body_size 25M;

    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
    }
}
```

Enable site & obtain free SSL certificate:
```bash
sudo ln -s /etc/nginx/sites-available/skemat /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d skemat.online -d app.skemat.online
```

---

## 5. Deployment Option C: Railway / Render / Fly.io (PaaS)

Skemat is 100% compatible with modern PaaS platforms:
1. Connect your GitHub repository to Railway or Render.
2. Set **Build Command:** `npm run build`
3. Set **Start Command:** `npm start` (runs `node server/server.js`)
4. Add a **Persistent Disk** mounted at `/app/server/data` (or set `DATABASE_PATH` to the mounted volume path).
5. Paste your environment variables into the dashboard.

---

## 6. Whop Billing Setup Checklist (whop.com)

1. **Create Products & Pricing Plans on Whop:**
   * Open your [Whop Dashboard](https://whop.com/dashboard) &rarr; **Products**.
   * Create pricing plans for **Pro Builder**:
     - Monthly plan ($19/mo) &rarr; copy the Plan ID (`plan_...`).
     - Annual plan ($190/yr) &rarr; copy the Plan ID (`plan_...`).
   * *(Optional)* Create pricing plans for **Team Studio** ($49/mo and $490/yr).
2. **Configure Webhook Destination:**
   * Go to **Developer &rarr; Webhooks &rarr; Create Webhook**.
   * Set **Endpoint URL:** `https://formora-production-36b87a30.up.railway.app/api/billing/webhook/whop` (or `https://skemat.online/api/billing/webhook/whop`).
   * Select events:
     - `membership.activated`
     - `membership.updated`
     - `membership.deactivated`
     - `payment.succeeded`
     - `payment.failed`
   * Copy the **Webhook Secret** (`ws_...`) into `WHOP_WEBHOOK_SECRET`.
3. **Generate a Whop API Key:**
   * Go to **Developer &rarr; API Keys &rarr; Create API Key**.
   * Grant permissions for `checkout_configuration:create`, `member:basic:read`, and `plan:basic:read`.
   * Copy your **Company ID** (`biz_...`) and **API Key**.
4. **Update Environment Variables:**
   * In Railway (or your server `.env`):
     - `BILLING_PROVIDER=whop`
     - `WHOP_API_KEY=...`
     - `WHOP_COMPANY_ID=biz_...`
     - `WHOP_WEBHOOK_SECRET=ws_...`
     - `WHOP_PRO_MONTHLY_PLAN_ID=plan_...`
     - `WHOP_PRO_YEARLY_PLAN_ID=plan_...`
     - `WHOP_TEAM_MONTHLY_PLAN_ID=plan_...`
     - `WHOP_TEAM_YEARLY_PLAN_ID=plan_...`

---

## 7. Automated SQLite Database Backups

Because SQLite is running in WAL mode, you can safely create online hot backups without stopping the server using a daily cron job:

```bash
# /etc/cron.daily/skemat-backup
#!/bin/bash
BACKUP_DIR="/var/backups/skemat"
mkdir -p "$BACKUP_DIR"
TIMESTAMP=$(date +"%Y%m%d_%H%M%S")
# Safe SQLite vacuum backup
sqlite3 /var/www/skemat/server/data/skemat.sqlite ".backup '$BACKUP_DIR/skemat_$TIMESTAMP.sqlite'"
# Keep last 14 days of backups
find "$BACKUP_DIR" -type f -name "*.sqlite" -mtime +14 -delete
```
Make executable: `sudo chmod +x /etc/cron.daily/skemat-backup`
