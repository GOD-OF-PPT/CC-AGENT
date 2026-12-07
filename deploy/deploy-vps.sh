#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo "=== CC-AGENT Overseas VPS One-Click Deployment ==="

if ! command -v docker >/dev/null 2>&1; then
  echo "Error: Docker is required. Install Docker Engine + Compose v2 first." >&2
  exit 1
fi

if [ ! -f ".env" ]; then
  echo "No deploy/.env found — generating initial deploy/.env from .env.example..."
  cp .env.example .env
  RAND_PG="$(openssl rand -hex 16 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' | cut -c1-32)"
  RAND_SESS="$(openssl rand -hex 32 2>/dev/null || head -c 64 /dev/urandom | od -An -tx1 | tr -d ' \n' | cut -c1-64)"
  RAND_BOOT="$(openssl rand -hex 24 2>/dev/null || head -c 48 /dev/urandom | od -An -tx1 | tr -d ' \n' | cut -c1-48)"
  sed -i.bak \
    -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=${RAND_PG}|" \
    -e "s|^SESSION_SECRET=.*|SESSION_SECRET=${RAND_SESS}|" \
    -e "s|^BOOTSTRAP_TOKEN=.*|BOOTSTRAP_TOKEN=${RAND_BOOT}|" \
    .env
  rm -f .env.bak
  chmod 600 .env
  echo ""
  echo "Created deploy/.env with strong random POSTGRES_PASSWORD, SESSION_SECRET, and BOOTSTRAP_TOKEN."
  echo "Please edit deploy/.env and set PUBLIC_ORIGIN (e.g. https://cc.example.com) and RP_ID (e.g. cc.example.com), then re-run this script!"
  exit 0
fi

# Verify domain placeholders were replaced
if grep -q "cc.example.com" .env; then
  echo "Error: deploy/.env still contains placeholder 'cc.example.com'. Please update PUBLIC_ORIGIN and RP_ID first." >&2
  exit 1
fi

echo "Building & starting PostgreSQL 16 + CC-AGENT Cloud + Caddy HTTPS..."
docker compose up -d --build

echo "Waiting for CC-AGENT Cloud health endpoint..."
for i in $(seq 1 30); do
  if docker compose exec -T cloud wget -qO- http://127.0.0.1:8787/api/health >/dev/null 2>&1; then
    echo "CC-AGENT Cloud is HEALTHY!"
    break
  fi
  sleep 2
done

echo ""
echo "=== Deployment Ready ==="
echo "Open your PUBLIC_ORIGIN in browser to complete single-owner Passkey/TOTP bootstrap."
echo "View logs / initial BOOTSTRAP_TOKEN with:"
echo "  cd deploy && docker compose logs -f cloud"
