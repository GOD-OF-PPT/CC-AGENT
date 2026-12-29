# CC-AGENT 本地权限（Local Permissions）深度调查、功能拆分与技术规格文档

- **关联需求**：`FR-PRM-01`–`FR-PRM-06`、`FR-SES-06`、`FR-UI-02`、`FR-UI-04`、`FR-HOST-06`
- **覆盖执行器（Harnesses）**：`codex`、`claude`、`droid`、`antigravity`、`dsh`
- **对标基准**：Codex Desktop / Claude Code / Antigravity / Factory Droid 输入框「本地权限（请求审查 / 自动 / 极速 + 来自设置）」体验

---

## 1. 背景痛点与全链路根因调查（Root-Cause Analysis）

在实际研发闭环（代码修改 → 单测构建 → `git commit` → `git push` → `./scripts/deploy-prebuilt.sh` 发布部署）中，所有主流 Coding Harness 原生输入框均提供显式的**本地权限（Local Permissions）**快捷切换与全局默认继承（如 `请求审查` / `自动` / `极速 [来自设置]`），而 CC-AGENT 此前每次遇到提交、推送、清理构建目录、远程发布等命令都会频繁挂起等待点击「允许本次」。

经对 `apps/web`、`apps/cloud` 与 `host/internal` 五大适配器及真实 CLI 二进制协议的逐层排查，定位到 **7 项核心根因**：

### 1.1 前端交互与信息架构根因
1. **RC-1：输入框缺乏一等公民「本地权限」选择器，且窄栏/移动端被折叠隐藏**
   - `Composer.tsx` 原先仅在 `secondaryControls` 中放置了一个无图标、无层级说明的普通内联下拉框，文案为 `Worktree 自动` / `写操作需审批` / `完全放开`，极易与紧邻的 Git 目录隔离模式（`隔离 Worktree` / `主目录直写`）混淆，用户无法直观识别这就是本地命令执行权限开关。
   - 当输入框宽度 `< 560px`（例如打开右侧 Diff 审查面板、分屏窗口或移动端 `320px`/`375px`）时，`{!(isNarrowBar || isMobileTouch) && secondaryControls}` 直接将权限控件从主输入栏隐藏，塞入二级 `+ 工具` 菜单中，导致高频切换路径断裂。
   - 缺少对标原生的菜单结构：无盾牌/锁态图标区分、无每档行为边界副标题、无 **`来自设置 ⓘ`** / **`项目默认 ⓘ`** 继承来源标识、无弹窗内一键「设为全局默认」闭环。
2. **RC-2：缺乏用户级与项目级「默认本地权限」持久化配置**
   - `apps/cloud/src/auth/routes.ts` 的 `DEFAULT_PREFERENCES` 与 `projects` 表均无 `defaultPermissionLevel` 字段。
   - `WorkbenchPage.tsx` 中 `draftPerm` 与 `resumePerm` 硬编码初始化为 `'auto_in_worktree'`。每次刷新页面、新建会话、并发多模型派发或接管本地 CLI 历史会话（哪怕原会话在桌面端是以 `极速 / full_auto` 启动的）都会被强制重置回 `'auto_in_worktree'`，遇到 `git push`、`rm -rf dist`、部署脚本即反复弹窗。
3. **RC-7（交互侧）：已触发审批卡片时缺乏「允许并切为极速」一键升档逃生舱**
   - 当会话以 `自动` 或 `请求审查` 启动并首次在 `git push` 处挂起弹出 `ApprovalCard` / `ApprovalSheet` 时，原卡片仅提供 `允许本次`（`allow_once`），导致后续紧接着的 `rsync`、`ssh`、发布验证步骤继续逐条弹窗，用户必须反复点击允许。

