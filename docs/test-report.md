# CC-AGENT 全量验收测试报告（M0–M4 / S01–S22）

> 本报告汇总 **CC-AGENT** 从 `M0` 到 `M4`（全量 22 个切片 `S01`–`S22`）的本机零 Docker（PGlite + Go Host）验证、GitHub Actions 云端双平台 CI（PostgreSQL 16 + Windows Runner）验证、Playwright 桌面/移动双端 UI 与手势回归套件、以及 `D1`–`D39` 架构决策与核心场景验收结果。

---

## 1. 测试总览与执行环境

| 测试维度 | 执行环境 | 执行结果 | 备注 |
|---|---|---|---|
| **跨语言协议一致性 (`pnpm protocol:check`)** | Mac 本地 & GitHub Actions | ✅ PASS | `packages/protocol/schemas/protocol.schema.json` (v0.5.0) → TS + Go 零漂移 |
| **全工作区 TypeScript 静态类型检查 (`pnpm typecheck`)** | Mac 本地 & GitHub Actions | ✅ PASS | `@cc-agent/protocol` + `@cc-agent/cloud` + `@cc-agent/web` + `@cc-agent/e2e` 0 错误 |
| **生产产物全量构建 (`pnpm build`)** | Mac 本地 & GitHub Actions | ✅ PASS | Protocol + Cloud (`dist/server.js`) + Web PWA (`dist/`) 全部构建成功 |
| **Go Host 单元测试（11 个测试包）** | Mac 本地 & Windows/Ubuntu CI | ✅ 11/11 PASS | 含 `cc-host mcp-stdio`、Antigravity D38 归一化、`gh` CLI、GitOps Worktree、PowerShell 防关机 AST 拦截、四档策略、防休眠、ConPTY/Unix PTY、脱敏、四平台扫描、WSS 重放 |
| **Windows 交叉编译 (`GOOS=windows GOARCH=amd64`)** | Mac 本地 & GitHub Actions | ✅ PASS | 零 CGO 纯 Go 编译 `cc-host.exe`（含原生 ConPTY 与 Windows Service） |
| **Cloud + Live Go Host 端到端集成测试 (`pnpm test`)** | 本机 PGlite & 云端 PostgreSQL 16 | ✅ 5 套件 / 16 测试全绿 | `m0-e2e` (3)、`m1-e2e` (4)、`m2-e2e` (2)、`m3-e2e` (4)、`m4-scenarios-e2e` (3) |
| **Playwright Chromium UI 与触摸手势回归 (`@cc-agent/e2e`)** | GitHub Actions `ci-full.yml` (`#47947865611`) | ✅ 3/3 PASS | 严格遵守本机 Mac 零 Docker、零本地无头浏览器约束 |
| **全仓敏感信息脱敏扫描** | 每次提交前 | ✅ PASS | 0 真实密钥 / JWT / PAT / 硬编码 IP 泄露 |

---

## 2. GitHub Actions 云端 CI 验收记录

| 阶段 | 工作流 | Run ID | Ubuntu (PostgreSQL 16) | Windows (`windows-latest`) | 状态 |
|---|---|---|---|---|---|
| **M0 (`S01`–`S04`)** | `ci-basic.yml` | `#47839513378` | ✅ PASS (59s) | ✅ PASS (46s，含 ConPTY) | ✅ 全绿 |
| **M1 (`S05`–`S12`)** | `ci-basic.yml` | `#47846173584` | ✅ PASS (1m1s) | ✅ PASS (43s) | ✅ 全绿 |
| **M2 (`S13`–`S15`)** | `ci-basic.yml` | `#47849559117` | ✅ PASS (1m7s) | ✅ PASS (42s) | ✅ 全绿 |
| **M3 (`S16`–`S19`)** | `ci-basic.yml` | `#47855182163` | ✅ PASS (1m8s) | ✅ PASS (49s) | ✅ 全绿 |
| **M4 (`S20`–`S22`)** | `ci-basic.yml` | `#47943335401` | ✅ PASS (1m16s) | ✅ PASS (33s) | ✅ 全绿 |
| **全量详尽验收** | `ci-full.yml` | `#47947865611` | ✅ PASS (4m18s，PG16 + 16/16 E2E + Playwright Chromium 3/3) | ✅ PASS (56s，11 Go 包 + `cc-host.exe`) | ✅ 全绿 |

