#!/usr/bin/env bash
# One-time server initialization for the Docker CI/CD stack.
# Run as root ONCE. Afterwards GitHub Actions updates the site by itself.
#
# Usage:
#   DEPLOY_PUBKEY='ssh-ed25519 AAAA... github-actions-deploy' bash init-server.sh
#
# DEPLOY_PUBKEY is the public half of the key whose private half goes into
# both repos' SSH_PRIVATE_KEY secret. It is restricted to running
# /opt/app/deploy.sh only; it cannot open a shell.
# Does NOT touch port 443 (Reality / Hysteria2 node stays as-is).
set -Eeuo pipefail
step() { echo; echo "==> [$(date '+%H:%M:%S')] $*"; }
trap 'echo; echo "!! FAILED at line $LINENO. Fix the error above and re-run; safe to re-run." >&2' ERR

[ "$(id -u)" -eq 0 ] || { echo "Run as root."; exit 1; }
RAW=https://raw.githubusercontent.com/xinghaodong/my-nest/nestmain/deploy
APP=/opt/app

step "Machine check"
free -h; df -h / | tail -1; nproc
ss -tlnp | grep -E ':(80|443) ' || true

step "Swap 2G (only if none)"
if [ "$(swapon --show --noheadings | wc -l)" -eq 0 ]; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile
  mkswap /swapfile && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
free -h

step "Install Docker (skip if present)"
if ! command -v docker >/dev/null; then
  apt-get update
  apt-get install -y ca-certificates curl openssl ufw
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker
docker --version; docker compose version

step "Deploy user + restricted deploy key"
id deploy >/dev/null 2>&1 || useradd --create-home --shell /bin/bash deploy
usermod -aG docker deploy
install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
touch /home/deploy/.ssh/authorized_keys
if [ -n "${DEPLOY_PUBKEY:-}" ]; then
  LINE="command=\"$APP/deploy.sh\",no-agent-forwarding,no-port-forwarding,no-pty,no-X11-forwarding $DEPLOY_PUBKEY"
  grep -qF "$DEPLOY_PUBKEY" /home/deploy/.ssh/authorized_keys || echo "$LINE" >> /home/deploy/.ssh/authorized_keys
  echo "deploy key installed (forced command: $APP/deploy.sh)"
else
  echo "WARNING: DEPLOY_PUBKEY not given; auto-deploy will not work until the key is added."
fi
chown deploy:deploy /home/deploy/.ssh/authorized_keys
chmod 600 /home/deploy/.ssh/authorized_keys

step "App directory, compose file, deploy script"
mkdir -p "$APP"
curl -fsSL "$RAW/docker-compose.yml" -o "$APP/docker-compose.yml"
curl -fsSL "$RAW/deploy.sh" -o "$APP/deploy.sh"
chmod +x "$APP/deploy.sh"

step "Secrets .env (generated once on this server, never in GitHub)"
if [ ! -f "$APP/.env" ]; then
  umask 077
  cat > "$APP/.env" <<EOF
DB_USERNAME=nest
DB_PASSWORD=$(openssl rand -hex 24)
DB_ROOT_PASSWORD=$(openssl rand -hex 24)
DB_DATABASE=nestdatabase
REDIS_PASSWORD=$(openssl rand -hex 24)
REDIS_DB=0
REDIS_PREFIX=nest:
JWT_SECRET=$(openssl rand -hex 32)
JWT_EXPIRES_IN=1h
REFRESH_SECRET=$(openssl rand -hex 32)
REFRESH_EXPIRES_IN=24h
DEFAULT_PASSWORD=$(openssl rand -hex 12)
ALIYUN_API_KEY=
ZHIPU_API_KEY=
MODEL_PROVIDER=ollama
OLLAMA_HOST=http://127.0.0.1:11434
ODM_URL=http://127.0.0.1:3050
ODM_DATA_DIR=uploads/odm_cache
MODELS_DIR=uploads/models
EOF
  echo "generated $APP/.env"
else
  echo "$APP/.env exists, keeping it"
fi
chown -R deploy:deploy "$APP"
chmod 600 "$APP/.env"

step "Firewall: allow 80 if ufw is active (22/443 rules unchanged)"
if ufw status 2>/dev/null | grep -q 'Status: active'; then ufw allow 80/tcp; fi

step "Pull images and start stack"
cd "$APP"
docker compose pull
docker compose up -d

step "Wait for MySQL, import seed dump only if database is empty"
# shellcheck disable=SC1091
source "$APP/.env"
for i in $(seq 1 60); do
  docker compose exec -T mysql mysqladmin ping -h localhost >/dev/null 2>&1 && break
  sleep 2
done
TABLES="$(docker compose exec -T mysql mysql -u root -p"$DB_ROOT_PASSWORD" -N -e \
  "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='nestdatabase'" 2>/dev/null)"
if [ "$TABLES" -eq 0 ]; then
  echo "importing seed dump from GitHub repo"
  curl -fsSL https://raw.githubusercontent.com/xinghaodong/my-nest/nestmain/test-2026-12-09_142043-dump.sql \
    | grep -viE '^(CREATE DATABASE|USE )' \
    | docker compose exec -T mysql mysql -u root -p"$DB_ROOT_PASSWORD" nestdatabase
  docker compose restart api
else
  echo "nestdatabase already has $TABLES tables, skipping import"
fi

step "Verify"
sleep 5
docker compose ps
echo "--- frontend: $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/)"
echo "--- api via nginx: $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/api/ || echo unreachable)"
free -h
echo
echo "DONE. Open ${PUBLIC_URL:-https://app.myxhd.cc.cd/} and log in with your existing account."
echo "From now on: push code -> GitHub builds image -> server auto-updates."
