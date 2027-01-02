# S1 双源拆解与基线档案 · 设置 › 额度（Batch 2 · 用量统计 `UsageAnalyticsPage`）

- **范围层级**：功能级（`L2+` · Batch 2：二级视图弹窗 Tab `用量统计` [`UsageAnalyticsPage.tsx`]；Batch 1 已完成 `Slice 0` 公共顶栏 + `订阅额度` + `CodexQuotaInfoPopover` 并锁入 `compliant-files.json`；剩余未达标兄弟 Tab `工作流` 排入 Batch 3）
- **功能树关联节点**（`apps/cloud/src/learning/featureTree.ts`）：
  - `S-5.2.2`（`observability.token-usage-analytics.usage-charts-export`）：`apps/web/src/features/usage/`
  - 关联兄弟节点（已锁定非目标 / 回归保护）：
    - `S-5.2.1`（云端 BIGINT 账本入库与单价折算后端逻辑 — Non-Goal，不改动）
    - `S-2.4.1`（`订阅额度`，Batch 1 已达标，纳入同容器兄弟 Tab 联动回归锁）
    - `S-5.1.1 / S-6.1 / S-6.2`（`定时自动化`，已达标）
    - `S-3.1 / S-3.2`（`工作流`，Batch 3）
- **关联验证单测**（来自功能树 `testSuites` 与同目录边界测试）：
  - `pnpm --filter @cc-agent/web exec vitest run src/features/usage/UsageAnalyticsPage.test.tsx src/features/usage/UsageTerminalTimelineBoundaries.test.tsx`
  - `pnpm --filter @cc-agent/cloud exec vitest run test/token-usage-analytics.test.ts`
- **非目标护栏（Non-Goals）**：
  - 不改动云端 `token_usage_ledger` BIGINT 账本入库与聚合接口（`S-5.2.1`）；
  - 不改动 `theme.css` 已有 L26700 后移动端与 `--chart-s1..s7` 静态单测契约（所有新增与升级样式放入独立合规样式表 `usage-analytics.css`，`maxImportant: 0`）；
  - 不改动 `ContextUsageRing.tsx`（会话内气泡检查器）与 `WorkflowPage.tsx`（Batch 3）。

---

## 1. 三级功能拆解树（功能 → 区块 → 细小能力）

```text
设置 › 额度 · 用量统计（UsageAnalyticsPage.tsx · S-5.2.2）
├─ U1 顶部操作栏与多维筛选控制
│   ├─ 独立视图页头（!embedded：标题 + 副标题）与嵌入式紧凑操作条（embedded）
│   ├─ 快捷操作：跳转「5h / 周订阅额度」（onOpenSubscriptionBoard）、展开/收起「单价配置 / 单价」、导出 CSV、导出 JSON、手动「刷新」（loading + 并发防乱序）
│   ├─ 时间区间分段（今日 / 7天 / 30天 / 90天 / 自定义）
│   ├─ 自定义日期区间输入（开始日期 / 结束日期，自动预填不静默回落 30 天）+ 反序校验（「起止日期反序」+「一键互换」）+ 缺起始校验（「请选择开始日期」+「填入近 30 天」）
│   ├─ 6 维辅助筛选器（聚合粒度 / 项目 / 宿主机 / 引擎 / 计费渠道与订阅分组 / 编排来源）
│   └─ 筛选生效「重置筛选」一键还原 + 局部筛选忙态指示（filtering aria-live="polite"）
├─ U2 模型单价与订阅折算配置面板（pricingOpen 可折叠受控区）
│   ├─ 顶层 Escape 分层隔离（礼让更高弹窗、ConfirmArm 与子浮层，不礼让更低层级 SettingsModal）、关闭后焦点归还触发钮、pricingBusyRef 并发锁
│   ├─ 内联加载错误告警与单步重试（不污染外层页面 Banner）
│   ├─ 自定义单价表单（noValidate + step="any" 支持微精度小数、空值/负数拦截、IME 229 Enter 保护、输入/缓存写/缓存读/输出 $/1M）
│   ├─ 已生效自定义覆盖列表 + 3500ms 两步确认删除（useKeyedConfirmArm「删除 → 确认删除？」+ 同步防双击）
│   └─ 内置公开 API 参考价表折叠区（<details>）
├─ U3 核心四维指标摘要（KPI Strip · 4 格均衡）
│   ├─ 总消耗 Token（精简 + 精确千分位 + 会话/轮次 + 均耗/轮）
│   ├─ 提示词缓存命中率（命中% + 进度槽 + 缓读 / 未缓 / 缓写拆分）
│   ├─ 实付 API 费用 BYOK（实际支出 USD + 活跃 BYOK 渠道数）
│   └─ 官方订阅等价价值（折算 USD + 限流次数 + 子会话数）
├─ U4 五维 Token 构成与时间趋势图
│   ├─ 统计口径说明 + 精确/估算轮次标签
│   ├─ 堆叠模式切换（按 Token 构成 / 按执行引擎 / 按编排来源，aria-pressed + 动态图例）
│   ├─ 五维占比条（缓存命中 / 未缓存输入 / 缓存写入 / 输出含推理）与完整图例
│   ├─ 交互式时间趋势柱状图（role="group"，点击/悬停/聚焦切换 aria-pressed，支持 30+ 密集分桶）
│   └─ 分桶详细读数条（aria-live="polite"，展示总计/五维/轮次/实付/等价）
└─ U5 五大分析维度下钻明细（role="tablist" 键盘漫游 + tabpanel 联动）
    ├─ Tab 1 引擎与渠道（byChannel 全量含零消耗与历史已删渠道 + byHarness 执行引擎汇总）
    ├─ Tab 2 模型与强度（byModel 模型名 + 引擎 + effort + 均耗 + 缓存/思考占比 + 双轨计费）
    ├─ Tab 3 项目与主机（byProject 关联主机 + byHost 在线/离线状态）
    ├─ Tab 4 编排与角色（byOrchestration 7 类编排来源 + byRole 7 类会话角色）
    └─ Tab 5 Top 高消耗（topTasks 排名 + 编排来源 + 多引擎接力徽标 + 双轨计费 + 「打开」跳转会话）
```

