# S1 双源拆解与基线档案 · 设置 › 自动化（`AutomationsUsagePage`）

- **范围层级**：功能级（`L2+` + `L3` 巨型文件拆分：`AutomationsUsagePage.tsx` 当前 **5,786 行** > 2,500 行阈值，S4 落地时须抽取子组件，不直接堆改单文件）
- **核心关联文件**：
  - `apps/web/src/features/automations/AutomationsUsagePage.tsx`（5,786 行：共享顶栏与标签页壳体 + `schedules` 定时任务主视图 + `evolution` 自进化记忆视图 + 共享 `renderRotationChainSection` 轮转备选链 + 挂载 `SelfOptimizeWorkspace`）
  - `apps/web/src/features/automations/selfopt/FoundationLearningsList.tsx`（564 行：`evolution` 内已部分对齐 H21/H22 的底座记忆列表）
  - `apps/web/src/features/automations/self-optimize.css`（1,465 行：共享基础样式）
  - `apps/web/src/features/automations/self-optimize-workspace.css`（1,455 行：`self_optimize` 已达标样式，须严防跨 Tab 样式污染）
  - `apps/web/src/features/automations/SchedulesHistoryAndModalStack.test.tsx`（定时任务、编辑校验、键盘 Tab 切换、ConfirmArm 解除、IME 守卫单测）
- **同容器兄弟 Tab 联动盘点**：
  - 嵌入式二级弹窗（`embeddedInSecondaryModal = true`，侧栏 `自动化` 主入口）内共 **3 个同容器兄弟 Tab**：
    1. **`定时任务 (schedules)`**（默认主视图，本次核心治理对象）
    2. **`自进化记忆 (evolution)`**（共享 `self-optimize.css` 与 `renderRotationChainSection`，基线暴露 `depth=4`、`list_row_tag_clutter`、`machine_token_leak` 及移动端 20 处 `<44px` 热区，本次同步治理）
    3. **`CC-AGENT 自优化 (self_optimize)`**（已达标组件 `SelfOptimizeWorkspace.tsx`，纳入同夹具兄弟 Tab 联动回归锁，验证零样式污染 H21 与零交互丢失）
  - 非嵌入式独立路由（`!embeddedInSecondaryModal`）另含 **`订阅额度 (subscriptions)`**（`SubscriptionQuotaDashboard`）与 **`用量统计 (usage)`**（`UsageAnalyticsPage`），外层二级弹窗兄弟视图含 **`工作流 (workflows)`**；本次保持其外部契约不变，不越界修改其内部页面逻辑。

---

## 1. 三级功能拆解树（功能 → 区块 → 细小功能）

