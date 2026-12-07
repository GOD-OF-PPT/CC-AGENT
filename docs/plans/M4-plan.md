# M4 详细技术实施计划（并行看板、角色团队、平台编排 MCP 与监督者：S20–S22）

- **里程碑范围**：`S20`（七列并行看板、5 标准角色体系与团队模板）、`S21`（平台编排 MCP Server、经理计划确认与无状态 `resume` 唤醒）、`S22`（监督者引擎、任务时间线与第 14 节双核心场景 E2E 验收）
- **需求覆盖**：`FR-ORC-06`–`10`、`FR-ROLE-01`–`05`、`FR-SUP-01`–`05`、`D7`、`D34`、`D35`、`D39`、第 14 节场景 1 & 场景 2
- **画板映射**：`任务看板.png`、`团队模板与工作流.png`、`经理计划确认.png`、`计划确认.png`、`监督者视图.png`、`新建任务.png`（团队模板模式）

---

## 1. 跨语言协议扩展（`packages/protocol` v0.5.0）

- 新增 `WSFrameType`：`mcp.call`（Host MCP stdio bridge → Cloud 编排 MCP Server）、`mcp.response`（Cloud → Host 关联响应）
- 新增 Struct：`McpToolCallCommand` (`tool`, `arguments`, `taskId?`, `sessionId?`)、`McpToolResultPayload` (`ok`, `result?`, `error?`)

---

## 2. Drizzle 数据库 Schema 演进（双驱动 `pg` + `PGlite`）

