# Adapters, ACP Lifecycle & Process Hygiene

Distilled from historical CC-AGENT host adapter regressions (`4fece84`, `c3a5f06`, `f6912a1`, `7690850`, `31d8897`, `880f4c3`, `b20b6ad`, `6bf7e78`, `0ba7ad1`, `01280ad`, `fe5736a`, `376370d`, `9631619`, `fb7499b`).

## 1. Codex Custom-Channel Token Bloat Guard

- When launching Codex (`app-server` or `exec`) on a custom model channel (`customChannels` / non-official provider), always disable built-in cloud integrations (`features.apps=false`, `features.memories=false`, `web_search="disabled"`).
- Leaving these enabled on third-party/custom providers injects 370k+ hidden prompt tokens per turn (`4fece84`).

## 2. ACP Model Normalization, Activity Watchdog vs. Fixed Timers

- Normalize effort-tiered Antigravity models (`gemini-4-neon`, `gemini-4-carbon`, `gemini-helium`, `gemini-4-hydrogen`, `claude-opus-5-5`, `claude-sonnet-5-5`) with their supported effort suffixes (preserving `xhigh` for Neon/Helium/Hydrogen, capping Carbon/Claude at `high`, and leaving non-tiered `gemini-pro-orchestrator*` untouched). On ACP `session/new` and `session/load`, match `models.availableModels` when `configOptions` is absent and retry only same-model bare <-> effort-suffixed formatting on official `-32602 Unknown model ID` errors (never retry or silently fall back on custom channels).
- Never kill active ACP (`antigravity` / `droid`) prompts with a fixed 10-minute wall-clock timeout (`c3a5f06`); use a live stream-activity watchdog that resets on agent output, reasoning, and tool events.
- Refresh `lastActivity` immediately before autonomous post-idle wakeups (`wake_task`, `watchdog_task`, subtask wakeups) so an idle timer cannot kill a freshly resumed turn mid-flight (`f6912a1`).
- Transition `running` sessions out of `running` immediately on upstream HTTP 5xx or ACP JSON-RPC prompt errors instead of leaving orphaned running threads (`7690850`).

## 3. Windows Shims, Binary Resolution & Writer Locks

- **Codex `.cmd` Unwrap**: On Windows, unwrap npm `.cmd` shims directly to `node.exe` + JS entrypoint so argument quoting, signal handling, and stdio pipes never break (`31d8897`).
- **Newest Droid Binary**: Scan all PATH and Windows Registry installation locations and choose the highest semver `droid` binary rather than blindly running the first PATH match (`880f4c3`).
- **Codex Writer Lock Hygiene**: Auto-release idle `cc-host` Codex writer locks, and auto-fork when Codex Desktop holds an active writer lock so CLI resumption does not deadlock (`b20b6ad`, `6bf7e78`).
- **ConPTY Safety**: Explicitly bind ConPTY child standard handles and never inject raw `Ctrl+C` (`0x03`) over blocked command lines (`0ba7ad1`).

## 4. External Scanner & Effort Fidelity

- Filter non-actionable ghost transcripts during host scans: 0-step Antigravity probes (`01280ad`), empty Droid `"New Session"` stubs (`fe5736a`), and internal Codex/Claude subagent rollouts (`376370d`).
- Surface diverged Desktop sessions cleanly after a CLI fork so users can inspect both lineages (`9631619`).
- Refresh tail metadata caches on external session updates so `detectedEffort` (e.g., `xhigh` vs `low`) never regresses (`fb7499b`).

## 5. Policy `sensitive_read` Hardening & Adapter Signal Parity

- **Symlink & Shell-Delimiter Safety (`policy.go`)**: Always resolve relative `targetPath` against `worktreeRoot` before `EvalSymlinks` (and still resolve absolute symlinks when `worktreeRoot == ""`) so in-worktree relative symlinks to `.env` cannot bypass `sensitive_read`. Tokenize shell commands on both whitespace and shell/code delimiters (`|&;<>()[]{},'"\``) so glued pipelines (`cat .env|head`, `open(".env")`) and `env -0` / `/proc/*/environ` are caught without breaking safe `env FOO=bar` or `.env.example`.
- **Approval Category & Claude Rate-Limit Parity**: Propagate non-empty high-risk `pol.Category` (`sensitive_read`, `git_push`, `destructive_delete`, `out_of_worktree`, `network_install`, `system_config`, `user_question`) verbatim into `ApprovalRequest.Category` across `acp`, `claude`, and `codex` instead of hardcoding `"tool_permission"`. Keep Claude's `isClaudeRateLimitText` aligned with ACP HTTP `429` tokens and emit `status: failed` with `"reason": "rate_limit"` (without a duplicate `error` event) when a rate limit arrives via a `result` (`is_error: true`) envelope.
