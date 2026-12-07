# CC-AGENT 全量开发进度账本（Progress）

> 本文档为 `/goal` 全量推进（`M0 → M4`，`S01`–`S22`）的唯一进度断点记录。每完成一个小切片立即更新并提交推送；每完成一个大阶段记录本机轻量测试与 GitHub Actions 云端 CI 验收结果。

## 里程碑总览

| 里程碑 | 范围 | 详细技术计划 | 开发状态 | 基本测试 / 云端 CI |
|---|---|---|---|---|
| **M0** | `S01`–`S04`（端到端骨架） | [M0-plan.md](plans/M0-plan.md) | ✅ 已完成 | ✅ 本机 PGlite + 云端 `ci-basic` `#47839513378` 全绿（Ubuntu PG16 59s / Windows ConPTY 46s） |
| **M1** | `S05`–`S12`（单 Agent 深度控制） | [M1-plan.md](plans/M1-plan.md) | ✅ 已完成 | ✅ 本机 PGlite (7/7) + Go 9 包 + 云端 `ci-basic` `#47846173584` 全绿（Ubuntu PG16 1m1s / Windows Host 43s） |
| **M2** | `S13`–`S15`（GitHub 与接管） | [M2-plan.md](plans/M2-plan.md) | ✅ 已完成 | ✅ 本机 PGlite (9/9) + Go 10 包 + 云端 `ci-basic` `#47849559117` 全绿（Ubuntu PG16 1m7s / Windows Host 42s） |
| **M3** | `S16`–`S19`（确定性协作、生图与自动化） | [M3-plan.md](plans/M3-plan.md) | ✅ 已完成 | ✅ 本机 PGlite (13/13) + Go 10 包 + 云端 `ci-basic` `#47855182163` 全绿（Ubuntu PG16 1m8s / Windows Host 49s） |
| **M4** | `S20`–`S22`（看板、经理 MCP 与监督者） | [M4-plan.md](plans/M4-plan.md) | ✅ 已完成 | ✅ 本机 PGlite (16/16) + Go 11 包 + 云端 `ci-basic` `#47943335401` 全绿（Ubuntu PG16 1m16s / Windows Host 33s） |
| **全量收官** | `e2e/` Playwright + Windows 验收脚本 + VPS 部署包 + `ci-full.yml` | — | ✅ 已完成 | ✅ 云端 `ci-full` `#47947865611` 全绿（Ubuntu PG16 + 16/16 E2E + Playwright Chromium 3/3 4m18s / Windows 11 全套 56s） |

## 切片明细看板（S01–S22）