---

## 2. 现有状态、测试契约与操作清单（「只增不减」核对基准）

1. **交互操作全集（`usage-before` 交互清单基线）**：
   - 顶栏动作：`5h / 周订阅额度`、`单价配置`（embedded 为 `单价`）、`导出 CSV`（embedded 为 `CSV`）、`JSON`、`刷新`；
   - 时间与日期：`今日`、`7天`、`30天`、`90天`、`自定义`、`开始日期`、`结束日期`、`一键互换`、`填入近 30 天`、`重置筛选`；
   - 6 枚筛选下拉（保留 `.cc-usage-filter-select` 与各自 `aria-label`）：`聚合粒度`、`按项目筛选`、`按宿主机筛选`、`按引擎筛选`、`按计费渠道筛选`、`按编排来源筛选`；
   - 单价配置面板（保留 `.cc-usage-pricing-panel`、`form.cc-usage-pricing-grid`、`noValidate`、4 个 `step="any"` 数值输入、`保存单价`、`关闭单价配置`、`删除/确认删除？`、内联 `重试`、公开价表 `<details>`）；
   - 图表区（保留 `.cc-usage-bars-stage[role="group"]`、`.cc-usage-bar-col[aria-pressed]`、`.cc-usage-bucket-bar[aria-live="polite"]`、`.cc-usage-stack-legend`、`按 Token 构成` / `按执行引擎` / `按编排来源`）；
   - 5 维 `role="tablist"`（保留 roving `tabIndex` + `ArrowLeft/ArrowRight/Home/End` + `aria-controls` / `aria-labelledby` 绑定）与各表行（保留 `.cc-usage-trow.is-model-grid`、`.cc-usage-trow.is-top-task-grid`、双轨 `实付`/`等价`、Top 任务 `打开` 跳转钮）；
   - 7 态覆盖：`initialLoading`（`StatePanel loading`）、`!data` 错误态（`StatePanel error + 重新加载`）、内联错误 `Banner + 重试`、`empty`（空趋势/空表/一键重置）、`ready`、`filtering`（半透明忙态 + 乱序丢弃）、`refreshing`（禁用防重 + 非法自定义日期打断复位）、`pricingOpen/pricingBusy`。

---

## 3. Before 基线高熵 Stress 实测诊断（`usage-before`）

- **主夹具 `usage-baseline`**：`12 states`（含全部 5 大分析维度、24 项高熵 Fuzz 压力、30 天密集趋势、自定义日期反序告警、单价展开、空/加载/错误态、`744px` 受限容器及已达标兄弟 Tab `订阅额度`）× `4 viewports (1280/1024/375/320)` × `6 themes` = **276 张截图** + 3 帧交互状态帧 → **3,468 项违规**（其中已达标兄弟 Tab `sibling-subscriptions` 保持 **0 项违规**）。

| 审计指标 | `usage-before` 实测 | 根因定位（对照 Design Language v0.5） |
|---|---:|---|
| **总违规数** | **3,468** | `UsageAnalyticsPage` 与 `theme.css` 遗留规则全面偏离 v0.5 布局与热区规范 |
| **水平溢出 (`overflow`)** | **1,080** | ① `320px/375px` 移动端 `.cc-usage-actions` 设 `flex-shrink: 0` 导致 `导出 CSV / JSON / 刷新` 直接冲出右边界裁切；② `744px` 受限桌面容器因仅用 `@media (max-width: 820px)` 触发折叠而非 `@container`，6 列明细表与 4 列 KPI 严重挤爆（单态 240 处溢出、全部 KPI 标题被截断） |
| **信息密度违规 (`H9/H13/H19`)** | **204** | ① `providerHint` 与 `topTasks.title` 裸露 `command_error:`、`NEEDS_OPTIMIZATION`、`HEALTHY_NOOP`（120 处 `machine_token_leak`）；② 24 条渠道/模型/项目/高消耗任务无分页平铺（84 处 `unpaginated_long_list`）；③ 6 枚筛选下拉平铺占满移动端整个首屏（违反 H1）；④ 弹窗内未去噪且 `5h / 周订阅额度` 与 `保存单价` 同时出现 2 枚实心主按钮 |
| **移动端触控 `< 44px` (`S5`)** | **2,184** | 时间分段按钮（`38×36`）、图表堆叠模式按钮（`32px` 高）、30 根柱图按钮（`28.5px` 宽）、6 枚筛选下拉（`40px` 高）、5 枚维度页签（`38px` 高）、自定义日期修补钮（`34px` 高）全部不达 `44px` 触控底线 |
| **嵌套边框层深 (`S6`)** | **4 层** | Modal → Card → Table Row / Bucket Bar → Track / Badge 达 4 层套娃边框（规范上限 `<= 2`） |
| **非 v0.5 字号 (`S3/S4`)** | `9.5, 10.5, 11, 12.5, 13, 17, 18, 22px` | 存在 8 档脱离 `11.5 / 12 / 14 / 16 / 20` 阶梯的散乱字号，且 KPI 数值大面积滥用高饱和蓝/紫/绿染色（违反 S1） |