```text
设置 › 自动化工作区（AutomationsUsagePage）
├─ A0 顶部容器壳体与页签导航
│   ├─ 页面标题与环境说明（embeddedInSecondaryModal vs standalone）
│   ├─ 同容器兄弟 Tab 分段栏（定时任务 N / [订阅额度 / 用量统计] / 自进化记忆 N / CC-AGENT 自优化 N + 待审批/待确认角标）
│   ├─ 键盘漫游导航（ArrowLeft / ArrowRight / Home / End + IME 229 保护 + 切换复位 scrollTop）
│   ├─ 手动「刷新数据」按钮（loading / disabled 态）
│   └─ 页面级单条错误/成功提示横幅（Banner + 一键重试 + 关闭按钮）
├─ A1 定时任务主视图（activeTab === 'schedules'）
│   ├─ A1.1 新建定时自动化面板（支持 4 模式）
│   │   ├─ 自动化模式（新建独立会话 task / 定时并发清池 backlog_drain / 防停守护 watchdog_task / 定时唤醒 wake_task）
│   │   ├─ 目标归属（目标项目 StudioSelect [清池按已托管自优化仓库分组] 或 目标会话 StudioSelect + 手输会话 ID 输入框）
│   │   ├─ 任务名称（必填校验 + IME Enter 防误触）
│   │   ├─ 触发方式（周期 Cron [5 段校验 + 上海时区提示] / 单次倒计时分钟数 [> 0 校验]；防停守护隐藏）
│   │   ├─ 执行参数（task：执行器/自定义渠道 + 模型 + 思考档位；backlog_drain：并行 2/3 路或串行 1 路；watchdog/wake：沿用目标会话提示）
│   │   ├─ 宿主机离线策略（queue 排队补跑 / skip 跳过；防停守护隐藏）
│   │   ├─ 触发指令 textarea（选填，留空默认使用任务名称）
│   │   └─ 提交区（表单错误提示 + 缺名称提示 + 主按钮「创建定时任务」+ 同步双提 ref 锁）
│   ├─ A1.2 已配置的定时任务列表（7 态 + 分页 + 筛选）
│   │   ├─ 列表 7 态：initialLoading / loadFailed+重试 / empty 引导 / ready / editing / rowBusy / armedDelete
│   │   ├─ 任务条目信息：名称、模式、清池并发、运行中/已暂停、目标宿主机离线告警、执行次数/上限、Cron 或单次时间、引擎/渠道、离线策略、上次执行时间
│   │   ├─ 目标直达：目标会话跳转（onOpenTask）、查看问题池与清池进度（切至 self_optimize › explore）、内部只读洗炼载体标识（t-foundation-*）
│   │   ├─ 条目操作：编辑定时规则（aria-expanded）、暂停/启用、立即触发、删除（useKeyedConfirmArm 3.5s 两步确认 + Esc 取消 + 切 Tab/忙态/消失自动解除）
│   │   └─ 行内编辑表单（scheduleDraft）：Cron 5 段校验（@once 隐藏）、触发指令 <= 20,000 字、dirty 上报 onDirtyChange 拦截离开、保存/取消
│   └─ A1.3 近期触发记录流（runs > 0 时呈现）
│       ├─ 触发状态（dispatched / revived / woken / healthy_running / queued_offline / skipped_* / failed / error）
│       ├─ 归属定时任务名、触发说明（须翻译/折叠原始 CLI 报错与大写枚举码）、触发时间
│       ├─ 关联跳转（「打开任务 →」或「查看问题池 →」）
│       └─ 分页控制（默认 12 条 + 「展开全部 (N)」/「收起」aria-expanded）
├─ A2 同容器兄弟 Tab · 自进化记忆（activeTab === 'evolution'）
│   ├─ A2.1 System 1 头部与洗炼动作
│   │   ├─ 在线/调度状态、自动后台洗炼开关（aria-pressed）、AI 洗炼运行/完成/失败回执与兜底提示
│   │   └─ 主操作「AI 模型洗炼 (待洗炼数)」+ 次操作「运行历史清洗洗炼」
│   ├─ A2.2 底座洗炼模型与共享轮转备选链
│   │   ├─ 生效模式切换（持久化绑定底座 / 仅本次临时改选 aria-pressed）+ 「刷新实时模型」
│   │   ├─ 多宿主机选择、执行器/订阅渠道、模型（支持自定义输入）、思考档位 + 未安装 CLI 快速切宿主机提示 + 配额已满提示
│   │   └─ 共享轮转备选链（0–5 顺位、健康/重复/同池/接管状态、清理重复顺位、自动富余池兜底 aria-pressed、+ 添加备选、顺位 ↑/↓/移除）
│   ├─ A2.3 记忆资产统计、槽位治理与路由先验
│   │   ├─ 5 项全局指标（个人风格 / 表达缺陷转译 / 盲区护栏 / 跨项目技能 / 清洗物料与待洗炼数）
│   │   ├─ 首轮核心槽位预算（X/14、领域动态挂载、按需全局技能）+ 「跨项目共性晋升」+ 「刷新跨引擎胜率」
│   │   ├─ 跨引擎胜率与路由先验折叠区（MGM 图式对比）+ 近期底座定时洗炼记录 + 全项目自动注入范围说明
│   ├─ A2.4 底座记忆审阅列表（FoundationLearningsList）
│   │   └─ 6 分类筛选、批量全选/仅选待审/可执行门禁/高置信度、批量生效/两步归档、单条生效/归档/提案详情/版本谱系回滚、12 条分页
│   └─ A2.5 全项目日常清洗关联物料流（episodes）
│       └─ 「快速规则归并 (待处理数)」、空态引导、因果弧列表（含全局/项目、待洗炼/已转化/已跳过、信号摘要）
└─ A3 同容器兄弟 Tab · CC-AGENT 自优化（activeTab === 'self_optimize'）
    └─ 完整委托给已达标组件 SelfOptimizeWorkspace（回归验证零样式污染与共享轮转链一致性）
```

---

## 2. 现有状态与交互清单（「只增不减」基准）

以下所有状态、事件处理器、无障碍属性与边界在改造后 **100% 保留**：