---

## 3. 端到端集成测试明细（5 套件 / 16 测试）

### 3.1 `apps/cloud/test/m0-e2e.test.ts`（3/3 PASS）
- 单用户 Passkey + RFC 6238 TOTP 初始化、10 组一次性恢复码、永久关闭注册入口与 CSRF 防护；
- 一次性配对码兑换、真实 `cc-host` 出站 WSS 连接、30s Ping/10s Pong 保活与断线 `(host_id, seq)` 事件无损重放；
- 真实 Unix PTY / Windows ConPTY 交互式终端回显、PowerShell/Unix 关机硬拦截与 `4001` 毫秒级令牌吊销及只读审计日志。

### 3.2 `apps/cloud/test/m1-e2e.test.ts`（4/4 PASS）
- 宿主机离线任务排队、队列拖拽重排与重连后 FIFO 自动派发（`FR-OFF-01/02`）；
- 3 个隔离 Git Worktree 并发运行（`.agents/task/` 自动写入 `.git/info/exclude`）、四档权限引擎与高危审批挂起（绝不超时放行）、Diff 行内评论打包发回、Markdown 导出与分支合并清理；
- 4 大 CLI 适配器（Codex `app-server`、Claude `stream-json` + `updatedInput` 原样保留、Factory Droid ACP、Antigravity 纯 Go ACP `D36` + `D38` 模型别名归一化）协议全闭环；
- 四平台本地历史会话只读扫描、敏感信息脱敏与 60s 活跃写入锁隔离。

### 3.3 `apps/cloud/test/m2-e2e.test.ts`（2/2 PASS）
- 活跃写入中的外部会话触发 `409 Conflict` 保护，空闲外部会话通过原生 `thread/resume` / `--resume` / `session/load` 一键接管；
- GitHub `gh` 仓库浏览、托管目录克隆、Issue 一键转任务、自动草拟并推送创建 PR、PR Review 多选评论拉取远端分支修复闭环。

### 3.4 `apps/cloud/test/m3-e2e.test.ts`（4/4 PASS）
- `AGENTS.md` → `CLAUDE.md` Diff 预览确认同步、独立交叉审查产物 `.agents/task/review.md` 与回传应用；
- 内置确定性循环工作流（规划 → 实现 → 审查 `NEEDS_CHANGES` → 修复 → 审查 `PASS`，`D34` 默认不限循环）+ 限流自动切换（`FR-QUO-05`）+ 额度恢复安全点切回（`FR-QUO-06`）+ 共享额度保护（`FR-QUO-07`）；
- Codex 内置生图工具（`D27` 零外部 API Key）捕获 PNG 至 `.agents/task/assets/`、可选生图预算上限（`D34` 默认不限）、标记采用并通过多模态 ACP `image` 块传给 Antigravity；
- 5 段 Cron 自动化定时任务离线策略（`queue` / `skip`）与订阅制用量统计面板（含 `FR-USG-02` 估算免责声明）。