### 1.2 宿主机五大 Harness 适配器与策略引擎根因
4. **RC-3：Codex 适配器（`host/internal/adapters/codex/codex.go`）三大权限链路缺口**
   - **会话中热切换失效**：`codexSession.SetPermission` 仅修改了 Go 内存字段 `s.permLevel`，但 `buildTurnStartParams` 在调用 `turn/start` 时未下发 Codex App-Server v2 支持的 `approvalPolicy` 与 `sandboxPolicy` 覆盖字段，导致会话从 `自动` 切为 `极速` 后，底层 `codex app-server` 子进程仍被锁死在初始 `workspace-write` 内核沙箱（macOS Seatbelt / Linux Landlock）中。
   - **Git Worktree 下的 `git commit` 沙箱越界**：在独立 Git Worktree 中，`<worktreePath>/.git` 是指向主仓库 `<mainRepo>/.git/worktrees/<id>` 的指针文件，真实的 `.git/index.lock` 与 `.git/objects` 位于 `worktreePath` 之外。`workspace-write` 默认只放行 `cwd`，导致连普通的 `git add` / `git commit` 都会在沙箱内首次触发 `EPERM` 并被迫发起提权审批请求。
   - **Codex v2 `item/permissions/requestApproval` 响应结构缺失**：Codex v2 新增了 `item/permissions/requestApproval`（请求返回 `{ permissions: GrantedPermissionProfile, scope: "turn" | "session" }`）及 `item/fileChange/requestApproval.grantRoot`，原 `handleApprovalRPC` 将未知方法兜底返回 `{"decision": "accept"}`，不符合 `PermissionsRequestApprovalResponse` 结构。
5. **RC-4：Factory Droid ACP 适配器（`host/internal/adapters/acp/config_options.go`）模式枚举失配**
   - 经对本地 `droid` 二进制协议逆向核实，Droid ACP（`droid exec --output-format acp`）在 `configOptions` 中暴露 `id: "autonomy_level", category: "mode"`，其可选值为 `["normal", "spec", "auto-low", "auto-medium", "auto-high"]`（其中 `normal` 为 `Auto (Off)` 每步均询问，`auto-medium` 允许本地开发与 `git commit`，`auto-high` 允许含 `git push` 与部署在内的全部命令，`spec` 对应规划模式）。
   - 原 `MatchModeConfigOption` 仅匹配 `["auto", "accept-edits"]` / `["default"]` / `["plan"]`，在 Droid 上 **100% 匹配失败**，导致无论用户在 CC-AGENT 中选 `自动` 还是 `极速`，Droid 底层始终停留在 `normal`（`Auto (Off)`）档位！
6. **RC-5：ACP 标准 `modes`（`session/set_mode`）回退缺失与 DSH 热切换环境变量滞后**
   - 部分 ACP 服务端在 `session/new` / `session/load` 中仅返回 `modes: { currentModeId, availableModes }` 而未返回 `configOptions` 中的 `mode` 项；原 `acp/client.go` 未解析 `modes` 也未调用 `session/set_mode`。
   - `dsh.go` 在 `StartSession` 闭包初始化时静态捕获了 `permMode := dshPermissionMode(params.PermissionLevel)`，导致中途调用 `SetPermission` 后即便重载进程也仍携带旧的 `DSH_PERMISSION_MODE`。
7. **RC-6：Claude Code 容器/Root 环境 `bypassPermissions` 启动保护与外部会话权限识别缺失**
   - 在 Linux VPS / Docker `uid == 0`（root）环境下，Claude Code CLI 会拒绝 `--permission-mode bypassPermissions` 参数并直接退出；当 `geteuid() == 0` 时需自动降级为 `--permission-mode default` + `--permission-prompt-tool stdio`，由 `cc-host` 在 `handleControlRequest` 中基于 `s.permLevel == full_auto` 毫秒级自动放行。
   - `apps/cloud/src/external/transcript.ts` 此前仅提取了 `detectedModel` 与 `detectedEffort`，未提取外部历史会话的 `detectedPermissionLevel`（Codex `turn_context` 的 `sandbox_policy`/`approval_policy`、Claude 的 `permissionMode`、Droid `.settings.json` 的 `autonomyMode`/`autonomyLevel`）。

---

## 2. 范围界定与明确非目标（Scope & Non-Goals）

