# S1 双源拆解与基线档案 · CC-AGENT 自优化（`自动化 › 定时自动化 › CC-AGENT 自优化`）

- **范围层级**：功能级（`L2+`，外层 `AutomationsUsagePage.tsx` 中的 `activeTab === 'self_optimize'` 工作区 `SelfOptimizeWorkspace.tsx`）
- **核心关联文件**：
  - `apps/web/src/features/automations/selfopt/SelfOptimizeWorkspace.tsx`（1111 行）
  - `apps/web/src/features/automations/selfopt/SelfOptOnboardingCard.tsx`
  - `apps/web/src/features/automations/selfopt/SelfOptActionInbox.tsx`（816 行）
  - `apps/web/src/features/automations/selfopt/SelfOptPipelineAndHistory.tsx`（817 行）
  - `apps/web/src/features/automations/selfopt/SelfOptTreeAndBacklog.tsx`（1298 行）
  - `apps/web/src/features/automations/selfopt/SelfOptPolicyAndModels.tsx`
  - `apps/web/src/features/automations/selfopt/SelfOptProjectLearnings.tsx`
  - `apps/web/src/features/automations/FeatureTreePipelinePanels.tsx`（2253 行）
  - `apps/web/src/features/automations/self-optimize.css`（1465 行）
- **明确范围外（Out of Scope）**：外层其他 4 个顶级 Tab（`定时调度` / `订阅额度` / `用量统计` / `个人记忆底座`）内部内容，本次迭代不做改动。

---

## 1. 三级功能拆解树（功能 → 区块 → 细小功能）

```text
CC-AGENT 自优化工作区（SelfOptimizeWorkspace）
├─ B0 冷启动引导卡（SelfOptOnboardingCard · 仅未初始化且无运行记录时出现）
│   ├─ 目标项目选择（StudioSelect 搜索切换）
│   ├─ 处置策略选择（预览确认合入 vs 低风险自动合入）
│   ├─ 主操作：初始化并启用常驻管家 / 次操作：只读全仓扫描 / 逃生口：进入高级工作区
├─ B1 顶部上下文与主控条（Context Bar）
│   ├─ 身份与状态区：标题、在线/运行/离线徽章、System 2 标签、Cron 周期徽章、仓库/主机/模型元信息行
│   ├─ 项目切换器（StudioSelect，沙箱运行时禁用 + 未保存角色配置切换二次确认）
│   ├─ 统一分裂主按钮（Split CTA）：主钮「一键启动巡检 / 查看进度」+ 下拉菜单（功能树智能巡检 / 6 维轮巡 / 全仓扫描 / 进入常驻对话）
│   └─ 轮询降级告警条（pollDegraded 时展示重试）
├─ B2 子视图导航栏（Sub-View Tabs · 4 个子视图）
│   ├─ 概览与待办（overview）· 附待确认数量徽章
│   ├─ 问题池与功能树（explore）· 附待修数量徽章
│   ├─ 调度与 6 角色模型（config）· 附未保存修改圆点
│   └─ 项目沉淀规则（learnings）· 附待审批规则数量
├─ B3 待人工处理收件箱（SelfOptActionInbox · 常驻于概览首屏或跨视图提醒）
│   ├─ 沙箱工具提权审批卡（允许本次 / 拒绝）
│   ├─ 待确认合入验收卡（6 角色阶段回执、改动文件统计、展开 Unified Diff / 按切片筛选 Diff、一键合入、带理由退回/丢弃、批量丢弃）
│   └─ 快速提报问题输入框（直投常驻管家或自优化）
├─ B4 实时 6 角色流水线与历史记录（SelfOptPipelineAndHistory · overview）
│   ├─ 实时运行沙箱面板（6 角色进度轨、Mega-Batch 并行分片状态、基线对齐徽章）
│   └─ 历史运行列表（按全部 / 界面交互 / 全仓扫描 / 门禁拦截筛选、展开历史 Diff 与失败原因、展开全部）
├─ B5 问题池与 3 级功能树（SelfOptTreeAndBacklog · explore）
│   ├─ 一键委托管家持续清池面板（串行 1 路 / 并行 2 路 / 并行 3 路、运行中进度横幅、暂停委托、卡住项快捷筛选）
│   ├─ 3 秒分拣统计条（高优 / 中优 / 低优 / 连续 ≥3 次失败卡住项可点击筛选 + 表面分类筛选 + 搜索框）
│   ├─ 批量选择操作栏（全选当前筛选、仅选低优、仅选卡住项、批量忽略两步确认、批量重新打开、去重压缩问题池、仅试跑下一批）
│   ├─ 问题卡片列表（标题、操作按钮、问题描述、上次未合入原因、源码文件胶囊、实证摘要、4 枚底部元数据徽章、展开全部）
│   ├─ 3 级功能树面板（FeatureTreePanel：6 域 × 19 模块 × 48 切片健康度、7 态微规格卡查看、单域/单节点触发、同步功能树、跳至对应问题池）
│   └─ 6 维轮巡定向折叠面板（details 折叠、下一轮重点高亮、单维度定向扫描）
├─ B6 调度策略与 6 角色模型配置（SelfOptPolicyAndModels · config）
│   ├─ 定时开关、Cron 周期、常规处置策略与 UI 专项处置策略
│   ├─ 主执行器/模型/推理强度选择与轮转备选链
│   └─ 6 角色独立模型覆盖（Scanner / Architect / Implementer / Reviewer / Tester / Evolver）+ 未保存离开拦截
└─ B7 项目级沉淀规则与技能（SelfOptProjectLearnings · learnings）
    ├─ 状态筛选（全部 / 待批准 proposed / 已生效规则 / 项目技能）
    └─ 规则审批合入、版本修订历史回滚与归档
```