### 3.5 `apps/cloud/test/m4-scenarios-e2e.test.ts`（3/3 PASS — 第 14 节核心验收场景）
- **第 14.1 节场景 1**：Claude Opus 5.5 在独立 worktree 开发 → 上报 82% 预警 → 触发 429 限流 → 自动沿 `opus-5.5` 三家等价组（`D37`）在**同一 worktree** 切换至 Factory Droid `claude-opus-5-5` 并读取 `.agents/task/handoff.md` → Claude 额度恢复后在安全点自动切回 Claude Opus；
- **第 14.2 节场景 2**：选择 `默认编码团队`（5 标准角色）创建团队任务 → 真实 Go `cc-host mcp-stdio` 二进制通过 stdio 与 Cloud `/api/mcp/host` 交互调用 `tools/list` 与 `submit_plan` → 任务进入 7 列看板「计划待确认」(`plan_review`) → 用户编辑步骤并确认派发 → 设计者（Codex）通过 MCP `generate_image` 产图并标记采用 → 非阻塞 MCP `dispatch(role='implementer')` 路由至 Antigravity（`D38` 归一化 `gemini-4-carbon-high`）接收多模态 ACP `image` 块（`imageBlocks=1`）→ 子任务完成通过无状态 `resume` 唤醒父编排者（`D39`）→ Claude 额度 85% 预警触发监督者共享额度保护（`FR-QUO-07` 降级 `sonnet`/`low`），同步 `.agents/task/supervisor.md` 并执行 `post_note` & `request_changes` → 交叉审查产出 `review.md` → `POST /api/tasks/:id/pr` 推送创建 PR；
- **可选并发槽位排队（`FR-ORC-07`, `D34`）**：配置项目 `maxConcurrentTasks: 1` 后第二个任务自动进入 `queued`（`queuedOffline: false`），首个任务结束/取消后毫秒级自动出队并创建隔离 worktree。

---

## 4. Playwright UI 与触摸手势回归套件（`e2e/ui-regression.spec.ts`）

- 深/浅色设计系统 CSS Token 校验（`#111318` / `#fbfcfe`，严格对齐 `design/CC-AGENT.html`）；
- 单用户 Bootstrap TOTP 激活、10 组恢复码渲染与全局 `Cmd/Ctrl+K` 任务搜索；
- 桌面三栏工作台、`Cmd/Ctrl+Enter` 发送、统一/分栏 Diff 切换、移动端 **340ms 长按 Diff 行**添加行内评论；
- 7 列并行看板（`待办`/`计划待确认`/`进行中`/`待审批`/`待审查`/`完成`/`失败`）、经理计划确认编辑与派发、任务时间线与监督者笔记提交；
- 5 角色团队模板与循环工作流页、额度与 `opus-5.5` 备选链页、自动化与用量 `FR-USG-02` 声明；
- iOS 移动端（`390×844`）底部 5 Tab 栏、收件箱高危卡片**右滑 `>48px` 允许**与**左滑 `<-48px` 拒绝**、新建任务「单个执行器 / 团队模板」切换。

---

## 5. 架构关键决策（D1–D39）合规矩阵

| 关键决策 | 落地位置 | 验证状态 |
|---|---|---|
| **D27（零额外 API Key 内置生图）** | `host/internal/adapters/codex/codex.go` + `apps/cloud/src/capabilities/image.ts` | ✅ 已验证 |
| **D34（默认不限循环/生图/并发）** | `WorkflowStepDef.maxLoops=null`、`tasks.imageBudgetLimit=null`、`maxConcurrentTasks=null` | ✅ 已验证 |
| **D35（监督者默认 15m 定时/20m 卡住）** | `apps/cloud/src/supervisor/engine.ts` | ✅ 已验证 |
| **D36（纯 Go 直连 `agy acp --stdio` 零 Python）** | `host/internal/adapters/acp/client.go` + `antigravity/antigravity.go` | ✅ 已验证 |
| **D37（`opus-5.5` 三家等价组）** | `apps/cloud/src/quotas/routes.ts` + `workflows/engine.ts` | ✅ 已验证 |
| **D38（`gemini4-carbon` 归一化）** | `host/internal/adapters/antigravity/antigravity.go` + `normalize_test.go` | ✅ 已验证 |
| **D39（无状态 `resume` 唤醒 & Windows 服务 `.\<User>`）** | `apps/cloud/src/mcp/server.ts` + `supervisor/engine.ts` + `host/internal/service/` | ✅ 已验证 |