### 2.1 核心目标
1. **统一四档语义与原厂级 UI 对齐**：在不破坏现有 `@cc-agent/protocol` `PermissionLevel` 枚举兼容性的前提下，将 UI 升级为清晰直观的 **本地权限（Local Permissions）** 体系：`请求审查`（`approve_writes`）、`自动`（`auto_in_worktree`）、`极速`（`full_auto`）、`只读`（`read_only`），完整支持 **`来自设置 ⓘ`** / **`项目默认 ⓘ`** 标记与一键设为全局默认。
2. **三层默认继承链（Config → Runtime Truth）**：打通「会话显式档位 → 外部会话识别 / 项目默认权限 → 用户全局设置默认权限 → 系统安全基线 `auto_in_worktree`」，覆盖 Web 新建、并发建单、外部会话接管、GitHub Issue 转任务、定时自动化与会话中途热切换。
3. **五大 Harness 原生沙箱与热切换 100% 闭环**：彻底修复 Codex（`turn/start` 热切换 + Worktree `.git` 可写根 + `item/permissions/requestApproval`）、Droid（`autonomy_level` 全量映射）、Antigravity（`configOptions` + `modes` 双通道）、Claude（非 root `bypassPermissions` + root `stdio` 秒放行）、DSH（动态 `DSH_PERMISSION_MODE` 重载）。
4. **不可逾越的底层安全红线（Safety Hard Invariants）**：即使在 `极速`（`full_auto`）档位下，`cc-host` 第 0 层 `guard.CheckCommand`（硬拦截 `shutdown`/`reboot`/`poweroff`/`halt`/`pmset sleepnow`/`wsl --shutdown` 等宿主机关机休眠指令）与第 0.5 层交互式提问工具（`AskUserQuestion` / `requestUserInput`）**永远生效、绝不绕过**。

### 2.2 明确非目标（Non-Goals `B`）
- **B1**：不新增破坏向后兼容的第五个 `PermissionLevel` 协议枚举值（复用现有四档枚举，零历史数据迁移风险）。
- **B2**：不在 `full_auto` 下放开关机/重启拦截（`FR-HOST-06` 硬性不变量），也不自动跳过 Agent 主动向人类提出的多选/文本业务澄清问题（`user_question`）或 L5 自优化治理合入提案（`optimization_review` / `acceptance_disposal`）。
- **B3**：不污染宿主机的全局 CLI 配置文件（如不改写用户本机 `~/.codex/config.toml`、`~/.claude/settings.json` 或 `~/.factory/settings.json` 的全局权限字段），所有权限控制在 CC-AGENT 会话/进程粒度隔离生效。

---

## 3. 统一四档本地权限模型与五大 Harness 原生映射矩阵

### 3.1 四档用户体验定义

| 协议枚举 `PermissionLevel` | 短标签（输入栏 Pill） | 弹窗主标题 | 图标语义 | 弹窗详细说明 | 适用场景 |
|---|---|---|---|---|---|
| `approve_writes` | `请求审查`（超窄栏 `审查`） | **请求审查** | 🔒 `LockIcon` | 在沙箱中运行命令；执行写入或敏感操作前先询问。 | 谨慎审查陌生仓库或关键分支的每一步修改与非白名单命令 |
| `auto_in_worktree` | `自动` | **自动** | 🛡️ `ShieldIcon` | 自动决定是否运行工作区内命令；推送、强删或跨目录前先询问。 | 日常本地开发：自动读写、改代码、跑测试与本地 `git commit`，高危操作人工把关 |
| `full_auto` | `极速` | **极速** | 🛡️! `ShieldAlertIcon` | 无限制运行所有命令（含提交、推送与发布部署；仍拦截关机/重启）。 | `/goal` 长程自治、全套提交推送发布流水线、免打扰连续执行 |
| `read_only` | `只读` | **只读** | 👁️ `EyeOffIcon` | 仅允许浏览代码与只读命令；拦截一切文件修改与写命令。 | 代码走查、架构问答、只读诊断与安全审计 |

> **菜单展示顺序**：弹窗按使用心智从常规到高权限排列主选项 `请求审查` → `自动` → `极速`，并在底部或分隔区提供安全探查档 `只读`，既 1:1 贴合主流 Harness 肌肉记忆，又保留 CC-AGENT 独有的只读审计能力。

### 3.2 五大 Harness 原生参数与热切换映射真值表

