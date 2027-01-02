# S1 双源拆解与基线档案 · 设置 › 额度（Batch 3.3 · 工作流团队与流水线库）

- **范围层级**：功能级（`L2+` · Batch 3.3 最终收口：`WorkflowPage.tsx` 内部 Tab 3 `团队与流水线库` [`activeView === 'library'`]，包含「5 角色团队预设」与「流水线模板库 + 自定义步骤构建器」两大子分区；同容器 `启动流水线` 与 `执行记录` 已分别在 Batch 3.1 / 3.2 达标并锁入回归，本批完成后将 **整个 `WorkflowPage.tsx`** 锁入 `docs/design/compliant-files.json`）。
- **功能树关联节点**（`apps/cloud/src/learning/featureTree.ts`）：
  - `S-3.1.3`（`orchestration.mcp-subtasks-team.team-board-contracts`）：5 角色团队预设创建、编辑、保存、乐观锁版本冲突与占用任务删除保护。
  - `S-3.2.3`（`orchestration.goal-plan-workflows.workflow-studio-recovery`）：自定义流水线步骤编排、`noValidate` 中文校验、审查门禁与防死环拓扑回跳约束。
- **关联验证单测**：
  - `pnpm --filter @cc-agent/web exec vitest run src/features/workflows/WorkflowPage.test.tsx src/features/workflows/OrchestrationViewsBoundaries.test.tsx`
  - `pnpm --filter @cc-agent/cloud exec vitest run test/workflow-studio-boundaries.test.ts test/cross-session-acceptance.test.ts`
- **非目标护栏（Non-Goals）**：
  - 不改动团队预设乐观锁版本检验、409/404 恢复语义及自定义流水线拓扑验证后端逻辑；
  - 不改动 `theme.css` 遗留规则，全部新增样式继续收敛至 `workflow-studio.css`（`maxImportant: 0`）；
  - 不破坏 Batch 3.1 `启动流水线`（`sibling-launch`）与 Batch 3.2 `执行记录`（`sibling-runs`）已锁定的视觉与交互契约。

---

## 1. 三级功能拆解树（Batch 3.3 · `团队与流水线库`）

```text
设置 › 额度 · 工作流 › 团队与流水线库（activeView === 'library'）
├─ L0 预设库子分区顶栏
│   └─ role="tablist" aria-label="预设库子分区"（5 角色团队预设 / 流水线模板库）+ ArrowLeft/Right/Home/End & IME 229
├─ L1 5 角色团队预设（librarySubtab === 'teams'）
│   ├─ 团队选择与切换：多团队分页/目录导航 + 脏草稿切换两步确认（确认放弃修改并切至 X？）+ teamBusy 禁用锁
│   ├─ 团队生命周期操作：新建团队（行内创建框 + Esc/IME 229 隔离 + 焦点归还）、删除团队（非默认 + 两步确认 + 409 占用任务恢复）、重置、保存角色绑定（乐观锁 + 已保存回执）
│   ├─ 5 角色配置卡（[data-testid="team-role-card-{role}"]）：
│   │   ├─ 头像/角色名/HarnessBadge/渠道或宿主机标签/额度告警/权限级别（StudioSelect）
│   │   ├─ ExecutorModelEffortPicker（执行器 / 模型 / 推理强度）+ 额度/离线告警一键修复
│   │   └─ 备选降级链（+ 添加备选行内表单 Esc 隔离 + 芯片列表 + 移除备选 + 空提示，清零 fontSize: 11）
│   └─ 空态（暂无团队预设 + 刷新列表）
└─ L2 流水线模板库与自定义步骤构建器（librarySubtab === 'workflows'）
    ├─ 模板管理目录：内置模板（不可删）与自定义模板（去启动 / 复制改编 / 编辑 / 删除两步确认或「已有运行记录」禁用保护）+ 严格分页（<= 20）
    └─ 自定义流水线步骤构建器（wfEditorOpen）：
        ├─ 基础信息（名称必填 / 说明）+ 取消（脏草稿两步确认放弃）/ 唯一主提交按钮（创建流水线 / 保存修改）
        └─ 步骤列表（最多 12 步）：序号/名称/上移/下移/删除两步确认 + 执行器/模型/推理 + StepFallbackChainEditor + 角色/权限/输出产物/拓扑回跳目标/循环上限/审查门禁勾选 + Prompt 模板与变量快捷插入芯片
```

---

## 2. Before 基线高熵实测诊断（`workflow-library-before`）

- **主夹具 `workflow-library-baseline`**：`11 states`（团队就绪/24 团队高熵、模板库就绪/24 模板高熵、步骤构建器展开、空/加载/错误、`744px` 受限压力、兄弟 `启动流水线`、兄弟 `执行记录`）× `4 viewports (1280/1024/375/320)` × `6 themes` = **252 帧 + 3 交互帧**。
- **实测结果**：记录 **72 项硬门禁违规** 及多项视觉结构缺陷（`sibling-launch` 与 `sibling-runs` 均 0 违规）：

| 审计指标 | `workflow-library-before` 实测 | 根因定位（对照 Design Language v0.5） |
|---|---:|---|
| **总违规数 (`totalFailures`)** | **72** | `unpaginated_long_list: 24`（24 模板未分页）+ `small_touch_target: 48`（构建器上移/下移/删除钮 `40×44px` 宽不足 `44px`） |
| **32 团队按钮墙 & 4 列窄卡挤压** | 占去 70% 首屏高度 | `[aria-label="选择团队模板"]` 无折叠直接折出 10 行；`.cc-wf-team-grid` 在 1280px 压出 4 列窄卡导致模型名严重截断 |
| **多主按钮竞争 (`maxCta = 3`)** | **3 个** 实心 Primary CTA | 步骤构建器展开时，顶部「新建自定义流水线」+ 编辑器顶栏「创建流水线」+ 编辑器底栏「创建流水线」同屏出现 3 个实心主按钮 |
| **INV-7 遗留内联字号** | `11, 12.5, 13px` | `WorkflowPage.tsx` 团队备选空提示含唯一一处 `fontSize: 11`，阻碍整文件锁入 `compliant-files.json` |
