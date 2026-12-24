# Cross-Subscription Dispatch, Quota Isolation & Relay Propagation

Distilled from historical CC-AGENT multi-harness orchestration and quota dashboard optimizations (`t-95e1faf7`, `t-0d6dfb9a`, `02c63d8`, `e825130`, `8a76989`, `99df88d`, `f6181ee`, `cd3a092`, `b998eeb`, `c5eef27`).

## 1. Cross-Subscription MCP Discovery First

- Built-in single-CLI subagent tools only access a single vendor subscription and cannot see other subscriptions or custom channels registered on the host.
- Before delegating work across subscriptions, accounts, or custom model channels, always call `cc_agent` MCP `list_agents` first to inspect live `harnesses` (`claude`, `codex`, `antigravity`, `droid`, `dsh`), multi-account Factory pools, and `customChannels`, then dispatch via `dispatch` or `create_task` (`t-95e1faf7`, `02c63d8`).

## 2. Exact User-Requested Model Fidelity

- Whenever the user explicitly names a target model, variant, or custom channel (e.g., `deepseek-v4-flash-1017`), forward the exact `harness`, `channelId`, and `model` verbatim (`t-0d6dfb9a`).
- Never silently substitute another variant (such as dispatching `v4-pro` when the user requested `v4-flash`).

## 3. Quota & Usage Accounting Isolation

- **Paid Quota Protection**: Block contradictory `Free` tier RPC responses from custom/proxy providers from overwriting valid paid (`prolite` / `pro`) Codex subscription quota snapshots (`e825130`).
- **Host & Pool Isolation**: Keep quota snapshots isolated per host and per independent model pool — Antigravity Gemini vs. Claude/GPT-OSS pools, and Factory `standard` vs. `core` pools (`8a76989`, `99df88d`).
- **External Deduplication & TPS Hygiene**: Reconcile local desktop app usage (`localAppUsage` / `ccusage` floor-hour 5h windows) without double-counting `external_resumed` sessions, and strip historical `external_resumed` replay bursts from live TPS metrics.

## 4. Multi-Hop Relay & Subtask Propagation

- Preserve MCP server and skill bridge lineage across multi-hop executor switches (e.g., `codex -> antigravity -> droid`) so downstream harnesses retain `cc_agent` tool access (`f6181ee`).
- Propagate parent `full_auto` permission mode and same-harness model updates to dispatched or woken subtasks (`cd3a092`, `b998eeb`).
- Synthesize `__origin_takeover__` anchors for legacy external takeovers so thread ancestry remains continuous (`c5eef27`).
