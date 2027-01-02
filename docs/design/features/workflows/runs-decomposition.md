# S1 双源拆解与基线档案 · 设置 › 额度（Batch 3.2 · 工作流执行记录）

- **范围层级**：功能级（`L2+` · Batch 3.2：`WorkflowPage.tsx` 内部 Tab 2 `执行记录` [`activeView === 'runs'`]；同容器 `启动流水线` 已在 Batch 3.1 达标并锁入回归，`团队与流水线库` 排入 Batch 3.3）。
- **功能树关联节点**（`apps/cloud/src/learning/featureTree.ts`）：
  - `S-3.2.3`（`orchestration.goal-plan-workflows.workflow-studio-recovery`）：Workflow Studio 运行监控、安全终止、额度/中断恢复、步骤循环上限与人工放行闭环。
  - `S-3.1.3`（`orchestration.mcp-subtasks-team.team-board-contracts`）：多角色协作任务回溯与交接验收状态呈现。
- **关联验证单测**：
  - `pnpm --filter @cc-agent/web exec vitest run src/features/workflows/WorkflowPage.test.tsx src/features/workflows/OrchestrationViewsBoundaries.test.tsx`
  - `pnpm --filter @cc-agent/cloud exec vitest run test/workflow-studio-boundaries.test.ts test/cross-session-acceptance.test.ts`
- **非目标护栏（Non-Goals）**：
  - 不改动云端工作流运行状态机、`reconcilingRunIds` 重启自愈或步骤审批后端契约；
  - 不改动 `theme.css` 遗留规则，所有新增与升级样式继续沉淀在 `workflow-studio.css`（`maxImportant: 0`）；
  - 不破坏 Batch 3.1 `启动流水线`（`sibling-launch`）与 Batch 3.3 `团队与流水线库`（`sibling-library`）的布局与交互契约。

---

## 1. 三级功能拆解树（Batch 3.2 · `执行记录`）

```text
设置 › 额度 · 工作流 › 执行记录（activeView === 'runs'）
├─ R1 顶栏状态筛选与全局摘要
│   ├─ 4 态筛选 tablist（全部 / 进行中·暂停 / 已完成 / 失败·终止）+ 键盘 ArrowLeft/Right/Home/End & IME 229 防护
│   └─ 等宽数字状态摘要（运行中 / 待处理 / 已完成 / 异常计数）
├─ R2 运行记录操作与恢复闭环（严格「只增不减」）
│   ├─ 状态语义展示：formatWorkflowRunStatusLabel（运行中 / 排队中 / 待复核（原因）/ 已暂停（额度耗尽·中断·输出为空·产物写入失败）/ 已完成（人工放行）/ 执行失败 / 已终止）
│   ├─ 人工放行（reviewAction：两步确认 人工放行 → 确认放行并结束？）
│   ├─ 继续运行（handleResumeRun：paused 且 canRetryRun，即非 SAFETY_LIMIT / MAX_LOOPS_REACHED）
│   ├─ 终止工作流（handleCancelRun：运行/排队/暂停态，两步确认 终止工作流 → 确认终止？）
│   ├─ 套用重跑（handleRerunFromHistory：回填工作流/项目/标题并切回启动流水线）
│   └─ 查看任务 →（requestOpenWorkflowTask：受 teamBusy 禁用态保护）
├─ R3 步骤执行轨迹与原始诊断治理（H13 / H19 / H20）
│   ├─ 标题与裁决清洗：将原始 CLI 诊断（command_error: / allowedFiles / cc-ckpt-*）与 ALL_CAPS 枚举裁决（NEEDS_OPTIMIZATION / INFRA_ERROR / REWORK_LIMIT 等）翻译为人话摘要，原文本折叠进原生 <details>
│   ├─ 历史快照收敛：已结束记录默认折起多步明细与运行 ID，避免 20+ 张高卡片堆墙
│   └─ 单步明细：步骤序号/轮次、执行器/模型（超长 ID 安全省略 + 完整 title）、耗时、产物路径与翻译后裁决
└─ R4 7 态与分页边界（H9 / H22）
    ├─ 首次空态（去启动工作流 CTA）/ 筛选空态（切回全部记录）/ 加载态 / 加载失败重试态
    └─ 严格 12 条默认分页（优先置顶进行中与待处理，杜绝 activeRuns 顶破 20 条上限）
```

---

## 2. Before 基线高熵实测诊断（`workflow-runs-before`）

- **主夹具 `workflow-runs-baseline`**：`10 states`（常规多态、26 条高熵压力、进行中筛选、筛选空态、首次空态、加载、错误、`744px` 受限压力、兄弟 `启动流水线`、兄弟 `团队与流水线库`）× `4 viewports (1280/1024/375/320)` × `6 themes` = **228 帧 + 3 交互帧**。
- **实测结果**：Batch 3.1 `Slice 0` 使 `overflow / siblingCollision / verticalTextCrush / smallTouch / contrast / xor` 保持 `0`，但高熵数据在 `执行记录` 内部精准暴露 **918 项信息密度与层级违规**：

| 审计指标 | `workflow-runs-before` 实测 | 根因定位（对照 Design Language v0.5） |
|---|---:|---|
| **总违规数** | **918** | 集中在 `runs-stress (480)`、`runs-constrained-stress (240)`、`runs-filter-active (174)`、`runs-ready (24)` |
| **原始机器令牌/诊断泄露 (`H13`)** | **840** | `r.taskTitle` 与 `sr.verdict` 直接透出 `NEEDS_OPTIMIZATION`、`INFRA_ERROR`、`REWORK_LIMIT`、`command_error:`、`allowedFiles`、`cc-ckpt-*` |
| **每行重复实心 Primary CTA (`H22`)** | **48**（`maxCta = 3`） | 每个 `paused` 行均渲染实心 `.cc-btn-primary`（`继续运行`），多条暂停记录同屏形成主按钮墙 |
| **高卡片堆墙 (`list_row_card_wall` · H19/H20)** | **30** | 所有已结束历史记录均默认全量展开多步轨迹芯片与超长换行标题，单行突破 `170px` |
| **非 v0.5 字号与分页隐患** | `11, 12.5, 13px` / 漏超 20 条 | 遗留 `.cc-wf-trace-pill (11px)` / `.cc-wf-run-task-title (13px)`；`visibleRuns` 在高熵下可超 20 条且暴露原始 `wfrun_*` ID |
