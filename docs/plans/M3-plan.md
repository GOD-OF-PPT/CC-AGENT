# M3 详细技术实施计划（确定性多 Agent 协作、Codex 内置生图与自动化：S16–S19）

- **里程碑范围**：`S16`（三层上下文、`AGENTS.md` 同步、交叉审查与手动交接）、`S17`（工作流循环引擎、自动切换、安全点切回与共享额度保护）、`S18`（Codex 内置生图能力工具与多模态设计稿链路）、`S19`（Cron 定时自动化与用量统计面板）
- **需求覆盖**：`FR-CTX-01`–`04`、`FR-ORC-01`–`05`、`FR-QUO-05`–`07`、`FR-CAP-01`–`05`、`FR-SCH-01`–`02`、`FR-USG-01`–`02`、`D27`、`D33`、`D34`、`D37`、`D38`
- **资源约束**：本机零 Docker、零本地 Playwright；所有 M3 表均使用 Drizzle `pg-core` + `SCHEMA_STATEMENTS` 双驱动兼容（PGlite / PostgreSQL 16），云端 `ci-basic.yml -f milestone=M3` 验证。

---

## 1. 跨语言协议扩展（`packages/protocol` v0.4.0）

在 `packages/protocol/schemas/protocol.schema.json` 新增：

### 新增 `WSFrameType`
- `git.artifact.read`：读取 `.agents/task/<name>`（支持文本与 `assets/*.png` base64）
- `git.artifact.write`：写入 `.agents/task/<name>`（自动保证 `.agents/task/` 已在 `.git/info/exclude`）
- `git.agents_md.preview_sync`：读取仓库根目录 `AGENTS.md` 并生成目标 `CLAUDE.md` 预览 diff（只读）
- `git.agents_md.apply_sync`：用户确认 diff 后落盘写入 `CLAUDE.md`

### 新增 Payload Struct
- `ArtifactReadCommand` (`worktreePath`, `relPath`, `asBase64?`)
- `ArtifactWriteCommand` (`worktreePath`, `relPath`, `content`, `isBase64?`)
- `AgentsMdSyncCommand` (`repoPath`, `targetFiles?`)

---

## 2. Drizzle 数据库 Schema 演进（双驱动 `pg` + `PGlite`）

在 `apps/cloud/src/db/schema.ts` 与 `apps/cloud/src/db/index.ts` 新增表与字段：
1. **`tasks` 表新增字段**（`ALTER TABLE ... ADD COLUMN IF NOT EXISTS`）：
   - `auto_switch_enabled` (`boolean not null default false`)：`FR-QUO-05`
   - `safe_return_enabled` (`boolean not null default false`)：`FR-QUO-06`
   - `original_harness` (`text`)、`original_model` (`text`)
   - `image_budget_limit` (`integer`)：`FR-CAP-05`（`null` 表示不限，D34）
2. **`workflows` 表**：`id`, `slug`, `name`, `description`, `steps_json`（有序步骤配置：name/role/harness/model/effort/permissionLevel/promptTemplate/outputArtifact/loopBackToStep/maxLoops）, `is_builtin`, `created_at`, `updated_at`
3. **`workflow_runs` 表**：`id`, `workflow_id`, `task_id`, `status` (`running` | `completed` | `failed` | `paused`), `current_step_index`, `loop_count`, `auto_switch_enabled`, `started_at`, `ended_at`
4. **`step_runs` 表**：`id`, `workflow_run_id`, `step_index`, `step_name`, `session_id`, `harness`, `model`, `status`, `iteration`, `output_artifact_path`, `verdict`, `started_at`, `ended_at`
5. **`automations` 表**：`id`, `project_id`, `host_id`, `name`, `cron_expr`, `timezone`, `mode` (`task` | `workflow`), `workflow_id`, `prompt`, `harness`, `model`, `effort`, `offline_policy` (`queue` | `skip`), `enabled`, `last_run_at`, `next_run_at`, `created_at`
6. **`automation_runs` 表**：`id`, `automation_id`, `task_id`, `status` (`dispatched` | `queued_offline` | `skipped_offline` | `failed`), `note`, `triggered_at`

---

## 3. 切片明细与验收边界

### S16：三层上下文（`.agents/task/`）、`AGENTS.md` 同步、交叉审查与手动交接
- **Host (`host/internal/gitops/context.go`, `context_test.go`)**：
  - 安全的 `.agents/task/` 读写器（严禁路径穿越），自动维护 `.git/info/exclude`；
  - `PreviewAgentsMdSync` / `ApplyAgentsMdSync`：以仓库根 `AGENTS.md` 为唯一事实来源，带清晰头部注释同步生成 `CLAUDE.md`，先返回 unified diff 供用户确认再写入。
- **Cloud (`apps/cloud/src/context/service.ts` + 路由挂载在 `/api/projects/:id/sync-rules/*` 与 `/api/tasks/:id/{artifacts,handoff,cross-review}`)**：
  - 固化标准化交接摘要模板（`FR-CTX-02`：目标 / 已完成 / 剩余待办 / 关键文件 / 约束坑点）与模板变量解析器（`{{plan}}`, `{{review}}`, `{{handoff}}`, `{{diff_summary}}`, `{{assets}}`）；
  - 一键交叉审查（`POST /api/tasks/:id/cross-review`）：在同一 worktree 中以另一执行器（只读权限）独立审查当前 diff，将审查结果写入 `.agents/task/review.md` 并登记 `artifact(kind='review')`；一键回传原执行器修复（`POST /api/tasks/:id/cross-review/apply`）；
  - 一键手动交接（`POST /api/tasks/:id/handoff`）。