| 切片 | 阶段 | 内容摘要 | 状态 | 提交哈希 | 备注 |
|---|---|---|---|---|---|
| `S01` | M0 | Monorepo、跨语言协议生成、双驱动 DB、CI 工作流 | ✅ 已完成 | `0469bbf` | PGlite+pg 双驱动 + ci-basic/ci-full 就绪 |
| `S02` | M0 | Passkey/TOTP 单用户强认证、审计日志、设计系统基座 | ✅ 已完成 | `fd4327f` | Passkey+TOTP+恢复码+CSRF+只读审计+双主题 |
| `S03` | M0 | Go Host 服务化、配对码、令牌吊销与 WSS 保活重放 | ✅ 已完成 | `7b204b3` | 晋升 redact/guard/power + WSS 重放 + 设置页 |
| `S04` | M0 | 跨平台 ConPTY/Unix PTY、`xterm.js`、PWA 壳与部署文档 | ✅ 已完成 | `c0fa114` | ConPTY+creack/pty、xterm.js、PWA 壳与部署文档 |
| `S05` | M1 | 项目登记、Git Worktree、文件只读与离线排队 | ✅ 已完成 | `c3a904a` | 12 张 M1 表 + gitops worktree/diff/合并 + 离线队列 |
| `S06` | M1 | 统一 Adapter 运行时 + Codex 适配器 | ✅ 已完成 | `d4acd95` | 晋升 rpc 复用器 + Adapter 管理器 + Codex app-server + Cloud 会话编排 |
| `S07` | M1 | 四档权限引擎、审批挂起与 iOS Web Push | ✅ 已完成 | `8a8003d` | 四档策略+高危分类+挂起审批(绝不超时放行)+VAPID Web Push+审批弹层 |
| `S08` | M1 | 桌面三栏工作台、Diff 行内评论与 iOS 收件箱 UI | ✅ 已完成 | `268efd6` | 三栏工作台+统一/分栏 Diff+行内评论打包发回+iOS 左右滑收件箱+全文搜索+MD 导出 |
| `S09` | M1 | Claude Code 适配器（`stream-json` + `stdio` 审批） | ✅ 已完成 | `9b5d55e` | `stream-json` + `control_request`/`updatedInput` + `--resume` |
| `S10` | M1 | 共享 Go ACP 内核 + Factory Droid 与 Antigravity 适配器 | ✅ 已完成 | `6fbabd3` | D36 纯 Go ACP 内核 + Droid + Antigravity(D38 归一化) |
| `S11` | M1 | 额度监控、三家 `opus-5.5` 等价组与一键切换 | ✅ 已完成 | `96d3c80` | 三家 opus-5.5 等价组 + 默认备选链拖拽 + 一键切换写 handoff.md |
| `S12` | M1 | 四平台本地外部会话只读扫描导入 + M1 E2E 闭环 | ✅ 已完成 | `f40bdc3` / `c412611` | 四平台扫描脱敏隔离 + 4-Harness Mock E2E + 云端 PG16 & Windows 全绿 |
| `S13` | M2 | 外部历史会话一键接管 | ✅ 已完成 | `49bc050` | 协议 v0.3.0 + CheckActiveLock 冲突保护 + 原生 resume/session/load 接管 |
| `S14` | M2 | GitHub 仓库浏览、托管 Clone 与一键建 PR | ✅ 已完成 | `53d7a1f` | Host gh CLI + 托管目录克隆 + 自动草拟/推送建 PR + 前端弹窗 |
| `S15` | M2 | GitHub Issue 转任务与 PR Review 评论修复闭环 | ✅ 已完成 | `293c745` / `6a786a3` | Issue 列表转任务 + PR Review 评论勾选修复 + M2 E2E 云端 PG16 & Windows 全绿 |
| `S16` | M3 | 三层上下文、`AGENTS.md` 同步、交叉审查与手动交接 | ✅ 已完成 | `a22ce1f` | 协议 v0.4.0 + M3 表结构 + `.agents/task/` 读写 + AGENTS.md Diff 确认同步 + 交叉审查回传 |
| `S17` | M3 | 工作流循环引擎、自动切换、安全切回与共享额度保护 | ✅ 已完成 | `a4c12b5` | 内置规划→实现→审查→修复循环引擎 + 限流自动切换 + 安全点切回 + 共享额度保护 |
| `S18` | M3 | Codex 内置生图能力工具与多模态设计稿链路 | ✅ 已完成 | `d10932c` | Codex ImageGeneration 捕获 + `.agents/task/assets/` 多模态 ACP 传递 + 设计稿网格/预览 |
| `S19` | M3 | Cron 定时自动化与用量统计面板 | ✅ 已完成 | `94012a6` / `d830bcc` | 5 段 Cron 调度 + 离线策略 + 用量面板 + M3 E2E 云端 PG16 & Windows 全绿 |
| `S20` | M4 | 七列并行看板、角色体系与团队模板 | ✅ 已完成 | `1e7dced` | 协议 v0.5.0 + M4 表结构 + 5 角色默认编码团队 + 并发槽位排队 + 7 列看板与团队模板 UI |
| `S21` | M4 | 平台编排 MCP Server、经理计划确认与无状态唤醒 | ✅ 已完成 | `0aed950` | Cloud MCP Server (`/api/mcp` & `/api/mcp/host`) + `cc-host mcp-stdio` + 计划审批与 DAG 派发 + 无状态 `resume` 唤醒 |
| `S22` | M4 | 监督者引擎与第 14 节双核心场景 E2E 验收 | ✅ 已完成 | `84d663c` | 独立只读监督者三触发器 + 精简摘要 + `supervisor.md` + 任务时间线 UI + 第 14 节场景 1&2 全链路 E2E (16/16) |