| 维度 / Harness | `read_only`（只读） | `approve_writes`（请求审查） | `auto_in_worktree`（自动） | `full_auto`（极速） | 会话中热切换（`session.set_permission`）机制 |
|---|---|---|---|---|---|
| **Host `policy.Evaluate`** | 仅放行只读工具/命令与 `cc_agent` MCP；其余直接 `deny`（含 `sensitive_read`） | 放行只读 + 项目 `safeCommands` 白名单；其余写/命令均 `ask` | 放行工作区内读写/测试/`git commit`；命中 6 类高危（`git_push`/`destructive_delete`/`network_install`/`out_of_worktree`/`system_config`/`sensitive_read`）则 `ask` | 除 Layer 0 `power_guard`（`deny`）与 Layer 0.5 `user_question`（`ask`）外全部 `allow` | `s.permLevel` 实时原子更新，当前回合尚未触发的审批请求立即按新档位裁决 |
| **Codex (`app-server`)** | `sandbox: "read-only"`, `approvalPolicy: "untrusted"`, `turn/start` `sandboxPolicy: {type:"readOnly", networkAccess:false}` | `sandbox: "workspace-write"`（含 Worktree `.git` 公共目录）, `approvalPolicy: "untrusted"` | `sandbox: "workspace-write"`（`writableRoots: [worktreePath, gitCommonDir]`）, `approvalPolicy: "on-request"` | `sandbox: "danger-full-access"`, `approvalPolicy: "never"`, `turn/start` `sandboxPolicy: {type:"dangerFullAccess"}` | 无需重启进程、不丢写锁：下一轮 `turn/start` 直接携带最新 `approvalPolicy` + `sandboxPolicy` 覆盖生效（老版本 CLI 报未知字段时优雅降级） |
| **Claude Code (`stream-json`)** | `--permission-mode plan` + `--permission-prompt-tool stdio` | `--permission-mode default` + `--permission-prompt-tool stdio` | `--permission-mode default` + `--permission-prompt-tool stdio`（Host 毫秒级放行工作区内操作） | 非 root：`--permission-mode bypassPermissions`；`uid==0`：`--permission-mode default` + Host `stdio` 0 延迟自动放行 | 当前回合通过 `handleControlRequest` 即刻按新 `s.permLevel` 裁决；若底层 `--permission-mode` 变化，置 `reloadOnNextTurn = true` 在下一轮无损 `--resume` 换参重启 |
| **Factory Droid (`acp`)** | ACP `autonomy_level` / `mode`: `normal`（由 Host `policy.Evaluate` 拒绝写操作） | ACP `autonomy_level`: `normal`（`Auto (Off)`，写与命令经 `request_permission` 询问） | ACP `autonomy_level`: `auto-medium`（自动读写、安装与本地 `git commit`，高危询问） | ACP `autonomy_level`: `auto-high`（放行 `git push`/部署等全部操作）+ Host `request_permission` 秒放行 | 通过 `session/set_config_option`（`autonomy_level`）或 `session/set_mode` 在下一轮发消息前热更新，零进程重启 |
| **Antigravity (`agy acp`)** | ACP `mode`: `read-only`（无则 `default` + Host 只读拦截）；`planMode` 时为 `plan` | ACP `mode`: `default` | ACP `mode`: `auto`（回退 `accept-edits`） | ACP `mode`: `auto` + Host `handleServerRequest` 对一切非关机 `session/request_permission` 秒回 `allow_once` | 通过 `session/set_config_option`（`mode`）或 `session/set_mode` 热更新，零进程重启 |
| **DeepSeek (`dsh --profile acp`)** | `DSH_PERMISSION_MODE=read-only` + ACP `mode` | `DSH_PERMISSION_MODE=workspace-write` + Host 逐项审批 | `DSH_PERMISSION_MODE=workspace-write` + Host 工作区自动放行 | `DSH_PERMISSION_MODE=danger-full-access` + Host 秒放行 | 若暴露 `configOptions`/`modes` 则 RPC 热更新；否则 `PrepareReload` 动态读取最新 `s.permLevel` 在下一轮通过 `session/resume` 无损重载 |

---

## 4. 功能切片拆解树（1.A Vertical Slices `S1`–`S6`）与四环完备性

```mermaid
flowchart LR
  S1["S1: 调查与规格文档"] --> S2["S2: 云端偏好/项目默认权限与外部会话识别"]
  S2 --> S3["S3: Host 五大适配器原生映射与热切换"]
  S3 --> S4["S4: 输入框本地权限选择器、设置页与审批一键升档"]
  S4 --> S5["S5: 全栈单测与六维边界压测"]
  S5 --> S6["S6: 双轴盲审与预发布全量门禁"]
```

