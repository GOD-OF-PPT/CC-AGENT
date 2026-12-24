---
name: cross-harness-adapter-debug
description: Diagnose CC-AGENT Go host adapters (Codex, Claude, Antigravity, Droid, DSH), ACP watchdogs, locks, and quota pools. Use when sessions hang, bloat, or fail.
argument-hint: "哪个执行器（codex/claude/antigravity/droid/dsh）或会话出现了异常？"
---

# Cross-Harness Adapter & Quota Diagnostic Runbook

Follow this runbook when diagnosing hung sessions, token bloat, lock deadlocks, scanner noise, or quota drift across `host/internal` and `apps/cloud`.

## 1. Identify Transport & Version Parity

1. Map the affected harness to its transport path:
   - `codex`: `app-server` / `exec`
   - `claude`: `stream-json`
   - `antigravity` / `droid`: ACP JSON-RPC
   - `dsh`: PTY / stream
2. Check host version parity: `HostVersion` in `host/cmd/cc-host/main.go` must match `LATEST_HOST_VERSION` in `apps/web/src/features/settings/SettingsPage.tsx` (and `SettingsPage.test.tsx`).

## 2. Inspect Spawn, Shims & Writer Locks

1. **Windows shims & binaries**: Verify Codex `.cmd` npm shims unwrap directly to `node.exe` and `droid` picks the highest semver binary across PATH and Registry.
2. **Codex writer locks**: Check whether Codex Desktop holds an active writer lock; confirm idle `cc-host` locks auto-release and active Desktop locks trigger clean auto-fork.
3. **ConPTY handles**: Verify child stdio handles are explicitly bound and no raw `Ctrl+C` (`0x03`) is written to blocked lines.

## 3. Audit Token Bloat, Watchdogs & Error Settlement

1. **Codex custom channels**: Confirm `features.apps=false`, `features.memories=false`, and `web_search="disabled"` are passed on custom channels to prevent 370k+ token bloat.
2. **ACP watchdogs**: Confirm no fixed wall-clock kill timer aborts active ACP streams, `lastActivity` refreshes before post-idle autonomous wakeups, and upstream 5xx / RPC errors transition sessions out of `running` immediately.
3. **Effort & dispatch parity**: Confirm `clampEffortForModel` is applied on cross-harness switches and exact user-requested `harness` / `channelId` / `model` values are preserved without substitution.

## 4. Check Scanner Filtering & Quota Attribution

1. Verify scanner excludes 0-step Antigravity probes, empty Droid `"New Session"` stubs, and internal Codex/Claude subagent rollouts, while refreshing tail caches for `detectedEffort`.
2. Confirm custom-provider `Free` RPC responses cannot overwrite paid Codex quotas, per-host & dual pools (Gemini vs Claude/GPT-OSS, Factory `standard` vs `core`) stay isolated, and `external_resumed` replays are excluded from double-counting and live TPS.

## 5. Verify with Targeted Tests

```bash
pnpm protocol:check && pnpm typecheck
(cd host && go test ./...)
pnpm --filter @cc-agent/cloud exec vitest run \
  test/subtask-live-delivery.test.ts \
  test/mcp-cross-subscription-dispatch.test.ts \
  test/subscription-quota-dashboard.test.ts
```

Reference rules: `.agents/rules/adapters-and-acp-lifecycle.md`, `.agents/rules/cross-subscription-and-quota-isolation.md`.
