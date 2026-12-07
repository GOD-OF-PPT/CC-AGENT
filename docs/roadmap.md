# CC-AGENT 全量开发实施顺序（Roadmap）

- **文档版本**：v1.0
- **创建日期**：2026-12-07
- **上游基线**：[requirements.md](file:///Users/gordon/githome/CC-AGENT/docs/requirements.md)（v1.5，D1–D39，103 条 `FR-*`）、[spike-report.md](file:///Users/gordon/githome/CC-AGENT/docs/spike-report.md)（Spike 1–14 实测结论）、[design/](file:///Users/gordon/githome/CC-AGENT/design/)（交互原型与 28 张高保真画板）
- **切分粒度**：5 个里程碑（`M0 → M4`）× **22 个可独立运行与验收的垂直切片（`S01`–`S22`）**

---

## 1. 总体实施原则

1. **契约先行（Protocol-First）**：`apps/cloud` / `apps/web` 为 TypeScript、`host/` 为纯 Go 单文件（D16 / D36）。第一个切片（`S01`）必须先把 `packages/protocol`（JSON Schema → 自动生成 TS 类型与 Go struct）定死，确保 Host ↔ Cloud WSS 帧、统一事件模型（`FR-ADP-02`）与前端 DTO 零手写漂移。
2. **复用 Spike 已验证资产**：`spikes/internal/` 下已单测通过的脱敏、关机命令硬拦截、跨平台防休眠、Cloudflare WSS 保活重放与双向 stdio RPC 模块直接晋升至 `host/internal/`，减少重复造轮子。
3. **设计 Token 一次性落地**：在 `M0`（`S02`）从 [CC-AGENT.html](file:///Users/gordon/githome/CC-AGENT/design/CC-AGENT.html) 与 `组件规范.png` 一次性抽离 Tailwind / shadcn 暗色与浅色主题 Token、字体（Inter / SF Pro / JetBrains Mono）和 Harness 色彩规范，后续每个切片的 UI 直接像素级对齐 28 张画板，不做后期整体翻新。
4. **先打穿单纵切面，再横向扩展**：`M1` 先围绕用户最高频的 **Codex**（`S06`）打穿“Worktree → 会话流 → 权限审批 → iOS Web Push → 桌面三栏/移动收件箱 → Diff 行内评论”全链路，随后并行接入 **Claude Code**（`S09`）与 **共用 Go ACP 内核的 Factory Droid + Antigravity**（`S10`，D36），让产品在 `M1` 尽早进入个人日常主力可用状态。
5. **垂直切片、步步可验**：每个切片跨过所需前后端与主机层，自带自动化测试与端到端门禁，完成后均可独立提交，保持 `main` 分支始终可构建、可部署、可运行。

---

## 2. 全局依赖拓扑图

```mermaid
flowchart TD
    subgraph M0["M0 端到端骨架 (S01-S04)"]
        S01["S01 Monorepo 与跨语言协议生成"]
        S02["S02 Passkey/TOTP 认证、审计与设计基座"]
        S03["S03 Go Host 服务化、配对与 WSS 保活"]
        S04["S04 跨平台 PTY 终端、PWA 壳与 VPS 联调"]
        S01 --> S02
        S01 --> S03
        S02 --> S04
        S03 --> S04
    end

    subgraph M1["M1 单 Agent 深度控制·日常主力可用 (S05-S12)"]
        S05["S05 项目、Git Worktree、文件只读与离线排队"]
        S06["S06 统一 Adapter 运行时 + Codex 适配器"]
        S07["S07 四档权限引擎、审批流与 iOS Web Push"]
        S08["S08 桌面三栏工作台、Diff 评审与 iOS 收件箱"]
        S09["S09 Claude Code 适配器 (stream-json + stdio 审批)"]
        S10["S10 共享 Go ACP 内核 + Droid 与 Antigravity 适配器"]
        S11["S11 额度监控、三家 opus-5.5 等价组与一键切换"]
        S12["S12 四平台本地外部会话只读导入"]
        S04 --> S05
        S05 --> S06
        S06 --> S07
        S07 --> S08
        S06 --> S09
        S06 --> S10
        S08 --> S11
        S09 --> S11
        S10 --> S11
        S08 --> S12
        S09 --> S12
        S10 --> S12
    end

    subgraph M2["M2 GitHub 深度集成与接管 (S13-S15)"]
        S13["S13 外部历史会话一键接管"]
        S14["S14 GitHub 仓库浏览、托管 Clone 与一键建 PR"]
        S15["S15 GitHub Issue 转任务与 PR 评论修复闭环"]
        S12 --> S13
        S08 --> S14
        S14 --> S15
    end

    subgraph M3["M3 确定性多 Agent 协作、生图与自动化 (S16-S19)"]
        S16["S16 三层上下文、AGENTS.md 同步、交叉审查与交接"]
        S17["S17 工作流循环引擎、自动切换与共享额度保护"]
        S18["S18 Codex 内置生图工具与多模态设计稿链路"]
        S19["S19 Cron 定时自动化与用量统计面板"]
        S11 --> S16
        S16 --> S17
        S16 --> S18
        S11 --> S19
        S17 --> S19
    end

    subgraph M4["M4 自主协作、角色团队与持续监督·MVP 收官 (S20-S22)"]
        S20["S20 七列并行看板、角色体系与团队模板"]
        S21["S21 平台编排 MCP Server、经理计划确认与无状态唤醒"]
        S22["S22 监督者引擎与第 14 节双核心场景 E2E 验收"]
        S17 --> S20
        S18 --> S20
        S20 --> S21
        S21 --> S22
    end
```

---

## 3. `spikes/` 资产向正式工程的晋升映射表

已完成实测并单测通过的 `spikes/` 模块将按以下路径平滑迁入正式代码库，不推倒重写：

| Spike 资产路径 | 晋升目标路径 | 迁入切片 | 说明 |
|---|---|---|---|
| `spikes/internal/redact/` | `host/internal/redact/` | `S03` | 日志、事件流与错误上报的统一敏感凭据脱敏层 |
| `spikes/internal/guard/` | `host/internal/guard/` | `S03` / `S05` | 26 条用例验证过的不可覆盖关机/重启硬拦截器（含 PowerShell Base64 解码） |
| `spikes/internal/power/` | `host/internal/power/` | `S03` / `S05` | 引用计数防休眠器（macOS `caffeinate -i -w` / Windows `SetThreadExecutionState`） |
| `spikes/internal/wss/` | `host/internal/transport/` | `S03` | Cloudflare 安全心跳（30s Ping / 10s Pong）、指数退避与 `seq`/`ack_seq` 断线重放 |
| `spikes/internal/rpc/` | `host/internal/rpc/` | `S06` | 无 64KB 行长限制的双向 stdio NDJSON / JSON-RPC 2.0 复用器 |
| `spikes/internal/probes/*_probe.go` | `host/internal/adapters/{codex,claude,acp,droid,antigravity}/` | `S06` / `S09` / `S10` | 实测通过的握手、审批回调、模型枚举与无状态 `resume` / `session/load` 协议实现 |
| `spikes/webpush/pwa-push-check.html` | `apps/web/src/features/push/` | `S04` / `S07` | iOS Safari 16.4+ PWA Standalone 检测与 Web Push 权限引导参考 |

---

## 4. 全量 22 个实施切片详解（`S01`–`S22`）

---

### 阶段一：M0 端到端骨架（`S01`–`S04`）

> 阶段目标：打通 VPS 云端控制面、Windows/Mac 双主机出站 WSS 长连接、Passkey 登录与网页 PTY 终端，跑通公网远程运维最小闭环。

### S01 Monorepo 脚手架、数据库基座与跨语言协议生成
- **涉及模块**：`pnpm-workspace.yaml`、`packages/protocol/`、`apps/cloud/`、`apps/web/`、`host/go.mod`、`deploy/docker-compose.yml`
- **核心交付**：
  - 初始化 pnpm workspace + Go module 并存仓库结构与统一 lint / typecheck / test 脚本；
  - 在 `packages/protocol` 定义 JSON Schema（Host↔Cloud WSS 帧信封、心跳/配对/终端帧、统一事件类型 `FR-ADP-02`、权限四档枚举）及代码生成脚本，自动输出 TS 类型与 Go struct；
  - 搭建 `apps/cloud`（Hono/Fastify + WebSocket + Drizzle ORM + PostgreSQL 16 迁移框架）与 Docker Compose（开发与海外 VPS 生产模板，含 Caddy / Cloudflare 代理配置说明）。
- **对应需求**：第 8 节工程与部署约束、第 7 节协议可维护性。
- **对应画板**：无（纯工程基座）。
- **验收门禁**：`pnpm typecheck && pnpm test`、`cd host && go test ./...`、协议生成校验（`pnpm protocol:gen` 后零未提交漂移）、`docker compose config` 校验通过。

### S02 单用户强认证、不可变审计日志与设计系统基座
- **涉及模块**：`apps/cloud/`、`apps/web/`
- **核心交付**：
  - 数据库表 `users`、`credentials`、`audit_logs`；单用户初始化引导；
  - 实现 Passkey（WebAuthn，适配 iOS Face ID / 指纹）主登录 + TOTP 与一次性恢复码备用登录；安全 Session Cookie（`HttpOnly`、`Secure`、`SameSite`）+ CSRF 防护与登录限流；
  - 不可变 `AuditLog` 中间件（覆盖登录、主机操作、指令与审批），前端仅只读查看；补充可选前置 Cloudflare Access 接入文档；
  - 从 `design/CC-AGENT.html` 抽离设计 Token、暗色/浅色双主题切换与核心原子组件（按钮、状态点、执行器/额度胶囊、卡片、侧边栏壳）。
- **对应需求**：`FR-SEC-01`、`FR-SEC-02`、`FR-SEC-04`、`FR-SEC-05`、`FR-SEC-06`、`FR-UI-06`（主题与组件基座）。
- **对应画板**：`组件/深色/组件规范.png`、`桌面 Web/深色/登录.png`。
- **验收门禁**：Passkey 注册/登录 + TOTP 降级登录集成测试通过；未认证请求返回 401、CSRF 校验拒绝非法请求；审计日志成功落库且无删除接口。

### S03 Go Host 服务化、主机配对与出站 WSS 保活重放
- **涉及模块**：`host/`、`apps/cloud/`、`apps/web/`
- **核心交付**：
  - 晋升 `spikes/internal/{redact,guard,power,wss}` 至 `host/internal/`；
  - 实现 Windows 系统服务（`x/sys/windows/svc` + 以当前登录用户 `.\<User>` 注册的安装脚本，D39）与 macOS `launchd` plist 安装脚本，支持开机自启与崩溃自动拉起；
  - 实现一次性配对码 → 可吊销/可轮换长期设备令牌流程（`hosts` 表）；
  - 实现出站 WSS 长连接（30s Ping / 10s Pong，断线指数退避 + `seq`/`ack_seq` 断点续传）；定期上报主机在线态、OS、四大 CLI 版本与登录可用状态、CPU/内存/磁盘及活跃会话数；
  - Web 端实现主机切换器与设置页主机配对、令牌吊销、默认 clone 目录配置（Windows `E:/githome`、Mac `/Users/gordon/githome/`）。
- **对应需求**：`FR-HOST-01`、`FR-HOST-02`、`FR-HOST-03`、`FR-HOST-07`、`FR-HOST-08`、`FR-SEC-03`。
- **对应画板**：`桌面 Web/深色/设置.png`。
- **验收门禁**：Windows 与 Mac 双主机通过配对码成功接入控制面并显示在线心跳；模拟断网 20 秒恢复后事件按 `seq` 零丢失续传；在 Web 吊销设备令牌后 WSS 连接即时断开。

### S04 跨平台 PTY 终端、PWA 壳与 M0 联调验收
- **涉及模块**：`host/internal/pty/`、`apps/cloud/`、`apps/web/`、`deploy/`
- **核心交付**：
  - 实现 Windows ConPTY 与 macOS Unix PTY 兜底适配器，支持输入流、UTF-8 输出流、窗口大小 `resize` 与信号终止；
  - Web 端集成 `xterm.js`（适配桌面右侧面板与移动端全屏触控）；
  - 配置 PWA `manifest.webmanifest`、Service Worker 骨架与 iOS “添加到主屏幕” 引导页；
  - 在海外 VPS 上以 Docker Compose + Cloudflare 域名完成首次部署联调。
- **对应需求**：`FR-ADP-07`。
- **对应画板**：`iOS PWA/深色/添加到主屏幕.png`。
- **验收门禁（M0 总门禁）**：用 iPhone 在蜂窝外网通过 Passkey 登录 PWA，分别在 Windows PC 与 Mac 主机上打开 PTY 终端并流畅运行 `codex` 与普通 shell 命令。

---

### 阶段二：M1 单 Agent 深度控制——完成后即可日常主力使用（`S05`–`S12`）

> 阶段目标：完成项目/worktree 隔离、四大平台全部结构化接入、审批推送、Codex desktop 风格双端 UI、额度监控与一键跨执行器切换，进入个人日常主力可用状态。

### S05 项目登记、Git Worktree 引擎、只读文件浏览与离线排队
- **涉及模块**：`host/internal/gitops/`、`apps/cloud/`、`apps/web/`
- **核心交付**：
  - 数据库表 `projects`、`tasks`、`sessions`、`events`、`artifacts`；支持按主机登记已有本地 git 仓库；
  - Host 端自动为任务创建独立 worktree 与分支 `agent/<task-id>`（同时支持单任务切换“主目录模式”），自动将 `.agents/task/` 写入 `.git/info/exclude`；提供统一/分栏 Diff 计算、只读文件树与语法高亮文件内容读取、以及收尾动作（提交、合并到本地基准分支、丢弃并清理 worktree）；
  - 接入 `power.Inhibitor`（运行中防休眠、全部结束空闲 N 分钟后释放）与 `guard.CheckCommand`（不可覆盖关机/重启硬拦截）；
  - 实现云端离线任务队列：主机离线时允许建单排队、重排与取消，主机重连握手后按序自动派发。
- **对应需求**：`FR-GIT-01`–`FR-GIT-06`、`FR-REV-01`、`FR-OFF-01`、`FR-OFF-02`、`FR-HOST-05`、`FR-HOST-06`。
- **对应画板**：`桌面 Web/深色/Diff 审查.png`（只读文件与 diff 底座）。
- **验收门禁**：并发创建 3 个任务生成 3 个隔离 worktree 互不干扰；离线建单后重启 Host 自动派发；关机命令经执行层 100% 硬拦截。

### S06 统一 Adapter 运行时与首个适配器：Codex（`codex app-server`）
- **涉及模块**：`host/internal/rpc/`、`host/internal/adapters/codex/`、`apps/cloud/`
- **核心交付**：
  - 定义 Host 端统一 `Adapter` 接口（`start`/`resume`/`send`/`interrupt`/`approve`/`setModel`/`setPermission`/`events`）与标准事件归一化管线；
  - 实现 Codex 适配器：基于 Spike 4/9/14 实测对接 `codex app-server`（`initialize`、`model/list`、`thread/start`、`turn/start`、`turn/interrupt`、`thread/resume`、`item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、实时 `thread/tokenUsage/updated` 与 `account/rateLimits/updated`）；
  - 支持图片与文本附件从云端安全下发至主机临时目录供会话引用；支持 Host 重启后自动 `resume` 中断会话（不可恢复者标记“已中断”）。
- **对应需求**：`FR-ADP-01`、`FR-ADP-02`、`FR-ADP-03`、`FR-ADP-08`、`FR-ADP-09`、`FR-HOST-04`、`FR-SES-01`、`FR-SES-03`、`FR-SES-06`。
- **对应画板**：无新增独立画板（为 `S08` 提供实时事件流后端）。
- **验收门禁**：通过 API 启动 Codex `gpt-6.2-sol` (`xhigh`) 会话，完整流式输出消息、工具调用、中断、附件读取及重启 Host 后自动 `thread/resume` 恢复。

### S07 四档权限引擎、审批流与 iOS Web Push 推送
- **涉及模块**：`host/internal/policy/`、`apps/cloud/src/services/push/`、`apps/web/`
- **核心交付**：
  - 实现统一四档权限（只读 / 写操作需审批 / worktree 内自动[默认] / 完全放开）到各适配器的原生参数映射，并叠加 Host 侧高危操作清单（破坏性删除、`git push`/强推、联网安装、写 worktree 外路径、系统配置）与项目级安全命令白名单；
  - 实现 `approvals` 表与挂起状态机：审批超时**绝不自动通过**，保持任务挂起并按需提醒；
  - 集成 VAPID Web Push 服务、免打扰时段（DND）与通知深链路由，支持“允许本次 / 拒绝 / 附说明拒绝”；覆盖待审批、计划待确认、任务完成/失败、额度预警与切换通知。
- **对应需求**：`FR-PRM-01`–`FR-PRM-06`、`FR-NTF-01`–`FR-NTF-03`。
- **对应画板**：`iOS PWA/深色/iOS 锁屏通知.png`、`iOS PWA/深色/审批弹层.png`、`iOS PWA/浅色/审批弹层.png`。
- **验收门禁**：在默认权限档下触发 `git push` 或越界写文件，iPhone 锁屏收到 Web Push，点击直达审批弹层并点“允许/拒绝”，Codex 准确继续或中止。

### S08 桌面三栏工作台、Diff 行内评论与 iOS 移动收件箱 UI
- **涉及模块**：`apps/web/`、`apps/cloud/`
- **核心交付**：
  - 桌面端按 Codex desktop 实现三栏主工作台：左栏（主机切换、项目树、任务会话列表、底部导航）、中栏（流式 Markdown、折叠思考、工具调用卡片、内联审批卡片、底部输入框含执行器与权限选择器及中断按钮）、右栏可收起审查区（Diff / 文件只读 / 终端 / 产物）；
  - 实现桌面与移动端 Diff 审查及**行内多条评论打包一键发回当前 agent 修改**；
  - 实现 iOS 移动端单栏布局：默认首页“待办收件箱”（待审批 / 计划待确认 / 待审 diff，支持左滑拒绝右滑允许与空状态）、单线程对话、新建任务向导与移动端语音输入（Web Speech API / 录音转写）；
  - 实现云端会话历史全文检索、多维筛选与 Markdown 导出，以及全站深浅双主题。
- **对应需求**：`FR-UI-01`–`FR-UI-06`、`FR-SES-02`、`FR-SES-04`、`FR-SES-05`、`FR-REV-02`。
- **对应画板**：`桌面 Web/深色/主工作台.png`、`桌面 Web/浅色/主工作台.png`、`桌面 Web/深色/Diff 审查.png`、`iOS PWA/深色/收件箱.png`、`iOS PWA/浅色/收件箱.png`、`iOS PWA/深色/收件箱空状态.png`、`iOS PWA/深色/会话线程.png`、`iOS PWA/浅色/会话线程.png`、`iOS PWA/深色/Diff 文件列表.png`、`iOS PWA/深色/单文件 Diff.png`、`iOS PWA/深色/新建任务.png`。
- **验收门禁**：在桌面浏览器与 iPhone PWA 上端到端完成 Codex 任务“新建 → 审批 → Diff 行内评论发回修改 → 合并/清理 worktree”，并验证全文搜索与 Markdown 导出。

### S09 第二个适配器：Claude Code（可与 `S10` 并行）
- **涉及模块**：`host/internal/adapters/claude/`
- **核心交付**：
  - 在 Go 中实现 `claude -p --verbose --input-format stream-json --output-format stream-json --include-partial-messages --permission-prompt-tool stdio` 适配器（剥离嵌套 `CLAUDECODE` 环境变量）；
  - 完整处理 `system:init`、`assistant`、`result`、以及 `control_request`（`can_use_tool`）↔ `control_response`（允许时原样保留 `updatedInput`），支持四档权限映射、`--model` / `--effort`、`--resume <uuid>` 恢复、token 用量与限流事件上报。
- **对应需求**：`FR-ADP-04`。
- **对应画板**：复用 `S08` 全部主工作台与移动会话界面（陶土橙 Claude Code 标识）。
- **验收门禁**：在已登录 Claude 账号的主机上完整跑通“新建任务 → 触发 `can_use_tool` 审批并放行/拒绝 → 中断 → `--resume` 恢复 → Diff 合并”。

### S10 共享 Go ACP 客户端内核 + Factory Droid 与 Antigravity 适配器（可与 `S09` 并行）
- **涉及模块**：`host/internal/adapters/acp/`、`host/internal/adapters/droid/`、`host/internal/adapters/antigravity/`
- **核心交付**：
  - 按 `D36` 实现可复用的纯 Go **ACP JSON-RPC 2.0 内核**（`initialize`、`session/new`、`session/load`、`session/list`、`session/prompt`、`session/request_permission`、`session/update` 及 `image` 多模态内容块），彻底免除 Python sidecar；
  - 实现 **Factory Droid 适配器**：主控走 `droid exec --output-format acp`，辅以 `stream-jsonrpc` 的 `droid.list_models`（上报 40+ 内置模型含 `claude-opus-5-5`）与 `droid.update_session_settings`；
  - 实现 **Antigravity 适配器**：主控走 `agy acp --stdio`（上报 20 项模型含 `gemini-4-carbon-high` 与 `claude-opus-5-5-high`），内置 `D38` 模型别名归一化器（`gemini4-carbon` → `gemini-4-carbon-high` / `--model gemini-4-carbon --effort high`）。
- **对应需求**：`FR-ADP-05`、`FR-ADP-06`。
- **对应画板**：复用 `S08` 主工作台与移动会话界面（琥珀 Droid / 蓝紫 Antigravity 标识）。
- **验收门禁**：Droid 与 Antigravity 均在真实主机跑通新建任务、触发并响应 `session/request_permission`、`session/load` 恢复与模型/推理强度指定。

### S11 额度监控、三家等价模型组与一键跨执行器切换
- **涉及模块**：`apps/cloud/`、`host/`、`apps/web/`
- **核心交付**：
  - 数据库表 `accounts`、`model_catalogs`、`model_groups`、`quota_states`、`executor_switches`；
  - 内置并支持在 UI 编辑等价模型组（`opus-5.5` 三家互通：Claude Code ↔ Droid `claude-opus-5-5` ↔ Antigravity `claude-opus-5-5-high`，D37）与默认备选链（`gpt-6.2-sol` xhigh → `gemini4-carbon` high，D33/D38）；
  - 双渠道额度采集：主动 5 分钟轮询（Codex `account/rateLimits/read` 精确 80% 预警与重置倒计时）+ 被动解析四平台限流错误与本地统计；
  - 实现**一键跨执行器切换**（含任意时刻手动切换与额度预警/耗尽推送卡片）：中断源会话 → 生成 `.agents/task/handoff.md`（源不可用时由平台事件流自动摘要）→ 在同一 worktree 启动目标执行器并注入 `handoff.md` + 近期对话摘要 + 当前 diff → 源/新会话双向链接并展示保真提示（`FR-QUO-08`）。
- **对应需求**：`FR-QUO-01`、`FR-QUO-02`、`FR-QUO-03`、`FR-QUO-04`、`FR-QUO-08`。
- **对应画板**：`桌面 Web/深色/额度面板.png`、`iOS PWA/深色/额度.png`、`iOS PWA/深色/额度耗尽切换.png`。
- **验收门禁**：人为模拟 Claude Code·Opus 5.5 限流耗尽 → 手机收到推送 → 点击一键切到 Droid `claude-opus-5-5`（或 Antigravity `claude-opus-5-5-high`）→ 在同一 worktree 无缝继续完成编码。

### S12 四平台本地外部会话只读导入（M1 收官）
- **涉及模块**：`host/internal/scanner/`、`apps/cloud/`、`apps/web/`
- **核心交付**：
  - Host 增量扫描本地存储（Codex `~/.codex/session_index.jsonl` / SQLite、Claude `~/.claude/projects/*/*.jsonl`、Droid `~/.factory/sessions/`、Antigravity `~/.gemini/antigravity-cli/conversations/` & `ConversationService`），只读同步至控制面供浏览与搜索；
  - 明确隔离正在桌面端活跃写入的会话，仅标示状态、不实时镜像。
- **对应需求**：`FR-EXT-01`、`FR-EXT-03`。
- **对应画板**：集成于 `主工作台.png` 左侧会话列表与全局搜索。
- **验收门禁（M1 总门禁）**：在 iPhone 上针对 Codex、Claude Code、Factory Droid、Antigravity 四个平台各完成一次完整“新建任务 → 审批 → 审 diff（含行内评论修改）→ 合并”闭环，且完成一次模拟额度耗尽一键切换与外部会话只读检索。

---

### 阶段三：M2 GitHub 深度集成与会话接管（`S13`–`S15`）

> 阶段目标：打通桌面会话一键接管与 GitHub 仓库/Issue/PR/Review 全闭环，手机可独立完成从 Issue 到合入 PR 的完整交付。

### S13 外部历史会话一键接管（可与 `S14` 并行）
- **涉及模块**：`host/`、`apps/cloud/`、`apps/web/`
- **核心交付**：
  - 接管前检测对应桌面/终端 CLI 进程是否仍持有活跃会话锁并提示防冲突；
  - 点击“一键接管”调用各平台原生恢复接口（Codex `thread/resume`、Claude `--resume <uuid>`、Droid / Antigravity ACP `session/load`）转为平台托管会话继续对话。
- **对应需求**：`FR-EXT-02`。
- **对应画板**：集成于 `主工作台.png` / `会话线程.png` 顶部“接管会话”操作条。
- **验收门禁**：白天在电脑本地终端跑完一轮 Codex / Claude 会话并退出后，在手机 PWA 中找到该历史会话点击接管并成功续聊改代码。

### S14 GitHub 仓库浏览、托管 Clone 与一键建 PR（可与 `S13` 并行）
- **涉及模块**：`host/internal/github/`、`apps/cloud/`、`apps/web/`
- **核心交付**：
  - Host 优先复用已登录 `gh` CLI 凭据，支持 Fine-grained PAT 备选；
  - Web 端浏览用户有权限的 GitHub 仓库列表，选择目标主机自动 `git clone` 至托管目录（Windows `E:/githome`、Mac `/Users/gordon/githome/`，D32）并自动注册项目；
  - 任务完成页支持一键推送分支并创建 PR，PR 标题与描述由 agent 依据任务目标与实际 diff 自动草拟，用户可编辑后提交。
- **对应需求**：`FR-GH-01`、`FR-GH-02`、`FR-GH-03`。
- **对应画板**：集成于 `Diff 审查.png` / `单文件 Diff.png` 顶部与底部“推送并创建 PR”流及项目创建弹窗。
- **验收门禁**：在手机端选择一个未在本地的 GitHub 仓库 → 自动 clone 到目标主机 → 完成一次小改动 → 一键推送并成功生成带规范描述的 PR。

### S15 GitHub Issue 转任务与 PR Review 评论修复闭环（M2 收官）
- **涉及模块**：`host/internal/github/`、`apps/cloud/`、`apps/web/`
- **核心交付**：
  - 拉取并展示项目 GitHub Issue 列表，一键携带标题、正文与评论上下文创建任务或触发工作流；
  - 拉取指定 PR 下的 review 评论列表，支持勾选单条/全部评论创建修复任务，在对应分支 worktree 中逐条修复并回推更新 PR。
- **对应需求**：`FR-GH-04`、`FR-GH-05`。
- **对应画板**：集成于项目详情与 `新建任务.png` 的 GitHub Issue / PR 评论来源选择器。
- **验收门禁（M2 总门禁）**：全程仅用 iPhone 完成“浏览 Issue → 一键建任务 → 修改并一键建 PR → 对 PR 提 review 评论 → 一键建修复任务并回推更新”完整闭环。

---

### 阶段四：M3 确定性多 Agent 协作、生图与自动化（`S16`–`S19`）

> 阶段目标：让多个 AI 平台按确定性规则有序配合（流水线、交叉审查、自动切换、Codex 内置生图传给下游实施、定时任务与用量面板）。

### S16 三层上下文共享、交叉审查与手动交接
- **涉及模块**：`host/internal/context/`、`apps/cloud/`、`apps/web/`
- **核心交付**：
  - 完善 `.agents/task/{plan.md,review.md,handoff.md}` 产物登记与提示词变量注入解析；
  - 固化标准交接摘要模板与一键“手动交接”入口；
  - 实现一键“交叉审查”：针对当前任务 diff 选定另一执行器独立审查写入 `review.md`，并支持一键回传原执行器修复；
  - 实现以仓库根目录 `AGENTS.md` 为唯一事实来源的规则文件同步工具（自动生成/更新 `CLAUDE.md` 等，写入前展示变更 diff 供用户确认）。
- **对应需求**：`FR-CTX-01`–`FR-CTX-04`、`FR-ORC-03`、`FR-ORC-04`。
- **对应画板**：集成于 `主工作台.png` 右栏产物页签与 `Diff 审查.png` 操作栏。
- **验收门禁**：修改 `AGENTS.md` 后点击同步并确认 diff 落盘至 `CLAUDE.md`；对一个任务执行“交叉审查 → 一键回传修复”与“手动交接”全通。

### S17 工作流循环引擎、额度自动切换与共享额度保护
- **涉及模块**：`apps/cloud/src/engine/workflow/`、`apps/web/`
- **核心交付**：
  - 数据库表 `workflows`、`workflow_runs`、`step_runs`；实现有序步骤状态机（配置执行器、权限档位、模板变量、输入/输出产物、可选人工审批关卡、失败策略）；
  - 内置“规划 → 实现 → 审查 → 修复”循环工作流模板（默认循环次数不限 `D34`，审查通过即停）；
  - 实现任务/工作流级开关的**自动额度切换**（按 `FR-QUO-04` 排序）、首选执行器额度重置后的**安全点切回**（仅在步骤结束点切回），以及同一订阅被多角色共用时的**共享额度保护**（预警时优先对低优先级角色降频或降级模型）。
- **对应需求**：`FR-ORC-01`、`FR-ORC-02`、`FR-ORC-05`、`FR-QUO-05`、`FR-QUO-06`、`FR-QUO-07`。
- **对应画板**：`桌面 Web/深色/团队模板与工作流.png`（右侧横向循环流程编辑器部分）。
- **验收门禁**：端到端跑通内置“Claude 规划 → Codex 实现 → Droid 审查 → Codex 修复”循环模板；开启自动切换并模拟限流后自动携带交接摘要切换执行器，额度恢复后在步骤安全点切回。

### S18 Codex 内置图像能力工具与多模态产物链路（可与 `S19` 并行）
- **涉及模块**：`host/internal/adapters/codex/`、`apps/cloud/src/mcp/`、`apps/web/`
- **核心交付**：
  - 平台暴露标准化图像能力工具 `generate_image(prompt, refs[], size, n)` 与 `edit_image(image, prompt, mask?)`（MCP 工具 + Web UI 手动触发入口，D27）；
  - 由平台在任务 worktree 调度专用设计者 Codex 会话，解析 `ImageGenerationThreadItem.savedPath` 复制产出至 `.agents/task/assets/` 并登记 `image` 产物，同时解析 `failure.usageLimitExceeded` + `resetsAt` 联动额度监控，无额外 API Key，默认不限张数（可按任务配置上限，`D34`）；
  - 实现 Web/移动端设计稿网格与全屏大图预览（标记“采用 / 重新生成”）；
  - 实现下游多模态产物自动传递（Antigravity / Droid 通过 ACP `image` content block 读取，Claude Code / Codex 通过原生多模态路径传入）。
- **对应需求**：`FR-CAP-01`–`FR-CAP-05`。
- **对应画板**：`iOS PWA/深色/设计稿网格.png`、`iOS PWA/深色/设计稿全屏预览.png`、`主工作台.png` 右栏产物页签。
- **验收门禁**：调用 `generate_image` 生成设计稿并在 iPhone 预览标记采用 → 下游 Antigravity 实施会话成功读取设计稿并完成对应页面实现。

### S19 Cron 定时自动化与用量统计面板（可与 `S18` 并行，M3 收官）
- **涉及模块**：`apps/cloud/src/scheduler/`、`apps/web/`
- **核心交付**：
  - 数据库表 `schedules`、`usage_records`；实现云端 cron 定时调度器，支持绑定单任务或工作流模板、记录触发历史、以及目标主机离线时自动入离线队列（可配补跑或跳过过期）；
  - 实现用量统计面板，汇总各适配器上报的输入/输出 token、限流次数、会话数与生图次数，按 Harness / 项目 / 日期筛选展示并与 6.17 额度面板联动，清晰注明尽力统计说明。
- **对应需求**：`FR-SCH-01`、`FR-SCH-02`、`FR-USG-01`、`FR-USG-02`。
- **对应画板**：集成于 `额度面板.png` 扩展统计区及左侧“自动化”页。
- **验收门禁（M3 总门禁）**：配置 1 分钟测试 cron 在主机在线与离线两种状态下均按预期触发/排队；用量面板准确呈现各平台 token 与限流记录；工作流循环与自动切换全通。

---

### 阶段五：M4 自主协作、角色团队与持续监督——完整 MVP 收官（`S20`–`S22`）

> 阶段目标：上线七列任务看板、角色与团队模板、平台编排 MCP Server（经理 agent）与持续监督者，完整达成第 14 节双核心场景与全部 MVP 验收标准。

### S20 七列并行任务看板、角色体系与团队模板
- **涉及模块**：`apps/cloud/`、`apps/web/`
- **核心交付**：
  - 数据库表 `roles`、`team_templates`；内置 5 大标准角色（编排者、设计者、实施者、审查者、监督者）并支持自定义角色，支持绑定执行器/能力工具与备选链；允许同一 Harness 在同一任务承担多个独立会话角色（如 Claude 同任编排者与监督者）；
  - 支持保存与复用团队模板（预置场景 2 模板：“Claude 编排 + Codex 生图设计 + Antigravity 实施 + Claude 审查/监督”），工作流步骤可引用角色代替写死执行器；
  - 实现 7 列任务看板（`待办 / 计划待确认 / 进行中 / 待审批 / 待审查 / 完成 / 失败`），大任务子任务按独立 worktree 并行推进，支持按主机/项目可选开启并发上限（默认不限，D34）。
- **对应需求**：`FR-ORC-06`、`FR-ORC-07`、`FR-ROLE-01`、`FR-ROLE-02`、`FR-ROLE-04`、`FR-ROLE-05`。
- **对应画板**：`桌面 Web/深色/任务看板.png`、`桌面 Web/深色/团队模板与工作流.png`。
- **验收门禁**：选用预置团队模板新建任务，看板正确展示 7 列流转与并行子任务 worktree 状态。

### S21 平台编排 MCP Server、经理计划确认与无状态事件唤醒
- **涉及模块**：`apps/cloud/src/mcp/`、`host/`、`apps/web/`
- **核心交付**：
  - 平台 MCP Server 完整暴露 8 个编排工具：`list_agents`、`list_hosts`、`create_task`、`dispatch(role=...)`、`wait_result`、`get_diff`、`get_artifact`、`ask_human`（叠加 `S18` 的 `generate_image`/`edit_image`），任意支持 MCP 的 agent 均可担任经理（默认 Claude Code）；
  - `dispatch(role=...)` 结合实时额度解析执行器并**立即返回任务 ID**（非阻塞），子任务完成/失败/需决策时平台通过无状态 `resume` / `session/load` 唤醒编排者并注入事件消息（D28 / D39）；
  - 经理拆解的子任务计划一律先进入“计划待确认”并推送 iPhone，用户在桌面/手机端审核、编辑目标/指派角色/依赖关系并点击“确认并派发”后才执行（D7）。
- **对应需求**：`FR-ORC-08`、`FR-ORC-09`、`FR-ORC-10`、`FR-ROLE-03`。
- **对应画板**：`桌面 Web/深色/经理计划确认.png`、`iOS PWA/深色/计划确认.png`。
- **验收门禁**：经理 agent 拆解出 `>= 3` 个子任务，经 iPhone 编辑确认后在独立 worktree 并行推进，子任务完成后成功无状态唤醒编排者汇总结果。

### S22 监督者引擎与全场景 E2E 联调收官（MVP 达成）
- **涉及模块**：`apps/cloud/src/engine/supervisor/`、`apps/web/`
- **核心交付**：
  - 数据库表 `supervisor_policies`；实现逻辑挂载在任务上的只读监督者会话（无状态按事件/定时 `resume` 唤醒，不常驻进程，D39）；
  - 实现三类触发器：事件驱动（步骤完成、审批、错误重试、执行器切换）+ 定时轮询（默认 15 分钟，仅在有新进展时）+ 卡住检测（默认 20 分钟无进展，D35）；
  - 构建精简进度摘要生成器（目标、计划、子任务态、近期关键事件、diff 统计、额度态，不灌全量日志），向监督者暴露 5 个 MCP 工具：`post_note`、`request_changes`、`pause_task`、`escalate`、`approve_milestone`（高影响动作可配需用户确认），持续沉淀 `.agents/task/supervisor.md`；
  - 实现任务时间线与监督者视图，并与 `FR-QUO-07` 共享额度保护联动（Claude 订阅预警时优先对监督者降频）。
- **对应需求**：`FR-SUP-01`–`FR-SUP-05`。
- **对应画板**：`桌面 Web/深色/任务时间线.png`。
- **验收门禁（M4 / 完整 MVP 总门禁）**：端到端完整跑通 [requirements.md](file:///Users/gordon/githome/CC-AGENT/docs/requirements.md) 第 14 节 **场景 1**（Claude Opus 5.5 耗尽 → 一键/自动切至 Droid / Antigravity Opus 5.5）与 **场景 2**（Claude 编排 → 确认计划 → Codex 出设计稿采用 → Antigravity 读图实施 → Claude 监督者巡检与纠偏 → 独立审查修复 → 手机审 diff 建 PR）。

---

## 5. 执行节奏与协作建议

1. **串行打地基阶段（`S01` → `S08`）**：强依赖关系，建议严格按序单线推进，每个切片单独跑通单测并提交；到 `S08` 结束时你已经能用 iPhone 日常控制 Codex。
2. **并行加速窗口（适合使用子 Agent 或 `/teamwork`）**：
   - **窗口 A**：`S06` 完成后，`S09`（Claude Code 适配器）与 `S10`（共享 ACP 内核 + Droid + Antigravity）完全解耦，可双线并行；
   - **窗口 B**：`S12` 完成后，`S13`（外部会话接管）与 `S14`（GitHub Clone/PR）可并行；
   - **窗口 C**：`S17` 完成后，`S18`（Codex 生图与多模态）与 `S19`（Cron 自动化与用量面板）可并行。
3. **跨机实测节点**：
   - `S03`/`S04`（M0 结束）在 **海外 VPS + Windows PC + Mac + iPhone** 做首次四端真实联调；
   - `S10`/`S11`（M1 尾声）在已登录订阅的 **Windows PC** 上实测四大平台全套审批、额度切换与服务自启；
   - `S18` 在已登录 Plus/Pro 订阅的 **Windows PC** 上完成 Codex 实机 `ImageGenerationThreadItem` 闭环。
4. **单切片交付闭环规范**：每个切片遵循 `协议/Schema 更新 → 后端/Host 实现 + 单测 → 前端按画板还原 → 端到端门禁验证 → 敏感信息零泄露检查 → 小步 git commit`。
