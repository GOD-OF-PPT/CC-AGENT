# Multi-stage production Dockerfile for CC-AGENT Cloud + Web PWA + Cross-Compiled Host Binaries (Overseas VPS)
FROM golang:1.24-alpine AS host-builder
WORKDIR /src/host
COPY host/go.mod host/go.sum ./
RUN go mod download
COPY host ./
RUN mkdir -p /out \
  && CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o /out/cc-host-windows-amd64.exe ./cmd/cc-host \
  && CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -trimpath -ldflags="-s -w" -o /out/cc-host-darwin-arm64 ./cmd/cc-host \
  && CGO_ENABLED=0 GOOS=darwin GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o /out/cc-host-darwin-amd64 ./cmd/cc-host

FROM node:22-alpine AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.6.2 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/protocol/package.json ./packages/protocol/
COPY apps/cloud/package.json ./apps/cloud/
COPY apps/web/package.json ./apps/web/

RUN pnpm install --frozen-lockfile

COPY tsconfig.base.json ./
COPY packages/protocol ./packages/protocol
COPY apps/cloud ./apps/cloud
COPY apps/web ./apps/web

ENV NODE_OPTIONS="--max-old-space-size=768"
RUN pnpm build

FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8787
ENV WEB_DIST_DIR=/app/apps/web/dist
ENV HOST_BINARIES_DIR=/app/downloads

COPY --from=host-builder /out ./downloads

COPY --from=builder /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/protocol/package.json ./packages/protocol/package.json
COPY --from=builder /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=builder /app/packages/protocol/node_modules ./packages/protocol/node_modules
COPY --from=builder /app/apps/cloud/package.json ./apps/cloud/package.json
COPY --from=builder /app/apps/cloud/dist ./apps/cloud/dist
COPY --from=builder /app/apps/cloud/node_modules ./apps/cloud/node_modules
COPY --from=builder /app/apps/web/dist ./apps/web/dist

EXPOSE 8787
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/api/health >/dev/null 2>&1 || exit 1

CMD ["node", "apps/cloud/dist/server.js"]