| 区块 | 必须保留的交互与状态 | 触发/反馈/取消与桌面-触屏差异 |
|---|---|---|
| **顶栏 Tab** | `role="tablist"`、`role="tab"`、`aria-selected`、`aria-controls`、roving `tabIndex`、`ArrowLeft/Right/Home/End`、`刷新数据` | 键盘左右/Home/End 切换并聚焦目标 Tab（守卫 IME 229）；切换复位 `.v3-secondary-modal-body` `scrollTop = 0` |
| **新建定时任务** | 4 模式切换（联动默认 Cron & 离线策略 & 清池默认项目/名称）、Cron/倒计时切换、5 段 Cron 与 `>0` 分钟校验、目标会话自动填充名称、IME Enter 防误触、同步 `createSubmittingRef` 双提锁 | 名称为空禁用提交并给出 `FieldHint` + `data-tip`；提交中显示 `loadingLabel="创建中…"`；校验错误以 `role="alert"` 展示 |
| **任务列表操作** | `编辑定时规则`（`aria-expanded`，编辑时锁定其他行操作）、`暂停/启用`、`立即触发`、`删除`（`useKeyedConfirmArm` 3.5s 两步确认，`Esc` 取消，切 Tab/忙态/条目移除自动 disarm）、目标会话/问题池跳转 | 行内编辑校验 Cron 5 段与指令 `<= 20,000` 字；`scheduleDirty` 上报 `onDirtyChange` 防误关弹窗；失败保留草稿 |
| **近期触发记录** | 10 种运行状态语义展示、归属任务名、触发时间、跳转任务/问题池、默认 12 条 + `展开全部`/`收起`（`aria-expanded`） | 原始 CLI 报错与大写枚举码压缩为人话摘要，原文折叠至行内 `诊断详情` `<details>`，不丢失诊断可读性 |
| **自进化记忆** | `自动后台洗炼` (`aria-pressed`)、`AI 模型洗炼`、`运行历史清洗洗炼`、`持久化绑定/仅本次临时改选` (`aria-pressed`)、`刷新实时模型`、宿主机/执行器/模型/档位、未安装 CLI 快速切机、轮转链（清理重复/自动富余池兜底 `aria-pressed`/添加/↑/↓/移除）、`跨项目共性晋升`、`刷新跨引擎胜率`、路由先验、洗炼记录、`FoundationLearningsList` 全部筛选/批量/单条/版本回滚、`快速规则归并` | 移动端所有 `StudioSelect`、按钮、复选框及横幅关闭键热区 `>= 44×44px`；批量与单条归档均为 3.5s 两步确认 |

---

## 3. Before 基线高熵 Stress 实测诊断（`automations-before`）

- **采集命令**：`visual:capture --fixture automations-baseline --themes all --baseline --out .agents/task/visual/automations-before`
- **覆盖矩阵**：`10 states`（含 `26` 条 Fuzz 定时任务 + `28` 条 Fuzz 触发记录 + `744px` 受限容器 + `24` 条底座记忆 + `24` 条因果弧物料 + `3` 顺位轮转链 + 兄弟 Tab 自优化）× `4 viewports (1280/1024/375/320)` × `6 themes` = **240 张截图** + `3` 帧交互状态帧。
- **硬门禁实测结果（Before）**：**852 项违规（FAILED）**

| 审计指标 | Before 实测值 | 违规根因定位（对照 Design Language v0.5） |
|---|---|---|
| `densityViolationsCount` | **432** | ① `schedules-stress` 26 条定时任务**无分页**（`unpaginated_long_list`，违反 H9）；② 触发记录与底座洗炼记录直接裸露 `command_error:`、`INFRA_ERROR`、`NEEDS_OPTIMIZATION`、`TOUCHED_57_FILES`、`bug_boundary:MEGA_11`（`machine_token_leak`，违反 H13/H19）；③ `evolution` 堆叠 3 个同构外框 `<Card>` 且内部彩虹胶囊/代码标签泛滥（`list_row_tag_clutter`，计数 44，违反 S1/S6/H19） |
| `smallTouchTargetsCount` (`< 44px`) | **420** | ① 移动端 `button.cc-studio-select.is-input` 仅 `40px` 高；② `button.cc-banner-close` 仅 `36×36px`；③ 轮转链 `↑`/`↓` 按钮仅 `30.9px` 宽；④ `evolution` 内 `FoundationLearningsList` 复选框脱离 `.cc-so-workspace` 作用域回退为 `18×18px`（违反 S5） |
| `maxBorderNestingDepth` | **3（定时任务） / 4（自进化记忆）** | `Card` 嵌套带框 `well` 面板再嵌套带框轮转顺位卡与胶囊（违反 S6 `<= 2` 层） |
| `nonV0FontSizes` | `11, 12.5, 13, 13.5, 18px` | 大量内联 `style={{ fontSize: ... }}` 脱离 v0.5 阶梯（`11.5 / 12 / 14 / 16 / 20`，违反 S3/S4） |
| 纵向失控高度 (`stageHeightPx`) | `1280px`: **4,038px** / `744px`: **6,065px** / `320px`: **11,631px** | 新建大表单在桌面默认展开占掉首屏 480px+；26 条无分页任务墙 + `evolution` 前置 1,000px 配置墙将高频内容挤出首屏 |