### S1：调查分析与规格文档落盘（`docs/plans/local-permissions-spec.md`）
- 固化根因清单、非目标、四档映射真值表、三层默认继承优先级、7 态 UI 矩阵与 6 维边界契约。

### S2：云端用户全局默认权限、项目级覆盖与外部会话权限识别（`apps/cloud`）
1. **用户偏好扩展（`apps/cloud/src/auth/routes.ts`）**：
   - `DEFAULT_PREFERENCES` 新增 `defaultPermissionLevel: 'auto_in_worktree' as PermissionLevel`。
   - `preferencesPatchSchema` 新增 `defaultPermissionLevel: z.enum(PERMISSION_LEVELS).optional()`，更新后落库 `users.preferences_json` 并写入 `user.preferences.updated` 审计日志。
2. **项目级可选默认权限覆盖（`apps/cloud/src/db/{schema.ts,index.ts}`、`apps/cloud/src/projects/routes.ts`）**：
   - `ensureSchema()` 幂等执行 `ALTER TABLE projects ADD COLUMN IF NOT EXISTS default_permission_level TEXT;`。
   - `GET /api/projects`、`POST /api/projects`、`PATCH /api/projects/:id` 支持 `defaultPermissionLevel: PermissionLevel | null`（`null` 表示跟随全局设置 `来自设置`；非空表示该项目专属 `项目默认`）。
3. **后端统一默认继承链（`TaskService.createTask` & `ExternalSessionService.takeover`）**：
   - 当调用方未显式传入 `permissionLevel`（如 API、GitHub Issue 一键转任务、定时任务派发）且无强制只读角色（如 `supervisor` / `learning_distiller`）时，自动按 `project.defaultPermissionLevel ?? ownerUser.preferences.defaultPermissionLevel ?? 'auto_in_worktree'` 解析落库。
4. **外部历史会话权限检测（`apps/cloud/src/external/{transcript.ts,routes.ts}`）**：
   - Codex JSONL `turn_context`：`sandbox_policy` 为 `danger-full-access` / `dangerFullAccess` 且 `approval_policy === 'never'` → `full_auto`；`sandbox_policy` 为 `read-only` / `readOnly` → `read_only`；`approval_policy === 'untrusted'` → `approve_writes`；其余 `workspace-write` → `auto_in_worktree`。
   - Claude JSONL：`permissionMode === 'bypassPermissions'` → `full_auto`；`'plan'` → `read_only`；`'manual'` → `approve_writes`；`'auto' | 'acceptEdits' | 'dontAsk'` → `auto_in_worktree`。
   - Droid `.settings.json` sidecar / JSONL：`autonomyMode` / `autonomyLevel` 为 `'auto-high' | 'high'` 或 `skipPermissionsUnsafe === true` → `full_auto`；`'auto-medium' | 'medium' | 'auto-low' | 'low'` → `auto_in_worktree`；`'spec'` → `read_only`；`'normal' | 'off'` → `approve_writes`。
   - 在外部会话列表与预览 `contextMeta` 中透出 `detectedPermissionLevel?: PermissionLevel | null`。
5. **时间线可观测回执（`FR-SES-06`）**：
   - `SessionService.applyLiveSettings` 在切换活跃任务的 `permissionLevel` 时，向 `host_events` 记录一条轻量 `status` 事件（`kind: 'permission_updated'`，含前后档位与 `forwarded` 状态），确保刷新或跨端查看时间线时可追溯变更轨迹。

### S3：Go Host 五大执行器原生映射、Worktree `.git` 沙箱豁免与热切换（`host/`）
1. **Codex 适配器强化（`host/internal/adapters/codex/codex.go`）**：
   - 新增 `resolveGitCommonDir(worktreePath string) string`：当 `<worktreePath>/.git` 为文件时解析 `gitdir:` 指向并向上定位主仓库 `.git` 公共目录（校验目录下存在 `HEAD` 或 `objects`/`worktrees`），将其加入 `workspaceWrite` 的 `writableRoots`，使 Worktree 内原生 `git add`/`git commit` 在沙箱内直接成功、零误报提权。
   - 新增 `buildCodexTurnSandboxPolicy(level, worktreePath)`，并在 `buildTurnStartParams` 中当权限发生过热切换或处于非默认态时下发 `approvalPolicy` 与 `sandboxPolicy`；若旧版 `codex` CLI 返回 `unknown field` / `invalid params` 错误，自动剥离 `sandboxPolicy` 重试并缓存兼容标记。
   - 在 `handleApprovalRPC` 中完整支持 `item/permissions/requestApproval`：按 `EvaluatePolicy` 校验所请求的文件系统写路径与网络权限，允许时返回 `{"permissions": granted, "scope": "session"}`，拒绝时返回 `{"permissions": {}, "scope": "turn"}`；同时在 `item/fileChange/requestApproval` 中提取 `grantRoot` 参与 `out_of_worktree` 校验。
