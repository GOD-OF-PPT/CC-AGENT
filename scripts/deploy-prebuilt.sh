#!/usr/bin/env bash
# Build CC-AGENT (protocol, cloud, web, and 3-platform cc-host binaries) locally,
# rsync only lightweight artifacts to the VPS, build the minimal runner image,
# recreate cc-agent-cloud, and prune dangling images so small VPSes never OOM.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VPS_HOST="${VPS_HOST:-root@49.51.198.23}"
VPS_SSH_KEY="${VPS_SSH_KEY:-/Users/gordon/githome/cpa-domain/guigu.pem}"
VPS_COMPOSE_DIR="${VPS_COMPOSE_DIR:-/opt/cc-agent-compose}"
VPS_STAGE_DIR="${VPS_COMPOSE_DIR}/prebuilt"
LOCAL_STAGE="${ROOT_DIR}/.deploy-prebuilt"

SSH_OPTS=(-i "${VPS_SSH_KEY}" -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=15)

echo "==> [1/5] Building protocol, cloud, and web locally..."
cd "${ROOT_DIR}"
pnpm build

echo "==> [2/5] Cross-compiling cc-host binaries locally..."
rm -rf "${LOCAL_STAGE}"
mkdir -p "${LOCAL_STAGE}/downloads" \
         "${LOCAL_STAGE}/deploy" \
         "${LOCAL_STAGE}/packages/protocol" \
         "${LOCAL_STAGE}/apps/cloud" \
         "${LOCAL_STAGE}/apps/web"

(
  cd "${ROOT_DIR}/host"
  CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o "${LOCAL_STAGE}/downloads/cc-host-windows-amd64.exe" ./cmd/cc-host
  CGO_ENABLED=0 GOOS=darwin  GOARCH=arm64 go build -trimpath -ldflags="-s -w" -o "${LOCAL_STAGE}/downloads/cc-host-darwin-arm64" ./cmd/cc-host
  CGO_ENABLED=0 GOOS=darwin  GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o "${LOCAL_STAGE}/downloads/cc-host-darwin-amd64" ./cmd/cc-host
)

echo "==> [3/5] Staging minimal production artifacts..."
cp "${ROOT_DIR}/package.json" "${ROOT_DIR}/pnpm-lock.yaml" "${ROOT_DIR}/pnpm-workspace.yaml" "${LOCAL_STAGE}/"
cp "${ROOT_DIR}/deploy/Dockerfile.prebuilt" "${LOCAL_STAGE}/deploy/Dockerfile.prebuilt"
cp "${ROOT_DIR}/packages/protocol/package.json" "${LOCAL_STAGE}/packages/protocol/"
cp -R "${ROOT_DIR}/packages/protocol/dist" "${LOCAL_STAGE}/packages/protocol/dist"
cp "${ROOT_DIR}/apps/cloud/package.json" "${LOCAL_STAGE}/apps/cloud/"
cp -R "${ROOT_DIR}/apps/cloud/dist" "${LOCAL_STAGE}/apps/cloud/dist"
cp "${ROOT_DIR}/apps/web/package.json" "${LOCAL_STAGE}/apps/web/"
cp -R "${ROOT_DIR}/apps/web/dist" "${LOCAL_STAGE}/apps/web/dist"

echo "==> [4/5] Syncing prebuilt artifacts to ${VPS_HOST}:${VPS_STAGE_DIR}..."
ssh "${SSH_OPTS[@]}" "${VPS_HOST}" "mkdir -p '${VPS_STAGE_DIR}'"
rsync -az --delete -e "ssh ${SSH_OPTS[*]}" "${LOCAL_STAGE}/" "${VPS_HOST}:${VPS_STAGE_DIR}/"

echo "==> [5/5] Building lightweight image and recreating cc-agent-cloud on VPS..."
ssh "${SSH_OPTS[@]}" "${VPS_HOST}" bash -s <<EOF
set -euo pipefail
cd "${VPS_STAGE_DIR}"
docker build -f deploy/Dockerfile.prebuilt -t cc-agent-cloud:latest .
cd "${VPS_COMPOSE_DIR}"
docker compose up -d --no-build --force-recreate cloud
docker image prune -f >/dev/null || true
EOF

rm -rf "${LOCAL_STAGE}"
echo "==> Deploy complete!"