---

## 2. 现有状态与操作清单（「只增不减」核对基准）

以下所有现有状态与操作在重塑后**必须 100% 保留，不得删减**：

1. **全局与异常态**：冷启动 `SelfOptOnboardingCard`、`hostOffline` 只读禁用提示、`pollDegraded` 轮询失败重试横幅、`hasActiveOptRun` 单飞锁提示、未保存 `roleDraftDirty` 切换项目/子视图确认拦截。
2. **主控与导航**：项目切换 `StudioSelect`、Split CTA 主按钮及下拉全部触发项（智能巡检 / 6 维轮巡 / 全仓深度扫描 / 打开常驻会话）、4 子视图键盘左右方向键切换与滚动复位（`scrollSecondaryModalBodyToTop`）。
3. **收件箱与验收（B3）**：沙箱实时审批（允许/拒绝）、待确认验收卡（合入、填写退回说明并丢弃、批量丢弃两步确认、按切片查看 Diff）。
4. **问题池与功能树（B5）**：一键委托清池（`serial_1 / parallel_2 / parallel_3` 切换、启动、暂停、待确认满 3 项暂停提示、全卡住项引导筛选）、去重压缩、试跑下一批、多维筛选（状态 / 表面 / 严重度 / 卡住项 / 功能树节点联动 / 关键词搜索）、多选与批量忽略（`useConfirmArm` 3.5s）/批量重开、单条修复与忽略、功能树按域/按节点运行与同步、6 维定向扫描。
5. **配置与规则（B6/B7）**：定时开关、处置策略切换、主模型与 6 角色覆盖保存/重置、实时模型列表同步、`proposed` 学习规则批准/归档/版本历史查看。

---

## 3. 诊断发现的主要视觉与层级痛点（对照设计语言 v0）

1. **违反 S1 / S2（彩虹徽章过载）**：
   - `Context Bar` 标题行并排堆砌 3 个长句彩色 `Badge`（在线态 + `System 2 · 构建于…` + `全局 6 维巡检 0 */6 * * *`）；
   - 问题池每张卡片底部常驻 4–5 个高饱和彩色 `Badge`（严重度 + 表面带 Emoji + 处置轨道 + 状态 + 失败警告），视觉噪音远超问题标题本身。
2. **违反 S3 / S4（内联字号与样式碎片化）**：
   - `AutomationsUsagePage.tsx`（132 处内联样式）与 `FeatureTreePipelinePanels.tsx`（113 处内联样式）大量混用 `11px / 11.5px / 12px / 13px / 14px`。
3. **违反 S6（边框套娃 3–4 层）**：
   - 外层二级弹窗/卡片 → `.cc-so-panel` 带边框 → `.cc-so-delegate-bar` 带边框 → 内部统计条与问题卡片再套边框（局部达 3–4 层嵌套边框）。
4. **违反 H1 / H3 / D7（首屏控件平铺与超长按钮文案）**：
   - `SelfOptTreeAndBacklog` 在「问题池」顶部同时平铺：标题行 3 个操作钮 + 委托管家大面板 + 3 秒分拣条 + 状态筛选行 + 表面筛选行 + 搜索框 + 批量栏，首屏未看到第一条问题前已有 **5–6 行控件墙**！
   - 主按钮文案长达 15 字（「一键委托管家处理全部待修 (42)」），长段落说明直接铺在操作栏内。