2. **ACP 通用层与 Droid / Antigravity / DSH 强化（`host/internal/adapters/{acp,droid,dsh}/`）**：
   - 升级 `acp.MatchModeConfigOption`：完整覆盖 Droid `autonomy_level`（`normal` / `spec` / `auto-low` / `auto-medium` / `auto-high`）、Antigravity `mode`（`default` / `accept-edits` / `auto` / `plan`）与通用 ACP 模式名，区分 `auto_in_worktree`（优先 `auto` / `auto-medium`）与 `full_auto`（优先 `bypassPermissions` / `danger-full-access` / `auto-high` / `auto`）。
   - 在 `acp/config_options.go` 与 `acp/client.go` 中新增 `SessionModes`（解析 `modes.currentModeId` 与 `modes.availableModes`）与 `applyACPSessionMode`（调用 `session/set_mode`）：当服务端未通过 `configOptions` 暴露 `mode` 但暴露了 `modes` 时自动通过 `session/set_mode` 同步权限与 `plan` 模式。
   - 升级 `acp.Config.PrepareReload` 签名或回调上下文以传入当前最新 `permLevel`；修复 `dsh.go` 动态生成 `DSH_PERMISSION_MODE`，并在 `acp.Session.SetPermission` 中当无在线 `mode` RPC 通道但存在 `PrepareReload` 时置 `reloadOnNextTurn = true`。
3. **Claude 适配器 Root 兼容（`host/internal/adapters/claude/claude.go`）**：
   - 提取纯函数 `mapPermissionModeForEUID(level protocol.PermissionLevel, euid int) string`：当 `level == full_auto && euid == 0` 时返回 `"default"`，交由 `handleControlRequest` 内 `EvaluatePolicy(full_auto)` 毫秒级自动放行，防止 root 容器下进程拒启；非 root（含 macOS 普通用户与 Windows `euid == -1`）保持 `"bypassPermissions"`。
4. **宿主机版本号同步（`INV-6`）**：
   - 将 `host/cmd/cc-host/main.go` 的 `HostVersion` 与 `apps/web/src/features/settings/SettingsPage.tsx`（及测试）的 `LATEST_HOST_VERSION` 同步升级至 `0.4.37`。

### S4：前端「本地权限」组件、全局/项目默认设置与审批卡片一键升档（`apps/web`）
1. **单一事实源元数据模块（`apps/web/src/lib/localPermissions.ts`）**：
   - 集中维护四档元数据（标题、紧凑标签、描述、风险色调、排序）、默认权限解析函数 `resolveEffectiveDefaultPermission({ projectDefault, userDefault, externalDetected })` 及来源徽章判定（`来自设置` vs `项目默认`）。