- **Web**：工作台右栏产物区增加「交叉审查」「一键回传修复」「手动交接」，设置/项目区增加「同步 AGENTS.md → CLAUDE.md」Diff 预览确认弹窗。

### S17：确定性循环工作流引擎、自动切换、安全点切回与共享额度保护
- **Cloud (`apps/cloud/src/workflows/engine.ts`, `routes.ts`)**：
  - 内置标准模板 **"规划 → 实现 → 审查 → 修复"**（`builtin-plan-impl-review-fix`）：Claude 规划写 `plan.md` → Codex 实现 → Droid 审查写 `review.md` → 若未包含 `VERDICT: PASS` / `审查通过` 则进入 Codex 修复并循环回到审查（默认 `maxLoops: null` 不限次数，D34，支持可选上限），通过后自动结束；
  - **自动切换（`FR-ORC-05` / `FR-QUO-05`）**：监听 `rate_limit` / 失败事件，当任务开启 `autoSwitchEnabled` 时按 `FR-QUO-04`（先查 `opus-5.5` 等价组，再查默认备选链 `gpt-6.2-sol` xhigh → `gemini4-carbon` high）自动写 `handoff.md` 并在同一 worktree 切换执行器；
  - **安全点切回（`FR-QUO-06`）**：当原首选执行器额度恢复为 `normal` 时绝不在步骤中途打断，在当前 turn 结束进入 `idle` 安全点后自动/推荐切回；
  - **共享额度保护（`FR-QUO-07`）**：提供角色优先级与降频/降级策略解析函数（`evaluateSharedQuotaPolicy`），当同一订阅处于 `warning`（≥80%）时对低优先级角色（默认 `supervisor`）自动降频 2x 或降级到轻量模型。
- **Web (`apps/web/src/features/workflows/WorkflowPage.tsx`)**：对齐 `团队模板与工作流.png` 工作流步骤画布与循环标识，支持一键运行工作流与查看步骤执行记录。

### S18：Codex 内置生图能力工具与多模态设计稿链路
- **Host (`host/internal/adapters/codex/codex.go`)**：
  - 捕获 Codex `item/completed` 中的 `imageGeneration` / `ImageGenerationThreadItem`（含 `savedPath` 或 `failure.usageLimitExceeded` + `resetsAt`），将图片安全复制到 `<worktree>/.agents/task/assets/`，上报 `file_change`（带 `artifactKind: "image"`、`relAssetPath` 与 base64 预览）；
  - 捕获 `failure.usageLimitExceeded` 联动 `OnQuotaUpdate` 标记 Codex `exhausted`（零额外 API Key，D27）。
- **Cloud (`apps/cloud/src/capabilities/image.ts`)**：
  - `POST /api/tasks/:id/capabilities/generate-image` & `edit-image`：在任务 worktree 调度专用设计者 Codex 会话生图（校验可选 `imageBudgetLimit`，默认不限 D34），登记 `artifacts(kind='image')`；
  - `POST /api/tasks/:id/artifacts/:artifactId/adopt`：标记「采用」设计稿，并支持 `POST /api/tasks/:id/artifacts/:artifactId/dispatch` 将已采用设计稿作为多模态附件（ACP `image` content block 传给 Antigravity/Droid 或 `localImage` 传给 Codex）下发给实施执行器！
- **Web (`apps/web/src/features/artifacts/DesignGalleryView.tsx`)**：像素级对齐 `设计稿网格.png`（2x2 候选网格）与 `设计稿全屏预览.png`（来源、提示词卡片、「重新生成」/「采用」按钮）。

### S19：Cron 定时自动化与用量统计面板
- **Cloud (`apps/cloud/src/automations/scheduler.ts`, `apps/cloud/src/usage/routes.ts`)**：
  - 5 字段标准 Cron 解析与定时调度器 + 手动触发端点 `POST /api/automations/:id/trigger`；目标主机离线时按 `offlinePolicy`（`queue` 入离线队列 / `skip` 记录跳过）处理；
  - `GET /api/usage/summary`：按平台、项目、天数汇总输入/输出 token、会话数、生图次数、限流次数，并固定返回 `FR-USG-02` 声明。
- **Web (`apps/web/src/features/automations/AutomationsUsagePage.tsx`)**：Cron 任务管理、执行历史记录与用量统计面板。

---

## 4. M3 验收与测试清单

1. **Go 单测**：`host/internal/gitops/context_test.go`（`.agents/task/` 读写、`AGENTS.md` → `CLAUDE.md` diff 预览与落盘）。
2. **M3 E2E 套件 (`apps/cloud/test/m3-e2e.test.ts`)**：
   - `AGENTS.md` → `CLAUDE.md` diff 预览确认与落盘；
   - 交叉审查产出 `.agents/task/review.md` → 一键回传原执行器修复；
   - 确定性循环工作流（规划 → 实现 → 审查[需修改] → 修复 → 审查[PASS]自动终止），叠加 Claude 限流自动切换至 Droid + 额度恢复安全点切回验证 + 共享额度保护降级校验；
   - Codex 内置生图产出真 PNG 至 `.agents/task/assets/` → 标记采用 → 作为多模态 ACP `image` 块发送给 Antigravity 实施；
   - Cron 自动化离线队列触发 + 用量统计面板聚合与声明校验。
3. **云端 CI 门禁**：`gh workflow run ci-basic.yml -f milestone=M3` 在 `ubuntu-latest`（PostgreSQL 16）与 `windows-latest` 全绿。
