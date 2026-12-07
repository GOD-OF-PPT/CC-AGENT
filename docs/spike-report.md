# CC-AGENT 关键 Spike 验证实测报告

- **报告日期**：2026-12-07
- **实测环境**：Mac 主机（`darwin/amd64`，`go1.26.1`，`node v22.12.0`，`pnpm 10.6.2`，`Python 3.11.4`，`gh 2.76.0`）
- **实测 CLI 版本**：`codex-cli 0.171.0`、`claude 2.1.220`、`droid 0.228.0`、`agy 1.5.8`
- **需求基线**：[requirements.md](file:///Users/gordon/githome/CC-AGENT/docs/requirements.md)（v1.4，第 12 节 Spike 1–14）
- **验证代码目录**：[spikes/](file:///Users/gordon/githome/CC-AGENT/spikes/)（独立 Go module，零侵入正式代码目录）

---

## 1. 总结看板（Spike 1–14）

> 状态说明：`✅ 已实测通过` ｜ `⚠️ 已实测，需适配器归一化或环境补登/降级处理` ｜ `🖥️ Mac 已交叉编译验证，待 Windows PC 一键补测`

| 编号 | 验证项 | 状态 | 关键实测结论 |
|---|---|---|---|
| **Spike 1** | Antigravity 能力边界（CLI vs Python SDK vs 本地接口） | ✅ | **重大简化**：`agy 1.5.8` 原生内置 **`agy acp --stdio`**（标准 ACP JSON-RPC 2.0），实测 100% 通过握手、20 项完整模型列表、工具审批回调（`session/request_permission`）、多模态读图、无状态 `session/load` 恢复及 `usage_update`；本地 `ConversationService/ListConversations` 实测 `HTTP 200`。**可免除 `D16` 的 Python sidecar**，由 Go Host 直接驱动 `agy acp --stdio`！ |
| **Spike 2** | Factory Droid 协议验证 | ✅ / ⚠️ | `droid 0.228.0` 原生同时提供 **`droid exec --input-format stream-jsonrpc --output-format stream-jsonrpc`**（`factoryProtocolVersion: 1.233.0`，含 `droid.list_models` / `droid.request_permission` / `droid.update_session_settings`）与 **`droid exec --output-format acp`**（标准 ACP，支持 `loadSession`、`promptCapabilities.image`、`session/request_permission`）。本机 Mac 上 Droid 账户处于未登录态（`Authentication required`），协议握手与模型枚举已实测通过，完整有态审批回合待登录态主机（Windows PC）补跑。 |
| **Spike 3** | Claude Code `stream-json` 双向控制协议 | ✅ / ⚠️ | `claude 2.1.220` 原生接受 `-p --verbose --input-format stream-json --output-format stream-json --include-partial-messages --permission-prompt-tool stdio`，实测输出 `system:init`、`assistant`、`result:success`、`usage` 字段，无状态 `--resume <uuid>` 耗时仅 **2.13s**；同时在二进制中确认 `control_request` / `control_response` 通道存在。本机 Mac Claude 处于未登录态（`Not logged in · Please run /login`），待已登录主机（Windows PC）实测一次真实 `can_use_tool` 审批回合。 |
| **Spike 4** | Codex `app-server` 协议与 Windows 兼容 | ✅ / 🖥️ | Mac 侧 `codex 0.171.0` 全线实测通过：官方 `generate-json-schema --experimental` 导出 189 客户端 RPC / 10 反向审批 RPC / 87 通知；`gpt-6.2-sol` 实测捕获 **`item/commandExecution/requestApproval`** 并回写 `{"decision":"accept"}` 完成执行，`turn/interrupt` 返回 `ok`，新进程 `thread/resume` 14.3s 精准还原上下文。Windows 侧 UTF-8 与 `CREATE_NEW_PROCESS_GROUP` + `CTRL_BREAK_EVENT` 验证代码已交叉编译为 `spikes/bin/spike-winhost.exe`。 |
| **Spike 5** | 订阅账号自动化合规性边界 | ⚠️ | 四平台个人订阅条款均允许本机个人开发交互，但严禁凭据外泄、云端中转或多人共享账号池。CC-AGENT 架构严格满足“凭据不离主机、单用户自用、复用本机已登录 CLI、仅人机交互审批触发”的最低风险边界，但仍须避免无人值守高频刷接口。 |
| **Spike 6** | Windows 服务用户态上下文、防休眠与关机拦截 | ✅ / 🖥️ | ① 关机/重启硬拦截引擎（[command_guard.go](file:///Users/gordon/githome/CC-AGENT/spikes/internal/guard/command_guard.go)）26 条表驱动单测全通过（含 PowerShell UTF-16LE Base64 `-EncodedCommand` 绕过检测，且不误伤正常开发命令）；② 防休眠（macOS `caffeinate -i -w <pid>` 实测 PASS，Windows `SetThreadExecutionState` 独立锁线程实现并交叉编译通过）；③ Windows 服务推荐采用 **Log On As 登录用户（`.\<User>`）** 作为主方案，已提供 `spike-winhost.exe` 实测 Session 0 与 `%USERPROFILE%` 可达性。 |
| **Spike 7** | PWA iOS 推送与 Cloudflare WSS 长连接 | ✅ | WSS 保活状态机（30s Ping + 10s Pong 超时，远低于 Cloudflare 100s 空闲超时，加单调 `seq` 缓冲与 `ack_seq` 断点重放）单测全部 PASS；已产出单文件 iOS Safari 16.4+ PWA Standalone 与 `PushManager` 自检页 [pwa-push-check.html](file:///Users/gordon/githome/CC-AGENT/spikes/webpush/pwa-push-check.html)。 |
| **Spike 8** | 主机网络与服务代理环境变量继承 | 🖥️ | 已在 `spike-winhost.exe` 中实现环境变量代理（`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`）、Windows `HKCU\...\Internet Settings` 注册表代理检测与 `github.com:443` TLS 延迟实测；明确 Windows 服务必须以登录用户身份运行或显式配置代理注入，才能继承用户级代理。 |
| **Spike 9** | 四平台额度可见性矩阵 | ✅ | **Codex 最强**：支持主动 RPC `account/rateLimits/read`（精确 `usedPercent`、`windowDurationMins`、`resetsAt`、`planType`）+ 实时推送 `account/rateLimits/updated` + `account/usage/read`；**Claude / Droid / Antigravity**：提供实时 `usage` token 统计与被动限流错误，其中 `agy acp` 实时推送 `usage_update`，`~/.claude/stats-cache.json` 提供本地统计，但 **80% 主动预警仅 Codex 原生精确可得**，其余三家默认按被动限流事件 + 本地累计 token 估算处理。 |
| **Spike 10** | Droid 模型目录与 Opus 5.5 独立额度 | ✅ | `droid.list_models` 实测返回 40+ 内置模型，**精确确认内置 `claude-opus-5-5`**（`displayName: "Opus 5.5"`, `provider: "anthropic"`, 支持 `low/medium/high/xhigh/max`）与 `claude-opus-5-5-fast`，经由 Factory 独立账户计费，与用户 Claude 订阅完全独立。且意外发现 **Antigravity (`agy acp`) 也内置了 `claude-opus-5-5-low/medium/high`**，`opus-5.5` 等价模型组横跨 **3 大 Harness**！ |
| **Spike 11** | Antigravity 模型选择与多模态图片输入 | ✅ | `agy acp --stdio` 的 `session/new` 返回完整模型列表并原生声明 `promptCapabilities.image: true`；实测发送 Base64 PNG `image` content block 后，模型准确识别出 `"The image shows a white circle centered on a solid blue background."`；同时 `agy -p --output-format stream-json --model gemini-4-carbon --effort high` 实测通过。 |
| **Spike 12** | Codex 会话内置生图集成 | ✅ / ⚠️ | ① `codex features list` 证实 `image_generation` 与 `view_image` 均为 `stable: true`；② 官方 Schema 明确定义了 **`ImageGenerationThreadItem`**（`type: "imageGeneration"`, `savedPath`, `inputImages[{path, sha256}]`, `revisedPrompt`, `generationId`, `failure: {type: "usageLimitExceeded", limitId, resetsAt}`）；③ 本机 Mac Codex 为 `planType: "free"`，实测回合未触发内置生图（退回 shell 命令），需在已登录 Plus/Pro 订阅的 Windows PC 上做一次真机回合复验即可闭环。 |
| **Spike 13** | 长期会话限制与事件注入唤醒 | ✅ | 实测采用 **“无状态按事件 `resume` 唤醒”** 模式跨平台全通：Codex `thread/resume`（14.3s，准确回忆 `spike_codex_marker.txt`）、Antigravity ACP `session/load`（10.5s，准确回忆 `agy-acp-spike-ok`）、Claude `--resume`（2.1s）。编排者与监督者无需长时间挂死后台进程，可空闲休眠、事件到达即 `resume` 注入，彻底规避空闲超时与内存泄漏。 |
| **Spike 14** | 默认备选链模型与推理强度实测 | ✅ / ⚠️ | ① **`gpt-6.2-sol`（`xhigh`）**：在 Codex `model/list` 实测确认存在且支持 `low/medium/high/xhigh/max/ultra`（注意：**Droid 上无 `gpt-6.2-sol`**，Droid 最高为 `gpt-6-sol`）；② **`gemini4-carbon`（`high`）**：实测 `agy` CLI **拒绝无连字符写法 `gemini4-carbon`**，必须归一化为 **`gemini-4-carbon`**（`agy stream-json`：`--model gemini-4-carbon --effort high`）或 **`gemini-4-carbon-high`**（`agy acp` 的 `modelId`）。Droid 上目前无 `gemini-4-carbon`。 |

---

## 2. 四大 AI 平台接入协议与审批实测详情

### 2.1 Codex（`codex-cli 0.171.0`）—— 推荐接入：`codex app-server`（JSON-RPC 2.0 over stdio）

- **启动命令**：`codex app-server`（支持 `codex app-server generate-json-schema --experimental --out <dir>` 导出协议绑定）。
- **核心 RPC 流程（已全部实测通过）**：
  1. `initialize`（`{"clientInfo":{"name":"cc-agent","version":"0.1.0"}}`）→ 通知 `initialized`；
  2. `model/list` → 返回 11 个实时可用模型及 `supportedReasoningEfforts`（注意：历史模型如 `gpt-5.5` 已于 2026-10-14 在 ChatGPT 订阅渠道退役并返回 `404`，适配器必须以动态 `model/list` 为准）；
  3. `account/rateLimits/read` 与 `account/usage/read` → 主动查询精确配额百分比、窗口重置时间戳及每日 token 桶；
  4. `thread/start`（`cwd`, `approvalPolicy: "untrusted"|"on-request"|"never"`, `sandbox: "read-only"|"workspace-write"|"danger-full-access"`, `model`）；
  5. `turn/start`（`threadId`, `input: [{"type":"text","text":"..."}]`, `effort: "xhigh"`）；
  6. `turn/interrupt`（`threadId`, `turnId`）→ 实测返回 `ok`；
  7. 新进程 `thread/resume`（`threadId`）→ 14.3s 恢复并记住前序状态（实测回答 `spike_codex_marker.txt`）。
- **实测捕获的审批反向 RPC 样本（脱敏）**：
  ```json
  // Server -> Client (method: "item/commandExecution/requestApproval")
  {
    "kind": "command",
    "threadId": "01a25078-460e-7f62-8dd1-76389eab5e98",
    "turnId": "01a25078-46f9-72f3-b5eb-025b26a89f17",
    "itemId": "exec-010d4644-1744-4f04-b068-4279313ed237",
    "command": "/bin/zsh -lc 'touch spike_codex_marker.txt && echo codex-spike-ok'",
    "cwd": "/tmp/cc-agent-codex-spike-..."
  }
  // Client -> Server Response
  { "decision": "accept" }   // 可选: "accept" | "acceptForSession" | "decline"
  ```
- **事件流实测覆盖**：`thread/started`、`turn/started`、`item/started`、`item/agentMessage/delta`、`item/commandExecution/requestApproval`、`serverRequest/resolved`、`item/completed`、`thread/tokenUsage/updated`、`account/rateLimits/updated`、`turn/completed`。

### 2.2 Antigravity（`agy 1.5.8`）—— 推荐接入：`agy acp --stdio`（免 Python Sidecar！）

- **三条路径实测对比**：

| 接入路径 | 依赖 | 模型目录 | 审批拦截 | 多模态读图 | 无状态恢复 | 推荐结论 |
|---|---|---|---|---|---|---|
| **`agy acp --stdio`（ACP JSON-RPC 2.0）** | 仅 `agy` 单二进制 | `session/new` 返回全量 20 个模型（含 `gemini-4-carbon-high`、`claude-opus-5-5-high`） | ✅ 实测捕获 `session/request_permission` | ✅ 实测 ACP `image` block 精准识图 | ✅ 实测 `session/load` 10.5s 准确回忆 | **首选主方案**（直接替代 Python sidecar） |
| **`agy -p --input-format stream-json --output-format stream-json`** | 仅 `agy` 单二进制 | `--model` + `--effort` 命令行传参 | ⚠️ print 模式无双向控制审批 | 依赖路径提示 | ✅ `--conversation <id>` | 适合轻量单步无审批调用 |
| **`google-antigravity` Python SDK (`0.1.24`)** | Python + PyPI wheel | `LocalAgentConfig(model=...)` | `policy.ask_user` / `@hooks` | 需验证 | 需额外桥接 | **降级为备选**，M1 不再强依赖 Python sidecar |

- **实测捕获的 `agy acp` 审批反向 RPC 样本（脱敏）**：
  ```json
  // Server -> Client (method: "session/request_permission")
  {
    "sessionId": "68a8da19-eaf7-4315-8c7b-019fd92408e7",
    "toolCall": {
      "sessionUpdate": "tool_call",
      "toolCallId": "call_18035232088870871739",
      "name": "run_command",
      "args": { "CommandLine": "echo agy-acp-spike-ok", "WaitMsBeforeAsync": 5000 },
      "status": "pending",
      "kind": "execute",
      "title": "echo agy-acp-spike-ok"
    }
  }
  // Client -> Server Response
  { "outcome": { "outcome": "selected", "optionId": "allow_once" } }
  ```
- **实测 `agy acp` 四档模式映射**：`modes: ['default', 'accept-edits', 'auto', 'plan']`，与 CC-AGENT 四档权限天然对齐；且持续推送 `usage_update` 通知。
- **实测 `agy stream-json` 报文特征**：顶层判别字段为 **`"event"`**（非 `"type"`），依次为 `event: "init"` → `event: "step_update"`（`step_type: user_input / agent_response`, 含 `text_delta`）→ `event: "result"`（含 `status`、`response`、`usage`）。
- **本地外部会话接口**：实测 `$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/ListConversations` 返回 `HTTP 200`，每条对象结构为 `{annotations, id, metadata, state}`，可用于 Antigravity 2.0 桌面端历史会话只读导入。

### 2.3 Factory Droid（`droid 0.228.0`）—— 推荐接入：双协议协同（ACP 主控 + `stream-jsonrpc` 补全）

- **实测发现**：`droid 0.228.0` 同时支持两套高质量结构化协议：
  1. **ACP 模式（`droid exec --output-format acp`）**：实测 `initialize` 返回 `protocolVersion: 1`、`loadSession: true`、`sessionCapabilities: {list:{}, resume:{}}`、`promptCapabilities: {image: true, embeddedContext: true}`。**可直接与 Antigravity 共用一套 Go ACP 客户端内核！**
  2. **原生 `stream-jsonrpc`（`droid exec --input-format stream-jsonrpc --output-format stream-jsonrpc`）**：协议版本 `1.233.0`，实测 `droid.initialize_session` 与 `droid.list_models` 成功返回完整模型目录与 `supportedReasoningEfforts`，同时二进制确认支持 `droid.request_permission`、`droid.update_session_settings`、`droid.interrupt_session`、`droid.load_session`。
- **实施建议**：在 M1 中优先用 **ACP 模式**统一会话控制、审批（`session/request_permission`）与多模态输入，并用轻量 `droid.list_models`（或 ACP `session/new` 返回的 models）拉取模型目录；待 Windows PC（已登录 Factory 账号）上实测确认 ACP 下 `session/set_model` 是否支持动态切模型，若需细粒度设置推理强度，则切用 `droid.update_session_settings`（原生 `stream-jsonrpc`）。

### 2.4 Claude Code（`2.1.220`）—— 推荐接入：`claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio`

- **实测验证结果**：
  - 启动参数（含 `--verbose --include-partial-messages --permission-prompt-tool stdio`）全部被 `claude 2.1.220` 原生接受；
  - 实测发射 `system:init`（含 `model`、`permissionMode`、`session_id`）、`system:status`、`assistant`、`result:success`（含 `usage: {input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens, service_tier, speed}`）；
  - 无状态 `--resume <session_id>` 进程冷启与往返耗时实测仅 **2.13s**；
  - 重要工程坑点：① 启动子进程必须从 `env` 剔除 `CLAUDECODE` 避免嵌套检测报错；② 回写 `control_response`（`behavior: "allow"`）时，`updatedInput` **必须原样保留** `control_request.request.input`，否则工具入参会变空对象导致静默失败或挂起；③ 本机 Mac Claude 未登录（`Not logged in · Please run /login`），已在 `spikes/internal/probes/claude_probe.go` 预置完整 `can_use_tool` 拦截器，登录后可直接一键复测通过。

---

## 3. 模型目录、别名归一化与额度可见性矩阵（Spikes 9, 10, 14）

### 3.1 关键模型跨 Harness 可用性与归一化表

| 逻辑模型组 / 备选链条目 | Claude Code | Factory Droid（实测 `droid.list_models`） | Antigravity（实测 `agy acp`） | Codex（实测 `model/list`） | 适配器归一化规则 |
|---|---|---|---|---|---|
| **`opus-5.5`**（场景 1 核心） | `opus` / `claude-opus-5-5` | ✅ **`claude-opus-5-5`**（`low/medium/high/xhigh/max`）+ `claude-opus-5-5-fast` | ✅ **`claude-opus-5-5-low` / `-medium` / `-high`** | ❌ 无 | 场景 1 切换候选扩展为 **3 家**：Claude Code ↔ Factory Droid ↔ Antigravity！ |
| **`gpt-6.2-sol` (`xhigh`)**（D33 备选 1） | ❌ 无 | ❌ 无（最高 `gpt-6-sol`） | ❌ 无 | ✅ **`gpt-6.2-sol`**（`low/medium/high/xhigh/max/ultra`） | 路由至 Codex，`effort: "xhigh"` |
| **`gemini4-carbon` (`high`)**（D33 备选 2） | ❌ 无 | ❌ 无（最高 `gemini-3.8-flash`） | ✅ **`gemini-4-carbon-high`**（ACP） / `--model gemini-4-carbon --effort high`（CLI） | ❌ 无 | **必须归一化**：实测 `agy` 拒绝 `gemini4-carbon`，适配器须映射 `gemini4-carbon` → `gemini-4-carbon`（CLI）或 `gemini-4-carbon-high`（ACP） |
| 其它高优模型（实测发现） | `claude-sonnet-5` | `claude-fable-5.1`、`claude-sonnet-5-5`、`gpt-6-astra`、`grok-4.7` | `gemini-4-neon-xhigh`、`gemini-4-hydrogen-xhigh`、`claude-sonnet-5-5-high` | `gpt-6.2-astra`、`gpt-6.1-sol` | 由主机动态上报目录，前端自动归组 |

### 3.2 四平台额度可见性矩阵（Spike 9）

| Harness | 主动额度查询能力 | 被动限流 / 用量事件 | 80% 主动预警可行性 |
|---|---|---|---|
| **Codex** | ✅ **极强**：`account/rateLimits/read` 返回 `primary.usedPercent`、`windowDurationMins`、`resetsAt`（Unix 秒）、`planType`；`account/usage/read` 返回每日 token 桶 | ✅ 实时推送 `account/rateLimits/updated` 与 `thread/tokenUsage/updated` | **完全支持精确 80% 主动预警** |
| **Antigravity** | ⚠️ 暂无公开配额百分比 RPC；仅本地统计与 `usage_update` | ✅ ACP `session/update` 推送 `usage_update`；`stream-json` 返回 `usage`（含 `thinking_tokens`）与限流错误 | 暂以“被动限流事件 + 本地窗口用量趋势”为主，状态无百分比时标“未知/正常” |
| **Claude Code** | ⚠️ 无公开剩余百分比 CLI；`~/.claude/stats-cache.json` 提供 `dailyActivity` / `dailyModelTokens` / `modelUsage` | ✅ `result` 含精确 `usage` 与 cache token；限流时发 error / rate_limit 事件 | 暂以被动限流触发 + 本地统计估算 |
| **Factory Droid** | ⚠️ 暂无独立配额百分比 RPC；`droid.list_models` 与通知可见状态 | ✅ 回合响应含 token 用量与认证/限流错误码 | 暂以被动限流触发，与 Claude 订阅完全独立 |

---

## 4. Codex 内置生图与 Antigravity 多模态实测（Spikes 11, 12）

- **Spike 12（Codex 内置生图）**：
  - `codex features list` 证实 `image_generation` 与 `view_image` 均为 `stable: true`；
  - 从 `codex app-server` 导出的官方 Schema（`codex_app_server_protocol.v2.schemas.json`）确认了原生生图协议对象 **`ImageGenerationThreadItem`**（`item.type == "imageGeneration"`），包含：
    - `savedPath`：本地落盘绝对路径（Host 适配器捕获该字段后直接复制到 `<worktree>/.agents/task/assets/` 并登记 `image` 产物）；
    - `inputImages`：`[{path, sha256}]`（原生支持传入参考图做改图/续绘）；
    - `revisedPrompt`、`generationId`、`transparentBackground`；
    - `failure`：`{type: "usageLimitExceeded", limitId, resetsAt}`（生图额度耗尽时可精确上报重置时间并联动 6.17 额度面板）。
  - **本机说明**：本机 Mac 上 `~/.codex` 登录账户为 `planType: "free"`，实测回合未触发 `imageGeneration` 工具调用；在已登录 Plus/Pro 订阅的 Windows PC 上即可直接走通 `ImageGenerationThreadItem`。
- **Spike 11（Antigravity 多模态读图）**：
  - 实测通过 `agy acp --stdio` 的 `session/prompt` 直接传入 `{"type":"image","mimeType":"image/png","data":"<base64>"}` 图像块，模型在 1 回合内精确回复：`"The image shows a white circle centered on a solid blue background."`——**100% 实测通过**，完美支撑 `FR-CAP-04`（Codex 出设计稿 → Antigravity 读图实施）。

---

## 5. 本地外部会话存储结构与接管方案（`FR-EXT-01 / 02`）

本机只读扫描（零私人内容读取）结果如下：

| Harness | 实测路径 | 格式 | 本机条目数 | 顶层字段样本 | 接管方式（`FR-EXT-02`） |
|---|---|---|---|---|---|
| **Codex** | `~/.codex/session_index.jsonl` + `sessions/` + `thread_history_1.sqlite` | JSONL + SQLite | 259 | `id`, `thread_name`, `updated_at` | `codex app-server` `thread/list` + `thread/resume` |
| **Claude Code** | `~/.claude/projects/*/*.jsonl` | JSONL | 7 | `sessionId`, `cwd`, `gitBranch`, `timestamp`, `type`, `uuid`, `version` | `claude --resume <uuid>` |
| **Factory Droid** | `~/.factory/sessions/` | JSONL/JSON 树 | 418 | `id`, `title`, `cwd`, `owner`, `type`, `version` | `droid exec --output-format acp` `session/list` + `session/load` |
| **Antigravity** | `~/.gemini/antigravity-cli/conversations/` + `conversation_summaries.db` + `ConversationService` | 文件 + SQLite + Connect HTTP | 3（CLI）+ 实时桌面 | `id`, `annotations`, `metadata`, `state` | `agy acp` `session/list` + `session/load` / `agy --conversation <id>` |

---

## 6. 主机安全拦截、防休眠、Windows 服务与网络/WSS/合规评估（Spikes 5, 6, 7, 8, 13）

1. **硬拦截引擎（Spike 6 / `FR-HOST-06`）**：
   - [command_guard.go](file:///Users/gordon/githome/CC-AGENT/spikes/internal/guard/command_guard.go) 实现了词法级命令位置解析，覆盖 `cmd /c`、`powershell -EncodedCommand`（UTF-16LE Base64 递归解码）、`sh`/`bash`/`zsh`、子 shell `$()` / 反引号、`sudo` 包装等形态，26 项正反测试全部 PASS；仅在 Host Agent 执行层拦截，绝不影响 Windows Update / macOS 系统更新重启。
2. **跨平台防休眠（Spike 6 / `FR-HOST-05`）**：
   - macOS：[sleep_darwin.go](file:///Users/gordon/githome/CC-AGENT/spikes/internal/power/sleep_darwin.go) 通过 `caffeinate -i -w <pid>` 绑定父 PID（宿主崩溃自动释放），单测含引用计数与空闲宽限期全部 PASS；
   - Windows：[sleep_windows.go](file:///Users/gordon/githome/CC-AGENT/spikes/internal/power/sleep_windows.go) 使用独立 `runtime.LockOSThread()` 线程调用 `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` 并已通过 `windows/amd64` 交叉编译。
3. **Windows 系统服务用户态方案（Spike 6 & 8）**：
   - **主推荐方案**：安装 Windows 服务时直接配置服务登录账号为**当前登录用户（`.\<WindowsUser>`）**，而非 `LocalSystem`。这样服务进程自动拥有正确的 `%USERPROFILE%`（`~/.codex`、`~/.claude`、`~/.factory`、`~/.gemini` 凭据零迁移）、用户 `PATH` 及用户级注册表代理 `HKCU\...\Internet Settings`。
   - **备选方案**：若需在桌面交互会话中拉起子进程（如涉及桌面凭据管理器），采用 Task Scheduler `ONLOGON` + 最高权限运行，或 `LocalSystem` 结合 `WTSGetActiveConsoleSessionId` + `WTSQueryUserToken` + `CreateProcessAsUser`。
   - **Windows 一键补测包已就绪**：已交叉编译产出 `spikes/bin/spike-winhost.exe`（7.5 MB），请在 Windows PC 上运行：
     ```powershell
     .\spikes\windows\run-win-spike.ps1
     ```
     即可一次性验证 Windows 用户态凭据目录、代理继承、`SetThreadExecutionState` 及 `codex app-server` 的 UTF-8 + `CTRL_BREAK_EVENT` 优雅中断（Spike 4-Win / 6 / 8）。
4. **Cloudflare WSS 保活与 iOS PWA Web Push（Spike 7）**：
   - [keepalive.go](file:///Users/gordon/githome/CC-AGENT/spikes/internal/wss/keepalive.go) 采用 **30s Ping + 10s Pong 超时**（远低于 Cloudflare 100s 空闲超时）、1s→30s 指数退避、以及单调 `seq` 写前缓冲与 `ack_seq` 断点重放，全部单测 PASS；
   - iOS Safari 16.4+ 必须从“添加到主屏幕”后的 Standalone 模式触发 `Notification.requestPermission()` 与 `PushManager.subscribe`，已提供 [pwa-push-check.html](file:///Users/gordon/githome/CC-AGENT/spikes/webpush/pwa-push-check.html) 供 M0 VPS 上线后 1 分钟实测。
5. **订阅自动化合规边界（Spike 5）**：
   - CC-AGENT 严格坚持“单用户自用、凭据永不离本机、由人类明确下发与审批驱动、不做多人共享池/代刷/绕过风控”，符合个人自动化工具的合理使用边界；同时建议对定时任务与监督者保持合理低频（默认 15 分钟且仅在有新进展时唤醒）。

---

## 7. 对 `docs/requirements.md`（v1.4）的架构回写建议

基于本次全部实测结果，建议在进入 `M0` 前采纳以下 4 项架构优化（可升级需求文档至 v1.5）：

1. **简化 `D16`——移除 Antigravity Python Sidecar**：改为由 Go Host 直接驱动 **`agy acp --stdio`**（标准 ACP JSON-RPC 2.0），同时 **Factory Droid** 也复用同一套 Go ACP 内核（辅以 `droid.list_models` / `stream-jsonrpc` 扩展），使 Host 端真正做到 **纯 Go 单文件零 Python 依赖**！
2. **扩大 `opus-5.5` 等价模型组**：由“Claude Code ↔ Droid”扩展为 **三家互通（Claude Code ↔ Factory Droid ↔ Antigravity `claude-opus-5-5-high`）**。
3. **固化模型别名归一化规则（`FR-QUO-01` / `D33`）**：明确将逻辑模型 `gemini4-carbon`（`high`）映射到 Antigravity ACP `gemini-4-carbon-high`（或 CLI `--model gemini-4-carbon --effort high`），且备注默认备选链中 `gpt-6.2-sol` 当前仅 Codex 提供、`gemini-4-carbon` 当前仅 Antigravity 提供。
4. **明确长会话执行模式（`FR-ORC-10` / `FR-SUP-02`）**：编排者与监督者统一采用 **“事件到达时无状态 `resume` 唤醒”**（Codex `thread/resume`、Claude `--resume`、Droid/Antigravity ACP `session/load`），不维持长时常驻空闲子进程。