2. **输入框一等公民组件（`apps/web/src/features/workbench/composer/LocalPermissionPicker.tsx`）**：
   - **常驻可见**：挂载在 `Composer.tsx` 的 `.cc-composer-exec-group` 中紧邻 `ModelPicker`，不再随 `isNarrowBar` 隐藏；在 `>= 380px` 展示 `[图标] 极速 ⌄`，在 `< 380px` 超窄视口自动紧凑化为短标签/图标胶囊，确保 `320px` 与 `375px` 零横向溢出。
   - **对标原厂的「本地权限」浮层 / 移动端底部抽屉**：
     - 桌面端为视口边界夹紧（`clamp`）的圆角浮层卡片；移动端触屏（`isMobileTouch`）为带防穿透滚动锁的底部抽屉（Bottom Sheet）。
     - 头部：`本地权限` 标题 + 桌面快捷键提示 `⌘⇧A` / `Ctrl+Shift+A`。
     - 选项列表：每行展示专属语义图标 + 档位名称（`请求审查` / `自动` / `极速` / `只读`）+ **当该项等于当前生效默认值时渲染 `来自设置 ⓘ`（或 `项目默认 ⓘ`）胶囊徽章** + 右侧选中勾号 `✓` + 下方灰色一行行为说明。
     - 底部快捷闭环：当当前选中档位与全局设置默认值不同时，提供一键 **「设为全局默认」** 按钮（乐观更新 + `authApi.updatePreferences` 持久化 + 失败回滚与错误提示）；同时提供「在设置中管理…」快捷入口。
   - **键盘、焦点与 Escape 隔离**：
     - 支持 `ArrowUp` / `ArrowDown` / `Home` / `End` 导航、`Enter` / `Space` 选中、`Escape` 独立捕获关闭（`stopPropagation` + `data-escape-trap="true"`，绝不误触输入框 `Esc×2` 消息回退或关闭外层弹窗），全量拦截 IME 组合态（`isComposing || keyCode === 229`），关闭后恢复触发按钮焦点，严格遵守 `data-tip` XOR `title`。
3. **设置中心与项目默认配置联动**：
   - 在 `SettingsPage.tsx`（宿主机与偏好设置卡片）新增 **「默认本地权限」** 配置项，纳入 `isPrefsDirty` 未保存脏状态检测与还原逻辑，与 `SettingsModal` 切 Tab / 关闭二次确认无缝协同。
   - 在 `WorkbenchPage.tsx` 中用 `draftPermTouchedRef` 与 `resumePermTouchedRef` 追踪用户是否手动覆盖当前草稿：未手动覆盖时自动跟随项目/全局最新默认权限（外部会话若原为 `full_auto` 且用户未设更严覆盖时自动保留 `full_auto`）。
4. **审批卡片一键升档（`ApprovalSheet.tsx`）**：
   - 在 `ApprovalCard`（非 `user_question` 且非 `optimization_review` / `acceptance_disposal` 的常规 CLI 工具/命令审批）操作栏中，当当前会话尚未处于 `full_auto` 且传入 `onAllowAndUpgradeFullAuto` 回调时，在 `允许本次` 旁提供 **「允许并切为极速」** 按钮：一键放行当前挂起命令并将该会话实时切换至 `极速`（`full_auto`），彻底终结多步提交/推送/发布中的重复点击。
5. **跨视图文案统一**：
   - 同步更新 `RightInspectorDock.tsx`、`NewTaskModal.tsx`、`WorkflowPage.tsx` 与移动端 `+` 控制板（保留 `ariaLabel="切换权限档位"` 兼容既有测试）的档位显示名称。

---

## 5. 七态 UI 矩阵与六维边界压力矩阵

### 5.1 七态 UI 矩阵（7-State UI Matrix）

| 状态 | 触发条件 | UI 表现与交互反馈 |
|---|---|---|
| **Empty / Default Inherited** | 新建会话或首次加载未手动改档 | 输入栏胶囊显示生效默认档位（如 `🛡️ 自动 ⌄` 或 `🛡️! 极速 ⌄`）；打开菜单对应项展示 `来自设置 ⓘ` 或 `项目默认 ⓘ` 徽章 |
| **Loading / Saving Default** | 点击菜单底部「设为全局默认」或活跃会话切档请求中 | `0–150ms` 静默防抖锁防连点；`>150ms` 按钮显示内联 `保存中…` 状态，不阻塞输入框打字 |
| **Ready** | 宿主机在线、能力列表就绪 | 按 `cli.capabilities.permissionModes` 渲染支持的档位列表，当前项高亮 `✓` |
| **Optimistic / Streaming** | AI 正在流式输出或工具运行中切换本地权限 | 乐观更新当前任务权限胶囊并调用 `PATCH /api/tasks/:id/settings` 下发 `session.set_permission`，即时提示「本地权限已切换为：极速」 |
| **Offline-Queued** | 宿主机离线时新建排队任务或修改离线任务权限 | 任务权限正常落库 Cloud DB；宿主机重连派发或无状态 `resume` 时自动携带最新 `permissionLevel` 启动 |
| **Error-Recoverable** | 网络断连导致任务切档或「设为全局默认」保存失败 | 自动回滚乐观状态至变更前真值，弹出本地化错误提示（`formatUiError`），用户可立即一键重试 |
| **Guarded / Disabled** | 只读系统角色会话（如 `supervisor`）或仅支持单档位的受限执行器 | 若 `supportedPermModes.length <= 1` 则胶囊禁用并给出明确原因提示；`full_auto` 下菜单文案诚实标注「仍拦截关机/重启」 |