1. **现有表新增字段（幂等 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`）**：
   - `tasks`: `parent_task_id` (`text`), `role` (`text`), `team_template_id` (`text`)
   - `sessions`: `role` (`text`)
   - `projects`: `max_concurrent_tasks` (`integer` 默认 `null` 不限，D34)
   - `hosts`: `max_concurrent_tasks` (`integer` 默认 `null` 不限，D34)
2. **新增表**：
   - **`team_templates`**：`id`, `slug`, `name`, `description`, `roles_json`（5 标准角色槽位及主/备选执行器绑定）, `is_default`, `created_at`, `updated_at`
   - **`task_plans`**：`id`, `task_id` (unique), `status` (`pending_review` | `approved` | `rejected`), `steps_json`（子任务清单：stepNo/title/role/harness/model/effort/dependsOn/goal/subtaskId）, `feedback_note`, `created_at`, `updated_at`
   - **`supervisor_notes`**：`id`, `task_id`, `session_id`, `action` (`post_note` | `request_changes` | `pause_task` | `escalate` | `approve_milestone`), `summary`, `target_role`, `requires_confirmation`, `confirmed`, `created_at`

---

## 3. 切片明细设计

### S20：七列并行看板、5 标准角色与团队模板（`FR-ORC-06/07`, `FR-ROLE-01`–`05`）
- 内置默认团队模板 `tpl_default_coding_team`：
  - **编排者（Orchestrator）**：Claude Code · Opus（备选 Droid / Codex）
  - **设计者（Designer）**：Codex · GPT Image（内置生图，零外部 API Key）
  - **实施者（Implementer）**：Antigravity · `gemini4-carbon`（备选 Codex / Droid）
  - **审查者（Reviewer）**：Claude Code · Opus（独立会话，`FR-ROLE-05`）
  - **监督者（Supervisor）**：Claude Code · Opus（独立只读会话，`FR-ROLE-05`）
- Cloud：`apps/cloud/src/teams/routes.ts`（`/api/team-templates` CRUD + `resolveRoleExecutor(db, hostId, teamTemplateId, role)` 结合角色备选链与实时 `QuotaState` 解析执行器，`FR-ROLE-03`）+ 可选并发槽位排队守卫（`FR-ORC-07`，默认无上限 D34）。
- Web：`KanbanBoardPage.tsx`（像素级对齐 `任务看板.png` 7 列：`待办` / `计划待确认` / `进行中` / `待审批` / `待审查` / `完成` / `失败`，支持按项目/主机/角色筛选与角色头像堆叠）、`WorkflowPage.tsx` 集成 5 角色团队模板编辑（`团队模板与工作流.png`）、`NewTaskModal.tsx` 增加「团队模板 / 单个执行器」切换（`新建任务.png`）。

### S21：平台编排 MCP Server、经理计划确认与无状态 `resume` 唤醒（`FR-ORC-08`–`10`, `D7`, `D39`）
- **Cloud MCP Server (`apps/cloud/src/mcp/server.ts`)**：
  - 统一 JSON-RPC 2.0 MCP 接口（`/api/mcp` + WSS `mcp.call` 桥接），提供全部编排与监督工具：
    - 编排与能力工具：`list_agents`、`list_hosts`、`submit_plan`、`create_task`、`dispatch`（`dispatch(role=...)` 非阻塞立即返回 `subtaskId`！）、`wait_result`（带短超时）、`get_diff`、`get_artifact`、`ask_human`、`generate_image`、`edit_image`
    - 监督工具：`post_note`、`request_changes`、`pause_task`、`escalate`、`approve_milestone`
- **Host MCP Stdio Bridge (`host/cmd/cc-host/mcp.go`)**：新增 `cc-host mcp-stdio` 子命令，将本地 CLI 的 MCP stdio 请求通过既有认证 WSS / HTTP 转发至云端控制面，零额外公网入站端口。
- **经理计划确认（`FR-ORC-09`, D7）**：
  - `submit_plan` 将父任务置为 `plan_review`（`计划待确认`），落库 `task_plans` 并推送 Web Push；
  - `GET /api/tasks/:id/plan`、`PUT /api/tasks/:id/plan`（允许用户修改步骤目标/角色/执行器/依赖）、`POST /api/tasks/:id/plan/approve`（确认并按依赖并行派发无前置依赖的子任务，同时无状态唤醒编排者）、`POST /api/tasks/:id/plan/reject`（附说明退回编排者重拟）。
- **无状态按事件 `resume` 唤醒（`FR-ORC-10`, D39）**：子任务完成/失败时，通过 `sessionService.sendMessage` 复用编排者 `externalThreadId` 无状态 `resume` 唤醒并注入精简事件消息，空闲期零常驻子进程。
- **Web (`apps/web/src/features/plans/PlanApprovalPage.tsx`)**：像素级对齐桌面 `经理计划确认.png` 与移动端 `计划确认.png`，并联通移动端收件箱「计划待确认」标签页。

### S22：监督者引擎、任务时间线与第 14 节双场景 E2E（`FR-SUP-01`–`05`）
- **Cloud (`apps/cloud/src/supervisor/engine.ts`, `routes.ts`)**：
  - 挂载在团队任务上的独立只读监督者会话（`role='supervisor'`, `permissionLevel='read_only'`）；
  - 三种无状态 `resume` 唤醒触发器（`FR-SUP-02`, D35）：① 事件驱动（子任务完成、审批请求、失败、执行器切换）；② 定时检查（默认 15 分钟，仅在距上次检查 `lastEventSeq` 有推进时唤醒）；③ 卡住检测（默认 20 分钟无新进展唤醒）；
  - 生成精简进度摘要（`FR-SUP-03`：目标、计划清单、子任务状态、近期关键事件、diff 统计、额度状态，不灌入原始全量日志），自动写入 `.agents/task/supervisor.md`（`FR-SUP-05`），并结合 `FR-QUO-07` 共享额度保护降频/降级；
  - 暴露 `/api/tasks/:id/timeline`、`/api/tasks/:id/supervisor/wake`、`/api/tasks/:id/supervisor/notes`。
- **Web (`apps/web/src/features/timeline/TaskTimelinePage.tsx`)**：对齐 `监督者视图.png`（时间线图标色阶、监督者进度条、待处理卡片、添加监督笔记）。
- **第 14 节双核心场景全链路 E2E (`apps/cloud/test/m4-scenarios-e2e.test.ts`)**：
  - 完整自动化验收 **14.1 场景 1** 与 **14.2 场景 2** 全闭环！

---

## 4. M4 收官与全量三步闭环

1. **S22 完成即刻全量提交推送**（锁定全部 M0–M4 成果）；
2. **添加 `e2e/` Playwright UI 与手势回归套件（本机绝不运行浏览器，仅在 `ci-full.yml` Ubuntu Runner 执行）→ 跑通 `ci-full.yml` 100% 全绿 → 产出 `docs/test-report.md`**；
3. **提供 `scripts/verify-on-highspec-pc.ps1` + 完善 `deploy/` 与 `docs/deployment.md` → 终版推送验收**。
