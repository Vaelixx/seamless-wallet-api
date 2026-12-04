# Self-Hosting Seamless Wallet API on a Linux VPS (No Docker Required)

Deploy **Seamless Wallet API** on any Ubuntu/Debian VPS (Hetzner, DigitalOcean, Linode, AWS Lightsail) in under 5 minutes using native **Node.js 20 LTS**, **PM2** (or **systemd**), **Caddy** (automatic Let's Encrypt HTTPS), and **PostgreSQL** (Neon/Supabase cloud or local).

---

## 1. Provision Node.js 20 LTS & Clone Repository

```bash
# Install Node.js 20 LTS + Caddy on Ubuntu/Debian
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs git caddy

# Create dedicated non-root user and directory
sudo useradd --system --create-home --shell /bin/bash wallet
sudo mkdir -p /opt/seamless-wallet-api/logs
sudo chown -R wallet:wallet /opt/seamless-wallet-api

# Clone and install
sudo -u wallet git clone https://github.com/Vaelixx/seamless-wallet-api.git /opt/seamless-wallet-api
cd /opt/seamless-wallet-api
sudo -u wallet npm ci
```

---

## 2. Configure Secrets, Migrate Database & Build

Run the interactive wizard (supports [Neon](https://neon.tech), [Supabase](https://supabase.com), or local `postgresql://localhost:5432/seamless_wallet`):

```bash
sudo -u wallet npm run setup
```

For production behind Caddy, ensure `.env` sets:
```dotenv
NODE_ENV="production"
TRUST_PROXY="1"
ENABLE_HOLD_CLEANUP="true"
```

Compile TypeScript to `dist/`:
```bash
sudo -u wallet npm run build
```

---

## 3. Run as a Background Service (Choose Option A or Option B)

### Option A: PM2 Cluster Mode (`ecosystem.config.cjs`)
Uses all CPU cores with automatic crash recovery and 50MB log rotation:

```bash
sudo npm install -g pm2
sudo -u wallet pm2 install pm2-logrotate
sudo -u wallet pm2 set pm2-logrotate:max_size 50M
sudo -u wallet pm2 set pm2-logrotate:retain 14

cd /opt/seamless-wallet-api
sudo -u wallet pm2 start ecosystem.config.cjs
sudo -u wallet pm2 save
sudo env PATH=$PATH:/usr/bin pm2 startup systemd -u wallet --hp /home/wallet
```

### Option B: Native Linux `systemd` (`deploy/wallet-api.service`)
Zero extra process manager dependencies, hardened with `ProtectSystem=strict` and `NoNewPrivileges=true`:

```bash
sudo cp /opt/seamless-wallet-api/deploy/wallet-api.service /etc/systemd/system/wallet-api.service
sudo systemctl daemon-reload
sudo systemctl enable --now wallet-api
sudo systemctl status wallet-api
```

---

## 4. Automatic HTTPS with Caddy (`deploy/Caddyfile`)

Edit `/etc/caddy/Caddyfile` using [`deploy/Caddyfile`](../deploy/Caddyfile), replacing `wallet.example.com` with your domain:

```caddyfile
wallet.example.com {
	encode zstd gzip
	reverse_proxy 127.0.0.1:3000 {
		header_up X-Forwarded-For {remote_host}
	}
}
```

Reload Caddy — TLS certificates are provisioned and renewed automatically:
```bash
sudo systemctl reload caddy
curl -s https://wallet.example.com/health
```

---

## 5. Monitoring (`/health` & Prometheus `/metrics`)

- **Uptime Kuma / Load Balancer Check:** Point HTTP monitor to `https://wallet.example.com/health` (expects `200 OK` with `{"success":true,"data":{"status":"ok"}}`).
- **Prometheus / Grafana Scrape Config:** Pass `ADMIN_API_KEY` from `.env` in the `X-Admin-Key` header:
  ```bash
  curl -H "X-Admin-Key: $ADMIN_API_KEY" https://wallet.example.com/metrics
  ```
  Exposes `wallet_http_requests_total`, `wallet_http_request_duration_ms_avg`, `wallet_db_active_connections`, and `wallet_transactions_total`.

---

## 6. Zero-Downtime Upgrades (`npm run upgrade`)

Pulls latest code, installs dependencies, regenerates Prisma Client, applies pending SQL migrations (`prisma migrate deploy`), rebuilds `dist/`, and verifies `/health`:

```bash
cd /opt/seamless-wallet-api
sudo -u wallet npm run upgrade

# Reload active service:
sudo -u wallet pm2 reload ecosystem.config.cjs --update-env
# OR if using systemd:
sudo systemctl restart wallet-api
```