### 5.2 六维边界压力矩阵（6-Dimension Boundary Stress Matrix）

1. **配额/跨引擎交接与回退保真**：在会话内通过 `ModelPicker` 触发跨 Harness 交接（如 Codex → Claude / Droid）或配额耗尽自动故障转移时，`task.permissionLevel`（如 `full_auto`）在目标 Harness 新会话与下游 MCP 子任务中 **100% 原样继承**，绝不因跨引擎切换退化回弹窗审批态。
2. **断线、离线与进程重启自愈**：当 `cc-host` 短暂断线或空闲释放写锁（`idle_timeout`）导致 `applyLiveSettings` 的实时 RPC 未送达时，新 `permissionLevel` 已持久化至 `tasks` 与 `sessions` 表；下一轮消息触发无状态 `resume` 时直接以新权限档位拉起适配器。
3. **并发幂等与零草稿丢失**：快速连续点击切换权限、`⌘⇧A` 快捷键连按、或在输入框含有未发长草稿/`@` Chips/排队编辑态时切换权限，严格单飞锁保护且**零草稿丢失、零光标跳变**。
4. **输入法 IME、编码与硬安全边界**：所有键盘事件严格守卫 `e.nativeEvent.isComposing || e.keyCode === 229`；JSONB 偏好存储经 `pgSafeJson` 清洗；`full_auto` 下 `shutdown -h now` / `pmset sleepnow` 仍被 `guard.CheckCommand` 100% 拒绝，`AskUserQuestion` 仍正常挂起等待用户作答。
5. **双视口夹紧、Tooltip 互斥与嵌套 Escape 隔离**：`1280px`、`520px`（窄分屏）、`375px`、`320px` 下输入栏 `scrollWidth <= clientWidth`；浮层左右边缘按 `8px` 安全边距夹紧；所有触发器遵守 `data-tip` XOR `title`（通过 `pnpm lint:invariants` INV-5）；浮层打开时按 `Escape` 仅关闭「本地权限」浮层，绝不触发 `Esc×2` 上条消息重编或关闭父级 Modal。
6. **诚实可观测性与一键恢复**：`极速`（`full_auto`）胶囊采用醒目但不刺眼的语义色标示无限制执行态；时间线与审计日志忠实记录权限变更；`ApprovalCard` 的「允许并切为极速」若遇宿主机离线 `503`/`504` 自动保持待审批态供原位重试，绝不伪造已通过回执。

---

## 6. 分层验证与交付门禁（Verification Plan）

1. **Tier 1 内环验证（每切片 `< 10s`）**：
   - `pnpm protocol:check && pnpm lint:invariants`
   - Go 定向单测：`go test ./internal/policy/... ./internal/adapters/...`
   - Cloud PGlite 定向单测：覆盖偏好设置、项目默认覆盖、外部会话 `detectedPermissionLevel` 识别、任务建单/接管继承与 `applyLiveSettings` 转发。
   - Web JSDOM + Fake-Timer 组件单测：覆盖 `LocalPermissionPicker` 菜单渲染、`来自设置 ⓘ` / `项目默认 ⓘ` 徽章、一键设为默认及失败回滚、`Escape` 隔离、IME `229` 守卫、`⌘⇧A` 循环、`SettingsPage` 脏状态守卫、`ApprovalCard` 一键升档与 6 主题样式契约。
2. **双轴独立代码盲审（Two-Axis Code Review）**：
   - 并行启动 `Standards Reviewer`（对照 `AGENTS.md` 与 `.agents/rules/*.md`）与 `Spec Reviewer`（对照本文档逐条核对缺失项、残缺状态或越界变更），清零全部问题。
3. **预发布全量门禁（Pre-Deploy Gate）**：
   - `pnpm protocol:check && pnpm lint:invariants && pnpm eval:harness:check && pnpm typecheck && pnpm test && pnpm build && (cd host && go test ./...)` 全绿通过。
