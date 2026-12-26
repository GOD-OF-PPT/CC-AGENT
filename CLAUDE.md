<!-- Auto-synced from AGENTS.md by CC-AGENT (Single Source of Truth, FR-CTX-03). Edit AGENTS.md instead. -->

<coding_guidelines>
# CC-AGENT Engineering Map & Hard Invariants

`AGENTS.md` is the Single Source of Truth (`<= 80` lines / `<= 3.2 KB`). Sync `CLAUDE.md` (copy) and `GEMINI.md` (pointer) via `SyncAgentsMd`.

## 1. Architecture & Security
- **Topology**: Cloud (`apps/cloud`, Hono/Drizzle/Postgres+PGlite) + Web/Mobile PWA (`apps/web`, React 19/Vite) + Go Host (`host`, `cc-host` WSS, zero Python) + schema (`packages/protocol`, `pnpm protocol:gen`).
- **Boundary (`FR-SEC-06`)**: Repos & credentials live strictly on Host; never use `node:fs` in `apps/cloud/src/` domain modules for `project.repoPath`—use `HostHub` WSS frames.
- **Safety**: Never shutdown/reboot (`guard.CheckCommand`), never read/leak secrets (`policy.go` `sensitive_read`), never force-push or discard concurrent dirty edits.

## 2. Cloud, DB & WSS
- **JSONB**: Use `pgSafeJson`; `patchPgQueryable` (`apps/cloud/src/db/index.ts`) must sanitize `cfg.values` and `args[1]` independently (never `else if`).
- **HostHub & DDL**: Isolate async handlers; persist `hosts.lastAckSeq` monotonically in `enqueueHostDbWrite`; guard `decodeURIComponent`; idempotent `ensureSchema()` DDL; `BIGINT` (`mode: 'number'`) for `token_usage_ledger`.
- **Signals & Tests**: Filter learning noise only via `isSystemWakeupOrProbeNoise` (`apps/cloud/src/learning/pipeline.ts`); gate prod bootstrappers off PGlite tests.

## 3. Cross-Harness & Quotas
- Clamp effort via `clampEffortForModel`; never silently substitute requested `harness`/`channelId`/`model`.
- Preserve verbatim `/handoff` & 16k Portable Handoff; keep `.agents/task/` git-excluded; rely on stateless `resume` (`D39`) and Cloud `automations`.
- **Rules**: `.agents/rules/adapters-and-acp-lifecycle.md`, `cross-subscription-and-quota-isolation.md`, `watchdog-lifecycle-and-quota-aware-resume.md`.

## 4. Web & Mobile PWA
- Preserve Desktop + Mobile (`320px`/`375px`) zero-overflow; keep `.v5-mobile-icon-dock` at 5 direct children.
- Guard IME (`isComposing || keyCode === 229`), `data-tip` XOR `title`, no `scrollbar-gutter: stable` on `overflow: hidden` modals, 6-theme WCAG AA contrast, `<512MB` Web builds.
- **Rules**: `.agents/rules/composer-queue-and-streaming-stability.md`, `mobile-safari-and-theme-craft.md`, `fine-grained-ux-and-hierarchy.md`, `interaction-boundaries-and-micro-cues.md`.

## 5. Verify & Deploy
- **Inner Loop**: `pnpm lint:invariants` + targeted `vitest`/`go test` + Two-Axis review; full suite/E2E at milestone/pre-deploy.
- **Pre-Deploy**: `pnpm protocol:check && pnpm lint:invariants && pnpm eval:harness:check && pnpm typecheck && pnpm test && (cd host && go test ./...)`.
- **Deploy**: `./scripts/deploy-prebuilt.sh`. Bumping `HostVersion` (`host/cmd/cc-host/main.go`) MUST sync `LATEST_HOST_VERSION` (`SettingsPage.tsx` & test).

## 6. Governance, Skills & Eval
- **L5 & 6-Role**: `docs/architecture/evolution-governance.md` (unattended L5 is propose-only; Gate 2 enforces `protect-tests` & `declarativeCheckJson`).
- **Eval & Skills**: `scripts/harness-eval/README.md` (`pnpm eval:harness:check`); `.agents/skills/{learn,cc-agent-self-optimize,pwa-dual-viewport-audit,cross-harness-adapter-debug}/SKILL.md`.
</coding_guidelines>
