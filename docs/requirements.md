# CC-AGENT 需求文档 v1.5

- **文档版本**：v1.5
- **创建日期**：2026-12-07
- **文档状态**：需求已对齐定稿并完成 Spike 实测架构回写（Q1–Q21、D1–D39），可正式启动 M0
- **变更记录**：
  - v1.1（2026-12-07）新增执行器三元组与等价模型组、额度监控与一键切换、角色/团队模板、监督者、能力工具（图片生成）、编排者事件驱动唤醒；新增第 14 节场景走查。
  - v1.2（2026-12-07）图片生成改为仅经 Codex 会话（ChatGPT 订阅）内置能力完成，移除 OpenAI API Key 渠道；撤销 D27 对 D13 的修订。
  - v1.3（2026-12-07）确认第 13 节配置：海外 VPS、iOS 主力、正式名称 CC-AGENT、默认 clone 目录、默认备选链（`gpt-6.2-sol` xhigh → `gemini4-carbon` high）、经理 agent 默认无预算上限。
  - v1.4（2026-12-07）用户确认 Mac clone 目录 `/Users/gordon/githome/` 与额度预警 80% / 监督 15 分钟 / 卡住 20 分钟默认值；需求定稿。
  - v1.5（2026-12-07）回写 Spike 1–14 实测结论（详见 [spike-report.md](file:///Users/gordon/githome/CC-AGENT/docs/spike-report.md)）：移除 Antigravity Python sidecar（改由 Go Host 原生驱动 `agy acp --stdio` 并与 Factory Droid 共用 ACP 内核）、将 `opus-5.5` 等价模型组扩展为 Claude Code / Droid / Antigravity 三家互通、固化 `gemini4-carbon` → `gemini-4-carbon` 别名归一化与备选链解析事实、明确长会话采用按事件无状态 `resume` 唤醒及 Windows 服务以登录用户运行。
- **作者**：用户 + AI

---

## 1. 背景与目标

用户日常主要在 Windows PC（另有一台 Mac 机器）上使用 Claude Code、Codex、Antigravity、Factory Droid 等 AI coding agent，代码仓库主要托管在本地磁盘与 GitHub。当前各工具分散在各自的桌面端或命令行中，移动端远程操控困难，跨平台协作依赖手动复制粘贴。

本项目的核心目标如下：

1. **统一远程控制**：构建一套私人定制的 Web 控制台（兼容移动端 PWA），无论在桌面端还是外出用手机，都能稳定控制 Windows PC 与 Mac 上的各类 AI coding agent。
2. **多 Agent 聚合编排与协作**：在同一平台上聚合多个 AI 工具，围绕统一的 worktree 任务模型，实现流水线编排、交叉审查、上下文交接、额度自动切换、任务看板与经理 agent 自主调度。
3. **产品参考**：
   - **Codex desktop（UI 主参考）**：用户使用最多、最熟悉的界面形态，作为桌面端交互与信息架构的主基线。
   - **t3code**：参考其将 CLI agent 封装为 Web GUI 的结构化事件流与对话交互思路。
   - **Orca**：参考其基于 git worktree 的多 agent 并行隔离与任务管理模式。

---

## 2. 用户与典型场景

本系统面向**单用户（仅用户本人）**设计，不考虑多租户与团队协作复杂度，优先保证个人远程操控的效率与安全性。

### 典型使用场景

- **S1 外出接管桌面会话**：白天在 Windows PC 上直接用 Codex desktop 或终端 `claude` 推进任务，出门后在手机 PWA 中看到导入的历史会话，一键“接管”转为平台托管会话继续对话。
- **S2 移动端远程派单与交付**：在手机上新建任务，PC 端自动创建独立 git worktree 与分支并启动指定 agent；高危命令触发审批后手机收到 Web Push，点开一键批准；完成后在手机审阅 diff、加行内评论发回修改，最终一键推分支并创建 GitHub PR。
- **S3 多 Agent 流水线协作**：启动内置流水线模板，由 Claude Code 产出方案（`plan.md`）→ Codex 完成编码实现 → Factory Droid 进行代码审查（`review.md`）→ Codex 依据审查意见修复，循环直至审查通过。
- **S4 交叉审查**：某 agent 完成改动后，一键指定另一个 agent 对当前任务 diff 进行独立审查，并将结果写入 `review.md`，支持一键发回原 agent 修复。
- **S5 额度耗尽自动切换**：订阅账号触发限流或额度耗尽时，平台自动按项目预设的备选顺序切换到下一个可用 agent，并附带结构化交接摘要继续推进，同时推送通知提醒用户。
- **S6 经理 Agent 拆解与看板并行**：将复杂需求交给“经理 agent”（默认 Claude Code，可切换），经理通过平台 MCP 工具拆解子任务并提交计划；用户在手机上审阅、编辑并确认计划后，各子任务在看板中按并发上限于独立 worktree 并行执行。
- **S7 GitHub 联动**：从 GitHub Issue 一键创建任务或触发工作流；针对 PR 中的 review 评论一键生成修复任务。
- **S8 定时自动化（Automations）**：配置 cron 定时任务（如每天早上 9:00 自动检查并处理新 Issue），由云端控制面定时触发，若主机离线则自动排队等待上线执行。

---

## 3. 术语表

| 术语 | 英文/简称 | 定义 |
|---|---|---|
| 主机 | Host | 运行在 Windows PC 或 Mac 上的 Go 守护进程（Host Agent），负责进程托管、适配器桥接、git/worktree 操作与本地安全拦截。 |
| 控制面 | Cloud Control Plane | 部署在用户自有 VPS 上的云端核心服务，负责持久化状态、Web 接入、编排调度、Push 推送与离线排队。 |
| Web 客户端 | PWA | 响应式前端应用，桌面端提供类 Codex desktop 工作台，移动端支持添加到主屏幕与 Web Push。 |
| 适配器 | Adapter | 封装单一 AI 平台接入协议的模块，将底层 CLI / SDK / PTY 行为规范化为统一接口与事件流。 |
| 项目 | Project | 绑定到某台具体主机上的一个本地 git 仓库路径（可由已有本地目录导入，或从 GitHub clone 创建）。 |
| 任务 | Task | 平台的核心工作单元，默认绑定一个独立 git worktree 与分支（`agent/<task-id>`），也可切换为主目录模式。 |
| 会话 | Session | 某一个 AI agent 在任务或项目中进行的一次持续对话与执行上下文。 |
| 工作流 | Workflow | 由有序步骤组成的协作模板，定义多 agent 的串行/循环配合方式。 |
| 步骤 | Step | 工作流中的单个执行节点，指定目标 agent、模型、权限档位、提示词模板、输入产物与可选人工审批点。 |
| 产物 | Artifact | 存放在任务共享产物目录（`.agents/task/`）中的结构化文件，如 `plan.md`、`review.md`、`handoff.md`。 |
| 交接 | Handoff | 将当前任务目标、已完成工作、剩余事项、关键文件与注意事项整理为结构化摘要并传递给下一个 agent 的过程。 |
| 审批 | Approval | agent 请求执行超出当前权限档位或命中高危规则的操作时，挂起执行并等待用户显式允许或拒绝的交互。 |
| 经理 Agent | Manager | 接入平台 MCP Server、具备拆解需求并向其他 agent 派发子任务能力的调度型 agent。 |
| 权限档位 | Permission Level | 平台定义的四档统一权限策略（只读、写操作需审批、worktree 内自动、完全放开），由适配器映射到各平台原生机制。 |
| Harness | Harness | 承载模型的 agent 工具本身（Claude Code / Codex / Factory Droid / Antigravity）。 |
| 执行器 | Executor | Harness × 模型 × 账号 的三元组，是任务、步骤、角色实际绑定的执行单元。 |
| 等价模型组 | Model Group | 跨 Harness 的同一底层模型集合，如 `opus-5.5` 组同时包含 Claude Code·Opus 5.5、Droid·`claude-opus-5-5` 与 Antigravity·`claude-opus-5-5-high`。 |
| 额度状态 | Quota State | 按（主机、Harness、账号、模型）维护的正常 / 预警 / 耗尽 / 未知状态及重置时间。 |
| 角色 | Role | 任务中的职责槽位（编排者、设计者、实施者、审查者、监督者，可自定义），绑定执行器或能力工具及备选列表。 |
| 团队模板 | Team Template | 可复用的角色绑定组合，供新建任务时快速选用。 |
| 监督者 | Supervisor | 长期挂在任务上、默认只读、持续跟踪进度与计划偏离的角色会话。 |
| 能力工具 | Capability Tool | 非 coding agent 的单一能力（首个为图片生成），经平台 MCP Server 暴露调用。 |

---

## 4. 总体架构

### 4.1 架构拓扑

系统采用**云端厚控制面 + 主机出站连接**拓扑：

- **无入站暴露**：Windows PC 与 Mac 上的 Host Agent 仅主动向云端控制面发起出站 WSS 长连接，本地主机不开放任何公网入站端口，无需配置内网穿透或端口映射。
- **单一接入点**：桌面与移动端浏览器仅连接云端控制面（经 Cloudflare 域名代理），不与主机直连。
- **部署形态**：云端控制面以 Docker Compose 部署在用户自有 VPS 上（Node 控制面服务 + Postgres + Caddy 或由 Cloudflare 代理 HTTPS），域名托管在 Cloudflare（需开启 WebSocket 代理，实测采用 30s Ping / 10s Pong 心跳保活，远低于 Cloudflare 100s 空闲断连阈值）。

### 4.2 职责边界

- **云端控制面（厚控制面）职责**：
  - 用户身份认证（Passkey / TOTP）与设备令牌管理；
  - 主机、项目、任务、工作流、看板等元数据与编排状态机持久化；
  - 会话事件流持久化（消息、思考过程、工具调用、审批记录、diff 摘要、用量与审计日志），确保主机离线时仍可浏览历史、检索与排队新任务；
  - Web Push 通知派发、cron 定时任务调度、离线任务队列管理、GitHub 交互协同与平台 MCP Server 暴露。
- **主机端（Host Agent）职责**：
  - 以系统服务形态常驻运行，拉起并监管各类 AI CLI 与 PTY 终端进程；
  - 执行 git / worktree 创建、diff 计算、分支合并与推送、本地文件只读读取；
  - 适配器协议双向转换、本地权限与高危命令拦截、系统防休眠控制、本地外部会话扫描导入；
  - **数据与凭据留本地**：完整代码仓库以及各 AI 平台的登录态/凭据仅留在主机本地，绝不上传至云端存储。

### 4.3 系统架构图

```mermaid
flowchart LR
    subgraph Client["客户端（PWA）"]
        WebDesktop["桌面浏览器（类 Codex desktop）"]
        WebMobile["手机浏览器 / PWA（收件箱与审批）"]
    end

    CF["Cloudflare（DNS / TLS / WebSocket 代理 / 可选 Access）"]

    subgraph Cloud["VPS 云端厚控制面（Docker Compose）"]
        API["Node 控制面服务（API / WSS / 编排引擎 / MCP / 调度）"]
        DB["Postgres（元数据 / 事件流 / 审计日志）"]
        Push["Web Push 推送服务"]
        API <--> DB
        API --> Push
    end

    subgraph WinHost["Windows PC Host（Go 系统服务）"]
        WinDaemon["Host Agent（ConPTY / worktree / 权限拦截）"]
        WinCodex["Codex（codex app-server）"]
        WinClaude["Claude Code（stream-json）"]
        WinDroid["Factory Droid（ACP / stream-jsonrpc）"]
        WinAGY["Antigravity（agy acp --stdio）"]
        WinPTY["PTY 兜底终端"]
        WinDaemon --> WinCodex
        WinDaemon --> WinClaude
        WinDaemon --> WinDroid
        WinDaemon --> WinAGY
        WinDaemon --> WinPTY
    end

    subgraph MacHost["Mac Host（Go launchd 服务）"]
        MacDaemon["Host Agent（Unix PTY / worktree / 权限拦截）"]
        MacCLIs["本地 AI CLI 适配器与 PTY"]
        MacDaemon --> MacCLIs
    end

    WebDesktop -->|"HTTPS / WSS"| CF
    WebMobile -->|"HTTPS / WSS"| CF
    CF -->|"HTTPS / WSS"| API
    Push -.->|"Web Push"| WebMobile
    WinDaemon -->|"出站 WSS（无入站端口）"| CF
    MacDaemon -->|"出站 WSS（无入站端口）"| CF
```

---

## 5. 决策记录

以下决策均已在访谈阶段（Q1–Q21）、场景评审（D22–D28）、配置确认（D29–D35）及 Spike 实测回写（D36–D39）中与用户逐项确认，作为后续架构与实现基线：

| 编号 | 决策结论 | 来源与备注 |
|---|---|---|
| D1 | 采用“云端控制面 + PC/Mac 主机出站连接”拓扑 | Q1；避免内网暴露，天然支持多主机与离线排队 |
| D2 | 采用厚控制面：云端持久化会话事件流与编排状态，代码仓库与 AI 凭据留在主机 | Q2；主机离线可看历史与排队 |
| D3 | 云端部署于自有 VPS（Docker Compose + Postgres），域名托管并套用 Cloudflare | Q3；需开启 Cloudflare WebSocket 支持 |
| D4 | AI 平台采用“结构化接入为主 + PTY 终端兜底”策略 | Q4；结构化支撑移动端体验与编排，PTY 覆盖通用交互 |
| D5 | MVP 阶段四个平台全部实现结构化深度接入：Codex、Claude Code、Factory Droid、Antigravity | Q5；按 Codex → Claude Code → Droid → Antigravity 顺序推进 |
| D6 | MVP 协作模式涵盖：流水线、交叉审查、手动交接、经理 agent、额度/故障自动切换、任务看板 | Q6；best-of-N 并行竞赛不纳入 MVP |
| D7 | 经理 agent 通过平台提供的 MCP Server 实现，任意 agent 可担任（默认 Claude Code），子任务计划须经用户确认后执行 | Q7；看板、经理、流水线共用任务模型 |
| D8 | 每任务默认独立 git worktree + 分支，流水线各步串行共享同一 worktree，可按需切换“主目录模式” | Q8；兼顾并行安全与快速小改动 |
| D9 | GitHub 集成涵盖：浏览并 clone 仓库、一键推分支建 PR、从 Issue 创建任务、从 PR 评论创建修复任务 | Q9；Webhook 自动触发与 CI 失败修复后置 |
| D10 | 平台定义四档统一权限，默认“worktree 内自动”，高危操作需审批并推送手机，超时不自动通过 | Q10；审批超时仅挂起任务 |
| D11 | 移动端仅做 PWA + Web Push，不做原生 App，不接入 IM 通知通道 | Q11；iOS 需添加到主屏幕启用推送 |
| D12 | 单用户体系：Passkey（主登录）+ TOTP（备用）；主机用一次性配对码换可吊销设备令牌；支持可选前置 Cloudflare Access | Q12；远程代码执行入口安全第一 |
| D13 | 复用主机上各 CLI 已登录状态（订阅为主），平台不存 AI 凭据；用量面板尽力而为 | Q13；以限流/额度错误事件触发切换 |
| D14 | 跨 agent 上下文共享采用三层机制：任务产物目录 + 结构化交接摘要 + `AGENTS.md` 单一来源自动同步 | Q14；长期记忆库后置 |
| D15 | UI 形态主参考 Codex desktop，移动端采用同源组件单栏布局与待办收件箱 | Q15；贴合用户日常最高频工具习惯 |
| D16 | 技术栈：Web 与云端用 TypeScript，Host Agent 为纯 Go 单文件（移除 Python sidecar，Antigravity 直接对接 `agy acp --stdio`） | Q16；已由 D36 根据 Spike 1 实测简化 |
| D17 | 主机常驻自启、崩溃自动拉起、重启自动恢复可恢复会话、硬拦截 agent 发出的关机/重启命令、运行中防休眠、支持离线排队 | Q17；保障主机高可用在线，不干预系统自身更新重启 |
| D18 | MVP 支持 Windows 与 Mac 双主机对等接入；单任务绑定单一主机，跨主机流水线放 P2 | Q18；Go Host 跨平台原生支持 |
| D19 | 按 M0→M4 分阶段交付，M1 完成即可日常使用，M4 完成即 MVP 达成 | Q19；渐进验证与可用优先 |
| D20 | 纳入只读文件浏览、diff 行内评论回传 agent、定时任务（Automations）、移动端语音输入 | Q20；在线编辑器、云端 agent、端口预览均后置 |
| D21 | 外部桌面/终端会话采用“只读导入 + 一键接管（resume）”，不做运行中会话的实时镜像 | Q21；避免双端并发写冲突 |
| D22 | 任务/步骤/角色绑定“执行器”（Harness × 模型 × 账号）；主机上报模型目录；控制面维护可编辑的等价模型组 | 场景 1 |
| D23 | 额度监控：被动事件 + 主动查询；切换目标排序“同等价模型组的其他 Harness 优先 → 项目备选链”；默认“通知 + 一键切换”，自动切换按任务开启；额度重置后可在安全点切回 | 场景 1 |
| D24 | 一键切换（任意时刻手动跨执行器切换，同一 worktree 延续）提前到 M1；自动切换仍在 M3 | 场景 1 |
| D25 | 引入角色与团队模板，编排者按角色派发，平台结合额度解析到具体执行器 | 场景 2 |
| D26 | 新增监督者角色：事件/定时/卡住检测触发，读平台进度摘要，只读，可提意见/暂停/上报 | 场景 2 |
| D27 | 新增能力工具 `generate_image` / `edit_image`：由平台调度一个 Codex 会话（ChatGPT 订阅）调用其内置 GPT Image 图片生成能力完成，不使用任何 image API Key；D13“平台不存 AI 凭据”保持不变 | 场景 2；用户确认 Codex 会话可自动调用生图 |
| D28 | 编排者事件驱动唤醒：`dispatch` 立即返回，子任务事件注入编排者会话唤醒，避免长阻塞 | 场景 2 |
| D29 | VPS 部署在海外区域 | 待定问题确认；GitHub、各 AI API 与 Apple Web Push 可直连 |
| D30 | 主力手机为 iOS：PWA 推送以 iOS Safari 16.4+ “添加到主屏幕”模式为首要测试目标 | 待定问题确认 |
| D31 | 项目正式名称 CC-AGENT | 待定问题确认 |
| D32 | 默认托管 clone 目录：Windows `E:/githome`，Mac `/Users/gordon/githome/`（已确认）；可在设置中修改 | 待定问题确认 |
| D33 | 默认备选链按“模型 + 推理强度”定义：`gpt-6.2-sol`（xhigh）→ `gemini4-carbon`（high），与 Harness 无关、按额度解析（默认偏好 GPT 系优先 Codex、Gemini 系优先 Antigravity，亦可解析到 Droid 等其他提供该模型的 Harness）；同模型跨 Harness 优先 | 待定问题确认 |
| D34 | 经理 agent 及编排默认不设预算/安全上限（子任务数、循环次数、token、图片数、并发数均不限，保留为可选配置）；计划确认环节保留（D7） | 待定问题确认 |
| D35 | 默认阈值：额度预警 80%、监督者定时检查 15 分钟、卡住检测 20 分钟（均可配置） | 待定问题确认 |
| D36 | 移除 Antigravity Python sidecar：Go Host 直接驱动 `agy acp --stdio`（标准 ACP JSON-RPC 2.0），并与 Factory Droid（`droid exec --output-format acp` + `stream-jsonrpc` 模型枚举）共用同一套 Go ACP 客户端内核，实现纯 Go 单文件零 Python 依赖 | Spike 1 & 2 实测回写（修订 D16） |
| D37 | `opus-5.5` 等价模型组扩展为三家 Harness 互通：`Claude Code·opus` ↔ `Factory Droid·claude-opus-5-5` ↔ `Antigravity·claude-opus-5-5-high` | Spike 10 & 14 实测回写 |
| D38 | 固化模型别名归一化与额度采集事实：逻辑模型 `gemini4-carbon`（`high`）由适配器自动映射为 `gemini-4-carbon-high`（ACP）或 `--model gemini-4-carbon --effort high`（CLI）；默认备选链中 `gpt-6.2-sol` 当前由 Codex 提供、`gemini-4-carbon` 当前由 Antigravity 提供；额度 80% 主动预警由 Codex `account/rateLimits/read` 原生精确提供，其余平台以被动限流事件 + 本地统计为主 | Spike 9 & 14 实测回写 |
| D39 | 编排者与监督者长会话统一采用“按事件无状态 `resume` 唤醒”模式（Codex `thread/resume`、Claude `--resume`、Droid/Antigravity ACP `session/load`），不维持长时常驻空闲子进程；Windows 服务默认以当前登录用户账号（`.\<User>`）运行以直接复用 `%USERPROFILE%` 下全部 CLI 凭据与代理配置 | Spike 6、8 & 13 实测回写 |

---

## 6. 功能需求

每条功能需求均附带唯一编号与所属里程碑标签（`[M0]`–`[M4]`）。

### 6.1 主机与连接

- **FR-HOST-01 `[M0]`**：Host Agent 编译为 Go 单文件可执行程序，在 Windows 上注册为系统服务（`x/sys/windows/svc`），在 macOS 上通过 `launchd` 托管，支持开机自启及进程异常崩溃后的自动拉起。Windows 服务默认配置以当前登录用户账号（`.\<User>`）运行，直接继承 `%USERPROFILE%` 下各 CLI 登录态与用户代理配置（D39）。
- **FR-HOST-02 `[M0]`**：支持主机安全配对流程：用户在云端控制面生成带有效期的一次性配对码，Host Agent 启动配对后换取长期设备令牌并本地持久化存储。
- **FR-HOST-03 `[M0]`**：Host Agent 仅主动向云端控制面建立出站 WSS 长连接；断线后执行指数退避自动重连；所有上行事件携带递增序号，支持断线期间本地缓冲与重连后断点续传。
- **FR-HOST-04 `[M1]`**：Host Agent 或宿主机重启上线后，自动检查此前处于运行态的托管会话，调用对应 CLI 的 `resume` 能力自动恢复可恢复的会话；无法恢复的会话自动标记为“已中断”并通知用户。
- **FR-HOST-05 `[M1]`**：当主机存在任意运行中的任务或会话时，Host Agent 自动阻止操作系统进入睡眠（Windows 调用 `SetThreadExecutionState`，macOS 使用 `caffeinate` 或 IOKit 电源断言）；所有任务结束并经过可配置的空闲缓冲时间（如 N 分钟）后自动释放。
- **FR-HOST-06 `[M1]`**：Host Agent 实施不可覆盖的硬性安全拦截规则，拒绝任何由 agent 发起的系统关机、重启、休眠或注销类命令（如 `shutdown`、`Restart-Computer`、`Stop-Computer`、`reboot`、`halt`、`poweroff` 等），以保持主机在线；该规则不干扰操作系统自身的系统级更新与重启。
- **FR-HOST-07 `[M0]`**：Host Agent 定期向控制面上报健康心跳与运行状态，包括在线状态、操作系统信息、已检测到的各 AI CLI 版本与登录可用状态、主机基础资源占用（CPU/内存/磁盘）及当前活跃会话数。
- **FR-HOST-08 `[M0]`**：控制面与 Web 端支持多主机（Windows 与 Mac 对等）注册、状态展示、别名管理及新建项目/任务时的目标主机选择。

### 6.2 认证与安全

- **FR-SEC-01 `[M0]`**：系统采用单用户强认证机制，支持 Passkey（WebAuthn，兼容手机 Face ID / 指纹）作为主登录方式，并提供 TOTP 动态口令与一次性恢复码作为备用登录手段。
- **FR-SEC-02 `[M0]`**：Web 登录会话使用具备 `HttpOnly`、`Secure`、`SameSite` 属性的会话 Cookie，并对所有状态变更接口实施 CSRF 防护与速率限制。
- **FR-SEC-03 `[M0]`**：支持在 Web 控制台查看已配对主机设备令牌，并支持单台主机的令牌吊销与轮换，吊销后即时断开对应 WSS 连接。
- **FR-SEC-04 `[M0]`**：控制面记录完整不可篡改的审计日志，覆盖登录事件、主机配对/吊销、所有下发指令、审批结果、权限档位变更、高危命令拦截及 git 推送/合并操作。
- **FR-SEC-05 `[M0]`**：提供部署配置文档与认证适配说明，支持用户在域名层按需前置 Cloudflare Access（Zero Trust）作为额外访问防线。
- **FR-SEC-06 `[M0]`**：云端控制面严禁存储任何 AI 平台的账号凭据、API Key 或本地仓库的完整源码快照，仅保存必要的元数据与会话事件流中产生的代码片段及 diff 摘要。

### 6.3 AI 平台适配器

- **FR-ADP-01 `[M1]`**：主机端定义统一的 `Adapter` 接口，抽象 `start`、`resume`、`send`、`interrupt`、`approve`、`setModel`、`setPermission` 与 `events` 流，隔离各 AI 平台的协议差异。
- **FR-ADP-02 `[M1]`**：定义平台统一事件模型，所有结构化适配器必须将原始协议转换为标准事件类型：`message`、`reasoning`、`tool_call`、`tool_result`、`approval_request`、`file_change`（含 diff）、`usage`、`rate_limit`、`error`、`status`。
- **FR-ADP-03 `[M1]`**：实现 **Codex 适配器**（M1 首个交付），通过 stdio 对接 `codex app-server` 的 JSON-RPC 双向协议，支持流式输出、审批交互、会话恢复、模型与推理强度切换。
- **FR-ADP-04 `[M1]`**：实现 **Claude Code 适配器**（M1 第二个交付），在 Go 中直接对接 `claude` CLI 的 `-p --verbose --input-format stream-json --output-format stream-json --include-partial-messages --permission-prompt-tool stdio` 双向控制协议（捕获 `control_request` `can_use_tool`，允许时 `updatedInput` 原样保留原始入参），支持工具审批交互、流式输出与会话恢复。
- **FR-ADP-05 `[M1]`**：实现 **Factory Droid 适配器**（M1 第三个交付），以 `droid exec --output-format acp`（标准 ACP JSON-RPC 2.0，原生支持 `session/request_permission`、`session/load` 与多模态）为主控协议，辅以 `stream-jsonrpc`（`droid.list_models`、`droid.update_session_settings`）获取完整内置模型目录与动态调参，无需降级。
- **FR-ADP-06 `[M1]`**：实现 **Antigravity 适配器**（M1 第四个交付），由 Go Host 直接通过 stdio 对接 **`agy acp --stdio`**（标准 ACP JSON-RPC 2.0，与 Factory Droid 共用 Go ACP 客户端内核），原生支持完整模型枚举、`session/request_permission` 审批拦截、ACP `image` 块多模态读图、`session/load` 恢复与 `usage_update` 实时推送（保留 `agy -p --output-format stream-json` 作为轻量单步辅助），不再依赖 Python sidecar（D36）。
- **FR-ADP-07 `[M0]`**：实现 **PTY 兜底适配器**，Windows 基于 ConPTY、macOS 基于 Unix PTY 运行任意命令行工具，Web 端通过 `xterm.js` 提供完整交互终端，供无结构化协议工具或人工直接敲命令使用。
- **FR-ADP-08 `[M1]`**：各结构化适配器须在对应平台支持的前提下统一暴露以下控制与观测能力：模型选择、推理强度切换、任务实时中断（interrupt）、会话恢复（resume）、token 用量上报及限流/额度耗尽事件识别上报。

| 平台 | 接入协议与实现方式 | 交付顺序 |
|---|---|---|
| Codex | `codex app-server`（JSON-RPC 2.0 over stdio） | `[M1]` 第 1 个 |
| Claude Code | `claude` CLI `stream-json` + `--permission-prompt-tool stdio` 双向控制协议（Go 实现） | `[M1]` 第 2 个 |
| Factory Droid | `droid exec --output-format acp`（共用 Go ACP 内核）+ `stream-jsonrpc` 模型枚举 | `[M1]` 第 3 个 |
| Antigravity | `agy acp --stdio`（共用 Go ACP 内核，零 Python 依赖） | `[M1]` 第 4 个 |
| PTY 兜底 | Windows ConPTY / Unix PTY + Web `xterm.js` | `[M0]` |

- **FR-ADP-09 `[M1]`**：适配器上报本机可用模型目录（模型 ID、显示名、能力标签：代码 / 多模态输入 / 图像生成）与账号信息（登录方式、订阅等级若可得）；会话启动时支持指定模型（若对应 Harness 支持）。

### 6.4 会话控制

- **FR-SES-01 `[M1]`**：支持对托管会话执行新建、恢复、实时中断、继续发送消息与归档操作。
- **FR-SES-02 `[M1]`**：实时流式渲染 agent 输出，包括文本回复（Markdown 与代码高亮）、折叠式思考过程（reasoning）、工具调用入参/结果卡片及实时状态指示。
- **FR-SES-03 `[M1]`**：支持在对话输入框上传图片与文本附件，由控制面安全转发至对应主机临时目录供 agent 读取引用。
- **FR-SES-04 `[M1]`**：支持在云端持久化的会话历史中进行全文关键词检索，并支持按主机、项目、agent 类型、状态与时间范围筛选。
- **FR-SES-05 `[M1]`**：支持将任意会话记录（含消息、关键工具调用与 diff 摘要）导出为标准 Markdown 文档。
- **FR-SES-06 `[M1]`**：支持在同一会话内切换允许变更的运行参数（如模型、推理强度、权限档位）并记录在事件时间线中。

### 6.5 权限与审批

- **FR-PRM-01 `[M1]`**：平台定义统一四档权限策略：
  1. **只读（Read-only）**：仅允许检索、读文件与只读命令；
  2. **写操作需审批（Approve Writes）**：任何文件修改与命令执行均需人工审批；
  3. **worktree 内自动（Auto in Worktree，默认）**：允许在当前任务 worktree 内自动读写文件及执行白名单命令，高危操作需审批；
  4. **完全放开（Full Auto）**：除硬性系统关机/重启拦截外，其余操作自动放行。
- **FR-PRM-02 `[M1]`**：各适配器负责将平台四档权限准确映射到对应 CLI 的原生权限/沙箱参数，并在 Host Agent 侧补充统一策略校验。
- **FR-PRM-03 `[M1]`**：默认权限档位下，以下高危操作清单强制触发人工审批：破坏性删除、执行 `git push` / 强推、联网安装依赖或下载执行脚本、写入当前 worktree 之外的路径、涉及系统配置或敏感目录的命令。
- **FR-PRM-04 `[M1]`**：支持按项目粒度配置“安全命令白名单”（如构建、单测、lint 命令），命中白名单且在 worktree 内的命令可免审批执行。
- **FR-PRM-05 `[M1]`**：审批请求产生后即时向移动端发送 Web Push 通知，点击通知直达对应会话的审批卡片，展示操作详情（命令/文件路径/变更预览）及“允许本次”“拒绝”“附带说明拒绝”按钮。
- **FR-PRM-06 `[M1]`**：审批等待期间会话进入挂起状态；若审批超时未处理，系统**绝不自动通过**，而是保持任务挂起并可按配置发送提醒，直至用户明确操作或手动取消任务。

### 6.6 项目与 Git 隔离

- **FR-GIT-01 `[M1]`**：支持在指定主机上登记已有本地仓库为项目，展示仓库路径、默认分支、当前工作区状态及关联远程仓库地址。
- **FR-GIT-02 `[M1]`**：新建任务时默认在目标主机自动创建独立 git worktree 与专属分支（默认命名规范 `agent/<task-id>`），从基准分支切出，确保多任务并行不互相覆盖文件。
- **FR-GIT-03 `[M1]`**：工作流流水线中属于同一任务的多个串行步骤共享同一个 worktree 与分支，确保上一步的代码改动与产物自然延续到下一步。
- **FR-GIT-04 `[M1]`**：支持单任务/单会话显式切换为“直接在主目录工作”模式（不创建 worktree），用于快速验证或轻量小改动，并在界面显著标识。
- **FR-GIT-05 `[M1]`**：提供任务级实时 diff 查看器，包含变更文件树、增删统计，以及统一（Unified）与分栏（Split）两种对比视图。
- **FR-GIT-06 `[M1]`**：任务完成后支持在 Web 端执行收尾动作：查看并提交变更、合并回本地基准分支、推送分支并创建 PR，或丢弃更改并自动清理对应 worktree 与临时分支。

### 6.7 GitHub 集成

- **FR-GH-01 `[M2]`**：主机端优先复用已登录的 `gh` CLI 认证状态，同时支持配置 GitHub Fine-grained PAT 作为备选凭据（凭据留存于主机或安全配置中）。
- **FR-GH-02 `[M2]`**：Web 端支持浏览用户有权限访问的 GitHub 仓库列表，选定仓库与目标主机后，由该主机自动 `git clone` 到预设托管目录（默认 Windows `E:/githome`、Mac `/Users/gordon/githome/`，可配置）并自动登记为平台项目。
- **FR-GH-03 `[M2]`**：任务完成后支持一键推送任务分支并在 GitHub 创建 Pull Request，PR 标题与描述默认由 agent 根据任务目标与实际 diff 自动生成，用户可编辑后提交。
- **FR-GH-04 `[M2]`**：支持拉取并浏览项目的 GitHub Issue 列表，一键将指定 Issue（含标题、正文与评论上下文）转化为新任务或直接启动指定工作流。
- **FR-GH-05 `[M2]`**：支持拉取指定 PR 下的 review 评论，一键勾选或全选评论内容创建修复任务，在对应分支/worktree 中交由 agent 逐条修改并回推更新。

### 6.8 多 Agent 协作编排

- **FR-ORC-01 `[M3]`**：实现统一工作流引擎：每个 `Workflow` 定义为一个有序 `Step` 序列；每个 `Step` 支持配置执行 agent、模型、权限档位、提示词模板（支持变量与引用上一步产物路径）、期望输入、输出产物、可选人工审批关卡及失败处理策略。
- **FR-ORC-02 `[M3]`**：内置“规划 → 实现 → 审查 → 修复”标准工作流模板（如 Claude Code 规划 → Codex 实现 → Factory Droid 审查 → Codex 修复），支持配置审查-修复循环最大次数 N（默认不限，直至审查通过；由监督者卡住检测兜底），当审查结论判定通过时自动终止循环。
- **FR-ORC-03 `[M3]`**：支持一键**交叉审查**：在任意任务的 diff 视图或会话操作栏选择另一个 agent 对当前改动执行独立审查，结果写入 `.agents/task/review.md`，并支持一键将审查意见发回原 agent 或指定 agent 执行修复。
- **FR-ORC-04 `[M3]`**：支持**手动交接**：用户可将当前任务/会话一键转交给另一个 agent；系统先指示源 agent 按标准交接模板生成 `.agents/task/handoff.md`，再启动目标 agent 读取该文件在同一 worktree 中无缝续跑。
- **FR-ORC-05 `[M3]`**：支持**额度/故障自动切换**：当适配器上报 `rate_limit`、额度耗尽错误或连续进程崩溃时，编排引擎按 `FR-QUO-04` 的目标排序规则（同等价模型组优先，其次项目备选链）切换至下一个可用执行器；若源执行器已无法响应，则由控制面基于已有事件流与当前 diff 自动生成交接摘要传递给新执行器，并向用户推送切换通知。需在任务/工作流上开启自动切换（`FR-QUO-05`），否则仅发送通知 + 一键切换。
- **FR-ORC-06 `[M4]`**：提供**任务看板**视图，包含标准状态列：`待办`、`计划待确认`、`进行中`、`待审批`、`待审查`、`完成`、`失败`；支持大任务拆分为多个子任务，各子任务分配独立 worktree 与 agent 并行推进。
- **FR-ORC-07 `[M4]`**：支持按主机与项目维度配置最大并发任务数与并发会话上限（默认不限制，可选开启），超出上限的任务自动排队等待槽位释放。
- **FR-ORC-08 `[M4]`**：平台内置并向 agent 暴露 **MCP Server**，提供以下编排工具：`list_agents`、`list_hosts`、`create_task`、`dispatch`（支持 `dispatch(role=...)` 按角色派发，见 6.18）、`wait_result`、`get_diff`、`get_artifact`、`ask_human`，使任意支持 MCP 的 agent 均可担任“经理 agent”（默认 Claude Code，可配置）。
- **FR-ORC-09 `[M4]`**：经理 agent 拆解生成的子任务清单（含每个子任务的目标、指派 agent、依赖顺序）不直接执行，而是进入看板的“计划待确认”状态并推送手机通知；用户在 Web/手机上审核、修改并点击确认后才真正派发执行；并发上限与预算上限为可选配置，默认不限制（D34）。
- **FR-ORC-10 `[M4]`**：编排者统一采用**按事件无状态 `resume` 唤醒**机制（D39），不以阻塞调用长时间等待，也不在空闲期维持常驻子进程：`dispatch` 立即返回任务 ID；子任务完成、失败或需决策时，平台通过对应适配器 `resume` / `session/load` 唤醒编排者会话并注入事件消息；`wait_result` 仅用于带超时的短等待。

### 6.9 跨 Agent 上下文共享

- **FR-CTX-01 `[M3]`**：每个任务的 worktree 内自动维护共享产物目录 `.agents/task/`，用于存放 `plan.md`、`review.md`、`handoff.md` 等中间产物，并自动将该目录写入 `.git/info/exclude`，避免污染仓库提交记录与 `.gitignore`。
- **FR-CTX-02 `[M3]`**：定义标准化交接摘要模板，固定包含：任务目标、已完成工作、剩余待办、涉及的关键文件与路径、已发现的约束或坑点；供手动交接与自动切换统一复用。
- **FR-CTX-03 `[M3]`**：项目级规范以仓库根目录 `AGENTS.md` 作为唯一事实来源（Single Source of Truth），平台提供一键同步能力，自动生成或更新 `CLAUDE.md` 及其他平台的规则文件；写入前向用户展示变更 diff 并确认。
- **FR-CTX-04 `[M3]`**：工作流步骤执行前由宿主环境自动解析提示词模板中的产物变量，确保下游 agent 能稳定读取上游步骤写入 `.agents/task/` 的最新内容。

### 6.10 界面与交互（UI / UX）

- **FR-UI-01 `[M1]`**：桌面端整体布局**参考 Codex desktop**：左侧导航栏包含主机切换器、项目列表、各项目下的任务与会话线程列表，以及看板、工作流、定时任务、用量等入口。
- **FR-UI-02 `[M1]`**：桌面端中间区域为主对话线程区，呈现消息流、可折叠工具调用、内联审批卡片，底部输入框集成 agent 选择、模型与推理强度切换、权限档位切换、附件上传及中断/发送操作。
- **FR-UI-03 `[M1]`**：桌面端右侧提供可自由开合的审查面板，以标签页整合任务 Diff 视图、只读文件浏览器与实时 PTY 终端。
- **FR-UI-04 `[M1]`**：移动端采用与桌面端同源组件的单栏响应式布局；默认首页为**待办收件箱**，聚合展示三类高优事项（待审批、计划待确认、已完成待审 diff），点击条目进入单线程对话或审查页，并在底部提供大触控区快捷审批操作。
- **FR-UI-05 `[M1]`**：移动端输入框集成语音输入能力（优先调用浏览器 Web Speech API，或支持录音上传转写为文本），便于通勤与单手场景快速下发指令。
- **FR-UI-06 `[M1]`**：支持暗色与亮色主题切换（默认跟随系统），并在 `[M3]`、`[M4]` 阶段以独立标签/视图集成工作流编辑器与任务看板页面。

### 6.11 通知机制

- **FR-NTF-01 `[M1]`**：基于 PWA Service Worker 与标准 Web Push 协议，针对关键事件发送实时推送通知：待审批请求、经理计划待确认、任务完成/失败、额度耗尽自动切换。
- **FR-NTF-02 `[M1]`**：所有推送通知携带深链路由，用户点击通知后直接打开对应任务的审批卡片、计划确认页或 diff 审查页。
- **FR-NTF-03 `[M1]`**：支持配置全局免打扰时段（DND），免打扰期间静默推送或按需仅放行紧急审批；在 PWA 引导页明确提示 iOS 用户须先执行“添加到主屏幕”方可启用 Web Push；iOS 为主力测试平台（D30）。

### 6.12 定时任务 / Automations

- **FR-SCH-01 `[M3]`**：支持在 Web 端配置基于标准 cron 表达式的定时任务，可绑定触发单次 agent 任务或完整工作流模板（例如每天早上 09:00 检查并处理指定仓库的新 Issue）。
- **FR-SCH-02 `[M3]`**：定时调度由云端控制面统一触发并记录每次触发的执行历史；若触发时目标主机处于离线状态，任务自动进入离线队列，待主机上线后按策略补跑或按配置跳过过期任务。

### 6.13 外部会话导入与接管

- **FR-EXT-01 `[M1]`**：Host Agent 定期扫描本机各 AI CLI 实测确认的本地会话存储目录（Codex `~/.codex/session_index.jsonl` + `sessions/` + `thread_history_1.sqlite`、Claude Code `~/.claude/projects/*/*.jsonl`、Factory Droid `~/.factory/sessions/`、Antigravity `~/.gemini/antigravity-cli/conversations/` + `ConversationService`），将外部发起的历史会话以只读模式增量同步至控制面，支持浏览与全文搜索。
- **FR-EXT-02 `[M2]`**：用户可在 Web 端对任意已导入的外部历史会话点击**一键接管**，由 Host Agent 通过各平台原生恢复协议将其转为平台托管会话继续对话（Codex `thread/resume`、Claude Code `--resume <uuid>`、Factory Droid 与 Antigravity ACP `session/load`）。
- **FR-EXT-03 `[M1]`**：明确交互边界：外部会话仅做静态导入与显式接管，**不实时镜像**用户当前正在桌面端或本地终端中并发操作的活跃会话，接管前如检测到进程仍活跃须提示用户避免冲突。

### 6.14 用量面板

- **FR-USG-01 `[M3]`**：提供用量与运行统计面板，汇总各适配器上报的输入/输出 token 数、限流/额度错误次数与会话数量，支持按 agent 平台、项目与日期维度筛选查看趋势，并与 6.17 额度状态联动展示。
- **FR-USG-02 `[M3]`**：由于以复用本地订阅登录态为主，用量面板在界面明确标注“基于适配器上报数据尽力统计，不保证与官方账单完全一致”。

### 6.15 文件浏览与代码评审

- **FR-REV-01 `[M1]`**：提供任务 worktree / 项目目录的只读文件树与代码查看器，支持语法高亮与行号展示，不提供在线编辑保存功能。
- **FR-REV-02 `[M1]`**：在 diff 视图中支持针对指定文件的单行或多行添加行内评审评论（类 Codex review 交互），支持暂存多条评论后一键打包发回当前 agent，驱动其按意见逐条修改。

### 6.16 离线排队

- **FR-OFF-01 `[M1]`**：当目标 Windows PC 或 Mac 主机离线时，用户仍可在手机或桌面端创建新任务或触发工作流，任务在控制面持久化并标记为“等待主机上线”。
- **FR-OFF-02 `[M1]`**：目标主机恢复上线并完成重连握手后，控制面按入队顺序自动下发排队任务执行，并支持用户在派发前取消或调整排队顺序。

### 6.17 额度监控与执行器切换

- **FR-QUO-01 `[M1]`**：控制面维护等价模型组映射（内置默认配置 + 设置页可编辑），基于各主机上报的模型目录自动归组；等价模型组条目支持附带推理强度与适配器别名归一化规则（例如将逻辑模型 `gemini4-carbon` 映射为 Antigravity ACP `gemini-4-carbon-high` 或 CLI `--model gemini-4-carbon --effort high`，见 D38）。
- **FR-QUO-02 `[M1]`**：额度状态采集采用双渠道：被动（解析适配器上报的限流/额度错误事件、剩余额度与重置时间信息）+ 主动（定时调用各 CLI 可用的用量查询方式，频率可配置，默认 5 分钟；其中 Codex 实测通过 `account/rateLimits/read` 与实时 `account/rateLimits/updated` 精确提供使用百分比与重置时间，其余三家以被动限流事件 + 本地统计为主）；状态粒度细化到（主机、Harness、账号、模型），包含正常 / 预警 / 耗尽 / 未知四态及重置时间，无法获取百分比时明确标记为“未知”。
- **FR-QUO-03 `[M1]`**：提供额度状态展示与预警通知：独立额度面板按 Harness / 模型展示当前状态与重置时间；会话头部实时显示当前执行器额度状态；当额度达到预警阈值（默认 80%，数据可得时）或耗尽时发送 Web Push 通知。
- **FR-QUO-04 `[M1]`**：支持**一键切换**：额度预警或耗尽时，推送通知与会话内卡片给出推荐目标列表，排序规则为：① 同等价模型组且额度正常的其他 Harness（例：`opus-5.5` 三家互通：Claude Code·Opus 5.5 ↔ Droid·`claude-opus-5-5` ↔ Antigravity·`claude-opus-5-5-high`，见 D37）；② 项目备选链（默认 `gpt-6.2-sol`·xhigh → `gemini4-carbon`·high，在提供该模型且额度正常的 Harness 上按归一化规则解析）；③ 其他可用执行器。用户点击后自动执行：中断源会话（若仍在运行）→ 生成交接摘要（源执行器可用时由源生成，否则由平台基于事件流生成）→ 在同一 worktree / 分支以目标执行器新建会话，注入 `handoff.md` + 最近若干轮对话摘要 + 当前 diff 摘要 → 源会话标记“已切换”并在时间线与新会话互相链接。同时支持用户在任意时刻手动发起跨执行器切换（不限于额度场景）。
- **FR-QUO-05 `[M3]`**：支持**自动切换**：作为任务/工作流级开关，默认关闭；开启后在触发额度耗尽或故障时按 `FR-QUO-04` 排序自动完成切换并推送通知。
- **FR-QUO-06 `[M3]`**：支持**安全点切回**：首选执行器额度重置恢复正常后，可配置在当前步骤结束的安全点自动或一键切回原执行器，绝不在步骤执行中途打断切回。
- **FR-QUO-07 `[M3]`**：提供**共享额度保护**：当同一订阅账号被任务内多个角色共用时（如编排者与监督者共用 Claude 订阅），可配置角色优先级与预留策略；额度进入预警时，低优先级角色（默认监督者）优先降频或降级到更轻量的模型，保障关键角色执行。
- **FR-QUO-08 `[M1]`**：切换保真提示：跨 Harness 切换无法迁移原工具的私有会话内部状态（如原生 todo 列表、内部缓存、子 agent 状态），而是通过同一 worktree + `handoff.md` + 对话与 diff 摘要延续上下文；在切换确认卡片中向用户清晰提示该限制。

### 6.18 角色与团队模板

- **FR-ROLE-01 `[M4]`**：内置标准角色槽位：编排者（Orchestrator）、设计者（Designer）、实施者（Implementer）、审查者（Reviewer）、监督者（Supervisor），并支持用户自定义角色；每个角色可绑定具体执行器（Harness + 模型 + 权限档位）或能力工具，并配置备选执行器列表。
- **FR-ROLE-02 `[M4]`**：支持创建、保存与复用**团队模板**（即一组角色绑定组合，示例：“Claude 编排 + GPT Image 设计 + Antigravity 实施 + Claude 审查/监督”），用户在新建任务时可直接选用团队模板。
- **FR-ROLE-03 `[M4]`**：编排者通过平台 MCP 工具 `dispatch(role=..., ...)` 按角色派发子任务；平台结合实时额度状态自动解析到对应可用执行器，若主绑定执行器不可用，按该角色的备选列表与 `FR-QUO-04` 规则处理。
- **FR-ROLE-04 `[M4]`**：工作流 `Step` 支持引用角色名代替写死的具体执行器，使工作流模板与团队模板彻底解耦、可自由组合。
- **FR-ROLE-05 `[M4]`**：允许同一 Harness 在同一任务中同时承担多个角色（如 Claude Code 同时担任编排者与监督者），各角色运行在独立会话中，上下文互不污染。

### 6.19 监督者

- **FR-SUP-01 `[M4]`**：监督者（Supervisor）作为独立会话逻辑挂载在任务上，默认使用只读权限档位，不直接修改仓库代码；采用无状态按事件/定时 `resume` 唤醒，空闲期不保持常驻后台子进程（D39）。
- **FR-SUP-02 `[M4]`**：监督者支持三种触发唤醒方式：事件驱动（步骤/子任务完成、审批产生、错误与重试、执行器切换）+ 定时轮询（默认 15 分钟，仅在距上次检查有新进展时唤醒）+ 卡住检测（连续 N 分钟无新进展，默认 20 分钟）。
- **FR-SUP-03 `[M4]`**：每次唤醒监督者时，输入为平台聚合生成的精简进度摘要（任务目标、计划清单、各子任务状态、近期关键事件摘要、diff 统计、当前额度状态），不灌入全量原始事件流，以节约上下文与订阅额度。
- **FR-SUP-04 `[M4]`**：监督者通过平台 MCP 工具可执行以下动作：`post_note`（在任务时间线展示监督笔记）、`request_changes`（向指定角色会话注入纠偏意见）、`pause_task`（暂停任务）、`escalate`（推送通知上报用户）、`approve_milestone`（确认阶段里程碑）；其中暂停任务、改派等高影响动作可配置为需用户确认后生效。
- **FR-SUP-05 `[M4]`**：明确角色分工：审查者聚焦代码 diff 质量并产出 `.agents/task/review.md`；监督者聚焦整体进度、范围与计划偏离并持续更新 `.agents/task/supervisor.md`；二者可绑定同一执行器但始终作为独立会话运行。

### 6.20 能力工具与多模态产物

- **FR-CAP-01 `[M3]`**：平台 MCP Server 暴露标准化图像能力工具 `generate_image(prompt, refs[], size, n)` 与 `edit_image(image, prompt, mask?)`，任务内任意 agent（含编排者）均可调用，用户亦可在 Web UI 中手动触发调用；工具内部由平台以 Codex 执行器承载。
- **FR-CAP-02 `[M3]`**：图片能力后端为 Codex 会话：平台为生图请求在任务 worktree 中启动（或复用）专用 Codex 会话（设计者角色），以提示词 + 参考图驱动其内置图片生成（`image_generation` 特性）；适配器捕获 Codex `ImageGenerationThreadItem` 事件中的 `savedPath` 并将图片复制至 `.agents/task/assets/` 回传调用方，同时解析 `failure.usageLimitExceeded`（含 `resetsAt`）联动 6.17 额度监控。不引入任何额外 API Key，额度计入 Codex（ChatGPT 订阅）额度（Codex 额度耗尽时提示用户，无其他生图后端可切）。
- **FR-CAP-03 `[M3]`**：生成的图像文件保存至任务共享目录 `.agents/task/assets/`，并在控制面登记为 `Artifact`（类型 `image`，记录提示词、后端来源与生成参数）；Web 端（含移动端）提供缩略图与大图预览，支持用户标记“采用”或“重新生成”。
- **FR-CAP-04 `[M3]`**：支持多模态产物向下游执行器传递：下游执行器通过本地图片路径或原生多模态协议读取 `.agents/task/assets/` 中的设计稿作为实施输入（Antigravity 与 Droid 均已实测支持 ACP `image` content block，Claude Code 与 Codex 按各自原生多模态能力接入）。
- **FR-CAP-05 `[M3]`**：能力工具的所有调用次数与开销估算统一计入用量面板并计入 Codex 账号额度，同时支持单任务预算上限约束（默认不限制张数，可按任务配置上限）。

---

## 7. 非功能需求

- **安全性**：本系统本质上是面向个人主机的高权限远程执行控制入口，安全为最高优先级。全链路强制 TLS 加密；云端与主机最小权限隔离；审计日志在前端界面不可删除、不可编辑；高危系统关机/重启拦截在主机底层强制生效。
- **可靠性**：主机断线期间不丢失执行中的会话事件（主机本地写前缓冲 + 事件序号确认 ACK）；控制面容器重启后，主机与浏览器客户端均自动指数退避重连，浏览器按最后已收序号补拉缺失事件。
- **性能**：同区域正常网络环境下，事件从主机产生到浏览器端渲染的端到端延迟目标 `< 500ms`；单台主机支持同时稳定运行 `>= 8` 个并发会话及对应 worktree。
- **平台与浏览器兼容性**：
  - 主机操作系统：Windows 10 / 11（x64/ARM64）、macOS 14+（Apple Silicon / Intel）。
  - 浏览器：桌面端最新版 Chrome / Edge / Safari；移动端 iOS Safari 16.4+（PWA 模式）、Android Chrome 最新版（iOS Safari PWA 为首要目标平台）。
- **可维护性与可扩展性**：云端与主机通信协议统一使用 JSON Schema 或 Protobuf 定义并自动生成 Go 与 TypeScript 类型代码，消除双端手写漂移；各 AI 平台通过可插拔适配器隔离，单个 CLI 版本升级破坏仅影响对应适配器。
- **数据保留策略**：云端会话事件与产物摘要默认永久保留，支持按项目配置自动清理保留期及手动归档/删除旧会话数据（审计日志除外）。

---

## 8. 技术栈与工程结构约束

采用 **Monorepo**（pnpm workspace 与 Go module 并存），兼顾前后端类型共享与主机端单文件低资源占用：

| 目录 | 技术栈 | 职责 |
|---|---|---|
| `apps/web` | TypeScript + React + Vite + Tailwind CSS + shadcn/ui + xterm.js | 响应式 PWA 前端（桌面类 Codex desktop，移动收件箱与审批） |
| `apps/cloud` | TypeScript + Node.js + Hono / Fastify + WebSocket + PostgreSQL + Drizzle ORM | 云端厚控制面（REST/WS API、编排引擎、MCP Server、cron、Web Push） |
| `host/` | Go（`x/sys/windows/svc`、ConPTY / Unix PTY、`os/exec` git） | 跨平台纯 Go 单文件 Host Agent（Windows 服务 / macOS launchd），内置统一 ACP / JSON-RPC / stream-json 适配器，零 Python 依赖（D36） |
| `packages/protocol` | JSON Schema / Protobuf + 代码生成脚本 | 控制面、Web 与 Go Host 共享的协议与统一事件模型定义 |

**部署方式**：云端使用 Docker Compose 部署在自有 VPS（包含控制面容器、Postgres 容器与反向代理），通过 Cloudflare 域名代理暴露 HTTPS 与 WSS。

---

## 9. 核心数据模型

云端控制面 Postgres 核心实体清单如下：

- **User**：单用户基础信息与全局偏好设置（主题、免打扰时段、默认主机等）。
- **Credential**：用户认证凭据（Passkey 公钥凭证、TOTP 密钥、恢复码哈希）。
- **Host**：已配对主机记录（主机 ID、名称、OS、设备令牌哈希、在线状态、CLI 能力清单、最后心跳时间）。
- **Project**：项目记录（关联 Host、本地仓库路径、托管 clone 目录、GitHub 远程标识、默认分支、项目白名单、备选执行器链（模型 + 推理强度，默认见 D33）、数据保留期）。
- **Task**：任务记录（关联 Project/Host、标题、来源如手动/Issue/PR/经理/定时、工作模式 worktree 或主目录、worktree 路径、分支名、状态、父任务 ID、预算/并发约束）。
- **Session**：会话记录（关联 Task/Project、执行器（Harness / 模型 / 账号）、适配器类型、所属角色、切换来源会话、模型与推理强度、权限档位、外部会话 ID、是否接管、运行状态、最后事件序号）。
- **Event**：标准化事件流（关联 Session、单调递增 `seq`、事件类型 `type`、JSON `payload`、产生时间）。
- **Approval**：审批记录（关联 Session/Event、操作类型与详情、风险级别、状态待处理/已允许/已拒绝/已取消、决策时间与附言）。
- **Workflow / WorkflowRun / StepRun**：工作流模板定义、单次运行实例及各步骤执行记录（状态、重试/循环次数、产物引用）。
- **Artifact**：任务产物索引（关联 Task/StepRun、产物类型如 `plan`/`review`/`handoff`/`image`/`supervisor`、路径、内容快照或摘要）。
- **Schedule**：定时任务配置（cron 表达式、目标 Project/Host、绑定的任务或 Workflow 模板、离线策略、启用状态、上次/下次触发时间）。
- **AuditLog**：不可变审计日志（操作者、动作类型、目标实体、详情快照、IP/设备、时间戳）。
- **UsageRecord**：用量与限流统计记录（关联 Session/Project/Host、agent 类型、输入/输出 token、限流标记、记录时间）。
- **Account**：主机上各 Harness 的账号信息（登录方式、订阅等级、所属主机）。
- **ModelCatalog / ModelGroup**：各（主机、Harness）上报的可用模型目录及能力标签；跨 Harness 的等价模型组映射配置。
- **QuotaState**：按（主机、Harness、账号、模型）维护的额度状态、使用率、重置时间、数据来源（被动/主动）与更新时间。
- **ExecutorSwitch**：执行器切换记录（源/目标执行器、切换原因：手动/预警/耗尽/故障、交接产物引用、切换时间）。
- **Role / TeamTemplate**：角色定义、执行器/能力工具绑定与备选列表、可复用的团队模板。
- **SupervisorPolicy**：监督者策略配置（定时触发频率、卡住检测阈值、需人工确认的高影响动作清单）。
- **CapabilityProvider**：能力工具后端配置（工具类型、承载执行器——当前为 Codex、默认模型/参数）。

---

## 10. 里程碑与验收标准

系统按 `M0 → M4` 渐进交付；**M1 完成即可投入个人日常主力使用，M4 完成即达成完整 MVP**。

| 里程碑 | 阶段名称 | 核心交付范围 | 验收标准 |
|---|---|---|---|
| **M0** | 端到端骨架 | 云端控制面、Go Host、React PWA 打通；Passkey + TOTP 登录；Windows 与 Mac 主机配对与心跳；审计日志基础；网页 PTY 终端（ConPTY / Unix PTY + xterm.js）。 | 手机在外网登录 Web 控制台，能分别在 Windows PC 与 Mac 主机上打开 PTY 终端并流畅运行 `codex`。 |
| **M1** | 单 Agent 控制（可日常使用） | 四个结构化适配器按顺序交付（**Codex → Claude Code → Factory Droid → Antigravity**）；模型目录与等价模型组、额度监控与通知、一键跨执行器切换（含交接）；四档权限与审批流；Web Push；Codex desktop 风格桌面端与移动端待办收件箱；worktree 隔离与 diff 视图；diff 行内评论回传；只读文件浏览；移动端语音输入；离线排队；重启自动恢复；防休眠；关机命令拦截；外部会话只读导入。 | 在手机端针对四个平台各完整跑通一次“新建任务 → 触发并批准高危审批 → 审阅 diff（含行内评论修改）→ 合并/清理 worktree”全流程；模拟 Claude Code·Opus 5.5 额度耗尽 → 收到推送 → 一键切到 Droid·Opus 5.5 → 在同一 worktree 继续完成任务。 |
| **M2** | GitHub 深度集成 | 浏览 GitHub 仓库并自动 clone 到主机托管目录；从 Issue 一键创建任务；任务完成一键推分支并创建 agent 生成描述的 PR；从 PR review 评论一键创建修复任务；补齐外部会话一键接管能力。 | 全程仅用手机完成“浏览 Issue → 创建任务 → 自动修改 → 推分支建 PR → 处理 PR 评论并更新”闭环。 |
| **M3** | 确定性多 Agent 协作 | 工作流引擎与“规划→实现→审查→修复”内置循环模板；一键交叉审查；手动结构化交接；`.agents/task/` 产物机制与 `AGENTS.md` 单一来源同步；额度/故障自动切换与切回、共享额度保护；能力工具 `generate_image`（图片产物预览与传递）；定时任务（Automations）；用量统计面板。 | 自动化流水线（Claude 规划 → Codex 实现 → Droid 审查 → Codex 修复）端到端跑通；人为模拟限流后系统自动携带交接摘要切换至备选执行器继续执行。 |
| **M4** | 自主协作（MVP 完成） | 任务看板（7 列状态与并发上限）；平台 MCP Server；经理 agent 拆解任务；手机端计划编辑与确认流；预算上限控制；角色与团队模板、监督者、编排者事件驱动唤醒。 | 经理 agent 针对复杂需求拆解出 `>= 3` 个子任务，经用户在手机端审阅确认后在独立 worktree 中并行推进，最终完成汇总；按第 14 节场景 2 团队模板端到端跑通（Claude 编排、GPT Image 出设计稿、Antigravity 实施、Claude 监督与审查）。 |

---

## 11. 非目标与后续可选方向

以下能力明确**不纳入当前 MVP（M0–M4）**，避免范围膨胀，可按实际使用反馈在后续版本评估：

- 在线代码编辑器（如集成 Monaco Editor 直接在线改代码）；
- 接入纯云端托管 agent（如 Codex Cloud、Claude Code on web、Jules 等）；
- 本地 dev server 端口安全转发至手机浏览器预览；
- 并行竞赛（best-of-N：同一任务多 agent 各自做一版后择优合并）；
- 跨主机流水线协作（同一工作流不同步骤分别在 Windows 与 Mac 执行并通过 git 分支中转，规划为 **P2**）；
- GitHub Webhook 自动触发与 CI 失败自动创建修复任务；
- 第三方 IM 机器人通知/交互通道（Telegram / Bark / 企业微信 / 飞书等）；
- 独立原生移动 App（iOS / Android Native 或 React Native）；
- 多用户、角色权限与团队协作空间；
- 跨 agent 跨任务的长期知识记忆库（MCP Memory）；
- Wake-on-LAN 远程开机唤醒。

---

## 12. 风险与待验证项（Spike）

> [!NOTE]
> **Spike 实测状态（v1.5）**：以下 1–14 项已在本机 Mac 完成全量协议实测与 Windows 交叉编译诊断包构建（详实报文与结论见 [spike-report.md](file:///Users/gordon/githome/CC-AGENT/docs/spike-report.md) 及仓库 `spikes/` 目录），核心架构结论已回写为 D36–D39；Windows PC 实机补测可随时运行 `.\spikes\windows\run-win-spike.ps1`。

以下技术与运行风险须在 **M0 / M1 开发前** 通过小型技术验证（Spike）确认，避免架构返工：

1. **Antigravity 能力边界验证**：确认 `google-antigravity` Python SDK 是否支持交互式审批钩子（tool call interception）、会话持久化恢复及 Windows 平台稳定运行；调研 `agy` CLI 是否具备 headless 结构化输出模式；评估 Antigravity 2.0 本地会话管理 HTTP 接口是否可用于外部会话导入与接管。
2. **Factory Droid 协议验证**：实测 `droid exec` 的流式 JSON 输出格式、多轮会话保持与交互式审批能力；若不支持原生中途审批，需确认降级方案（如单步执行 + 平台侧审批，或局部回退 PTY）。
3. **Claude Code 双向协议验证**：在 Go 环境中验证 `claude` CLI `--input-format stream-json --output-format stream-json` 双向控制协议（特别是 `can_use_tool` 权限请求/应答报文格式）及其随 CLI 升级的稳定性。
4. **Codex `app-server` Windows 兼容性**：验证 `codex app-server` 的 JSON-RPC 协议稳定性及在 Windows 宿主机下的子进程管理、信号中断（SIGINT/Ctrl+C）与字符编码表现。
5. **订阅账号自动化合规性**：核查各 AI 平台（Anthropic / OpenAI / Factory / Google）针对个人订阅账号通过本地程序自动化驱动 CLI 的最新使用条款与风控限制。
6. **Windows 系统服务用户态上下文问题**：Windows 服务默认以 `LocalSystem` 运行，而各 CLI 的登录凭据与 `~/.codex`、`~/.claude` 等配置位于当前登录用户目录下；需验证以指定登录用户身份运行服务或拉起用户会话进程（Session 1）的可靠方案，并明确关机命令拦截的实现边界（命令层拦截 vs 系统权限策略）。
7. **PWA 推送与 Cloudflare 长连接稳定性**：以 iOS 为主，验证 iOS Safari 添加到主屏幕后的 Web Push 到达率与后台唤醒表现；确认 Cloudflare 代理下 WSS 空闲超时阈值（通常约 100 秒），在协议层设计合理的心跳保活间隔。
8. **网络连通性与延迟**：评估主机所在网络（Windows PC / Mac）访问 GitHub、各 AI 平台 API 与海外 VPS 的连通性与延迟，以及主机代理环境变量在系统服务上下文中的继承。
9. **各 CLI 额度可见性**：逐一验证 Claude Code（限流事件 / 用量查询）、Codex（rate limit 响应信息）、Factory Droid（用量 / 额度查询）、Antigravity（配额信息）能够获取哪些实时额度与重置时间数据；确认是否存在预警前置数据，若某平台无法主动获取，则只能依赖耗尽错误被动触发。
10. **Droid 模型目录与独立额度验证**：核实 Factory Droid 可用模型列表、在 `droid exec` 会话中显式指定 Opus 5.5 的参数方式，并确认其 Opus 5.5 额度与用户 Claude 订阅额度相互独立。
11. **Antigravity SDK 模型选择与多模态输入**：验证 `google-antigravity` Python SDK 是否支持在会话初始化时指定具体模型，以及是否支持直接接收本地图片文件作为多模态输入（用于读取设计稿）。
12. **Codex 会话生图集成验证**：确认通过 `codex app-server`（headless）调用内置图片生成时的事件格式、输出文件落盘位置与可指定保存路径的方式、参考图输入方式、失败与额度错误的上报形式。
13. **长期会话限制与唤醒可靠性**：验证编排者与监督者这类长周期会话在各 CLI 下的上下文窗口上限、空闲超时断连机制以及 `resume` 续跑表现，确认事件注入唤醒方案（`FR-ORC-10`、`FR-SUP-02`）稳定可行。
14. **默认备选链模型与推理强度支持验证**：核实 `gpt-6.2-sol` 与 `gemini4-carbon` 在哪些 Harness（Codex / Antigravity / Droid）上可用，以及各 Harness 设置 `xhigh` / `high` 推理强度的具体参数方式。

---

## 13. 已确认配置与待定问题

### 13.1 已确认配置

| 配置项 | 确认结论 | 决策编号 |
|---|---|---|
| VPS 所在区域 | 海外（GitHub、各 AI API 与 Apple Web Push 可直连） | D29 |
| 主力手机系统 | iOS（PWA 推送以 iOS Safari 16.4+“添加到主屏幕”模式为首要测试目标） | D30 |
| 项目正式名称 | `CC-AGENT` | D31 |
| 托管 clone 默认目录 | Windows：`E:/githome`；Mac：`/Users/gordon/githome/`（已确认）；支持在设置中修改 | D32 |
| 默认备选链 | `gpt-6.2-sol`（xhigh）→ `gemini4-carbon`（high），按“模型组 + 推理强度”定义且与 Harness 无关，在任一提供该模型且额度正常的 Harness 上解析（默认偏好 GPT 系优先 Codex、Gemini 系优先 Antigravity，亦可解析到 Droid 等其他提供该模型的 Harness）；同模型跨 Harness 切换优先于该链 | D33 |
| 经理 Agent 预算/安全上限 | 默认无上限（最大子任务数、审查-修复循环次数、token、图片张数、并发数均默认不限，保留为可选配置）；计划确认环节保留（D7） | D34 |
| 额度预警与监督默认值 | 预警 80%、监督定时 15 分钟、卡住检测 20 分钟，可配置 | D35 |

### 13.2 仍待确认

无。全部待定问题已确认。

---

## 14. 场景走查

本节对两类核心复杂场景进行端到端走查，验证现有需求（v1.5）的完整性与里程碑落点。

### 14.1 场景 1：Claude Opus 5.5 额度耗尽 → 一键切到 Droid Opus 5.5

**前置条件**：主机已上报各 Harness 模型目录（`FR-ADP-09`），控制面等价模型组 `opus-5.5` 同时包含 `Claude Code·Opus 5.5`、`Droid·claude-opus-5-5` 与 `Antigravity·claude-opus-5-5-high`（`FR-QUO-01`、D37）。

**走查步骤**：
1. 任务在目标主机的独立 worktree（分支 `agent/<task-id>`）中由执行器 `Claude Code·Opus 5.5` 持续运行。
2. 当主动查询监测到该执行器额度达到 80% 预警线（若平台数据可得）时发送预警推送；当额度耗尽时，适配器上报 `rate_limit` 事件（`FR-QUO-02`），当前会话挂起。
3. 平台查询等价模型组 `opus-5.5` 与实时 `QuotaState`，发现 `Droid·claude-opus-5-5`（及 `Antigravity·claude-opus-5-5-high`）额度正常，向用户手机推送通知并在会话内展示“一键切换”推荐卡片（`FR-QUO-03`、`FR-QUO-04`），同时提示跨 Harness 切换不迁移原生内部状态（`FR-QUO-08`）；若同模型组无可用 Harness，则按默认备选链推荐 `gpt-6.2-sol`·xhigh（Codex）→ `gemini4-carbon`·high（归一化为 Antigravity `gemini-4-carbon-high`）。
4. 用户在手机点击一键切换：平台中断源会话（如未结束），生成结构化交接摘要 `.agents/task/handoff.md`（源 Claude 不可用时由控制面基于已有事件流与 diff 自动生成，`FR-ORC-04`），并在**同一 worktree 与分支**启动 `Droid·claude-opus-5-5` 会话，注入 `handoff.md` + 最近若干轮对话摘要 + 当前 diff 摘要继续推进（`FR-QUO-04`）。
5. 源会话标记为“已切换”，任务时间线记录 `ExecutorSwitch` 并双向链接新旧会话。
6. （`[M3]`）若任务开启自动切换（`FR-QUO-05`、`FR-ORC-05`），步骤 3–4 自动执行并通知；当 `Claude Code·Opus 5.5` 额度到达重置时间恢复正常后，系统可在当前步骤结束的安全点提示或自动切回原执行器（`FR-QUO-06`）。

- **涉及需求**：`FR-QUO-01`–`FR-QUO-08`、`FR-ADP-09`、`FR-ORC-04`、`FR-ORC-05`。
- **支持结论**：`M1` 完整支持监控与一键切换，`M3` 支持自动切换与安全点切回；Spike 9、10 已实测验证通过。

### 14.2 场景 2：多角色团队协作（Claude 编排 + GPT Image 出图 + Antigravity 实施 + Claude 监督审查）

**团队模板配置**（`FR-ROLE-01`、`FR-ROLE-02`）：
- **编排者（Orchestrator）**：`Claude Code·Opus`（Claude 订阅）
- **设计者（Designer）**：`Codex·GPT Image`（经 Codex 会话内置生图，ChatGPT 订阅）
- **实施者（Implementer）**：`Antigravity·指定模型`
- **审查者（Reviewer）+ 监督者（Supervisor）**：`Claude Code·指定模型`（Claude 订阅，各自独立会话，`FR-ROLE-05`）

**走查步骤**：
1. 用户在 Web/手机端选用该团队模板创建任务，系统在目标主机准备独立 worktree 并启动编排者会话（`FR-ROLE-02`）。
2. 编排者分析需求并产出子任务执行计划，进入“计划待确认”状态并推送手机；用户审阅调整并确认执行（`FR-ORC-09`）。
3. 编排者调用平台 MCP 工具 `generate_image`，平台调度设计者 Codex 会话调用内置生图能力生成页面设计稿，图像保存至 `.agents/task/assets/` 并登记为 `image` 产物（`FR-CAP-01`–`FR-CAP-03`）；用户在手机端大图预览并标记“采用”。
4. 编排者调用 `dispatch(role=implementer)` 派发实施子任务（`FR-ROLE-03`、`FR-ORC-08`）；平台按实时额度解析为 `Antigravity` 执行器，以本地设计稿作为多模态输入（`FR-CAP-04`）在 worktree 中开展实施，`dispatch` 立即返回不阻塞编排者（`FR-ORC-10`）。
5. 监督者会话挂载在任务上，按事件（步骤完成、异常重试、切换）或定时（默认 15 分钟）以及卡住检测（默认 20 分钟）唤醒（`FR-SUP-01`、`FR-SUP-02`），读取平台生成的精简进度摘要（`FR-SUP-03`），将观察写入 `.agents/task/supervisor.md`；如发现实现偏离计划或陷入死循环，调用 `request_changes` 向实施者注入纠偏意见或调用 `escalate` 推送提醒用户（`FR-SUP-04`、`FR-SUP-05`）。
6. 实施者完成编码后，平台向编排者注入子任务完成事件将其唤醒（`FR-ORC-10`）；编排者派发审查者角色对 diff 执行独立审查并产出 `.agents/task/review.md`（`FR-ORC-03`、`FR-CTX-01`），随后派实施者按 `review.md` 修复。
7. 审查通过后编排者汇总结果并推送用户，用户在手机端审阅最终 diff 并一键推分支创建 PR。

- **额度协同**：编排者、审查者与监督者共用同一 Claude 订阅额度，按 `FR-QUO-07` 配置优先级，额度预警时优先降低监督者触发频率或降级至轻量模型；设计者消耗 Codex 订阅额度；任一角色执行器额度耗尽时均按 `FR-QUO-04` 推荐或切换至同等价模型组的其他 Harness（如 Droid），若同模型组无可用 Harness，则按默认备选链推荐 `gpt-6.2-sol`·xhigh → `gemini4-carbon`·high。
- **涉及需求**：`FR-ROLE-01`–`FR-ROLE-05`、`FR-SUP-01`–`FR-SUP-05`、`FR-CAP-01`–`FR-CAP-05`、`FR-ORC-08`–`FR-ORC-10`、`FR-CTX-01`–`FR-CTX-04`、`FR-QUO-04`、`FR-QUO-07`。
- **支持结论**：`M4` 完整支持全流程（其中图像能力工具在 `M3` 提前可用）；Spike 11（Antigravity ACP 多模态读图）、Spike 12（Codex `ImageGenerationThreadItem` Schema）与 Spike 13（无状态 `resume` 唤醒）核心协议已实测验证通过。

```mermaid
sequenceDiagram
    participant U as 用户
    participant O as 编排者 Claude
    participant P as 平台控制面
    participant G as 设计者 Codex
    participant I as 实施者 Antigravity
    participant S as 监督者 Claude

    U->>P: 选择团队模板创建任务
    P->>O: 启动编排者会话
    O->>P: 提交子任务计划等待确认
    P-->>U: 推送计划待确认通知
    U->>P: 手机端审核并确认计划
    P->>O: 计划已确认，开始执行
    O->>P: 调用 MCP generate_image
    P->>G: 启动 Codex 会话调用内置生图
    G-->>P: 返回图片并存入 assets 目录
    P-->>U: 通知手机端预览设计稿
    U->>P: 预览并标记采用
    O->>P: 调用 dispatch(role=implementer)
    P-->>O: 立即返回子任务 ID（非阻塞）
    P->>I: 分配 worktree 并传入设计稿实施
    P->>S: 按事件或定时发送精简进度摘要
    S->>P: 记录进度笔记或发起 request_changes / escalate
    I-->>P: 实施完成并上报 diff
    P->>O: 注入子任务完成事件唤醒编排者
    O->>P: 派发审查者产出 review.md
    P->>I: 按 review.md 执行修复
    I-->>P: 修复完成
    P->>O: 注入完成事件并汇总交付结果
    P-->>U: 推送待审 diff 通知
    U->>P: 手机审阅 diff 并一键创建 PR
```
