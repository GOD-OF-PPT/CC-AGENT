# S1 双源拆解与基线档案 · 设置 › 额度（二级弹窗外壳 + 订阅额度看板 + Codex 订阅详情弹层）

- **范围层级**：功能级（`L2+` · Batch 1：`Slice 0` 二级视图弹窗跨 Tab 公共顶栏降噪骨架 + Tab `订阅额度` [`SubscriptionQuotaDashboard.tsx`] + 同目录 `S-2.4.1` 关联弹层 [`CodexQuotaInfoPopover.tsx`]；同容器其余未达标同级 Tab `用量统计` / `工作流` 排入 Batch 2 / Batch 3）
- **功能树关联节点**（`apps/cloud/src/learning/featureTree.ts`）：
  - `S-2.4.1`（`harnesses.quota-watchdog-failover.dual-pool-dashboard`）：`apps/web/src/features/quotas/`（其中 `QuotaPage.tsx` 已于 Settings Batch 1 达标入库，本批收口剩余 `SubscriptionQuotaDashboard.tsx` 与 `CodexQuotaInfoPopover.tsx`）
  - `S-5.3.2`（`observability.pwa-themes-modals`）：二级视图弹窗公共 `role="tablist"` 顶栏、焦点与 `Escape` 分层隔离
  - 关联兄弟节点（已锁定非目标 / 后续批次）：`S-5.1.1 / S-6.1 / S-6.2`（`定时自动化`，已达标联动回归锁）、`S-5.2.2`（`用量统计`，Batch 2）、`S-3.1 / S-3.2`（`工作流`，Batch 3）
- **关联验证单测**（来自功能树 `testSuites`）：
  - `pnpm --filter @cc-agent/web exec vitest run src/features/quotas/SubscriptionQuotaDashboard.test.tsx src/features/quotas/CodexQuotaInfoPopover.test.tsx src/lib/quotaDisplay.test.ts src/features/quotas/QuotaAndChannelsBoundaries.test.tsx`
- **非目标护栏（Non-Goals）**：
  - 不改动 429 自动轮转看门狗定时器（`S-2.4.2`）与跨执行器交接账本（`S-2.4.3`）；
  - 不改动已达标的 `SettingsModal.tsx` / `QuotaPage.tsx` 核心布局与业务逻辑；
  - Batch 1 不改写 `UsageAnalyticsPage.tsx`（Batch 2）与 `WorkflowPage.tsx`（Batch 3）内部实现。

---

## 1. 三级功能拆解树（功能 → 区块 → 细小能力）

```text
设置 › 额度（二级视图弹窗 + S-2.4.1 配额看板与弹层）
├─ Q0 二级视图弹窗公共外壳（App.tsx · Slice 0）
│   ├─ 4 同级视图分段页签（role="tablist"：定时自动化 / 工作流 / 订阅额度 / 用量统计）
│   ├─ 键盘漫游导航（ArrowLeft / ArrowRight / Home / End + IME 229 保护）与移动端 44px 触控可达
│   ├─ 弹窗关闭钮（Escape 隔离 + 脏草稿拦截 + 移动端 44×44px）
│   └─ 二级弹窗滚动区与兄弟 Tab 零样式污染边界（H21）
├─ Q1 订阅额度与吞吐看板（SubscriptionQuotaDashboard.tsx · Batch 1 核心）
│   ├─ Q1.1 顶部工具栏与筛选
│   │   ├─ 独立路由标题/副标题（!embedded）与嵌入式去噪顶栏
│   │   ├─ 按宿主机筛选 StudioSelect（标注当前主机 + filtering 忙态指示）
│   │   ├─ 状态/关键词快筛（高熵多账号扩展能力：全部 / 预警 / 待配套餐 + 搜索 + 重置）
│   │   └─ 动作区：跳转「Token 明细」/「备选链设置」+ 唯一 Primary CTA「同步实时额度」（polledHosts 诚实回执 + 3.5s 二次静默刷新）
│   ├─ Q1.2 四维核心概览指标条（KPI Strip）
│   │   ├─ 5h 窗口托管折算（USD + tok + 最紧 5h 订阅及重置倒计时）
│   │   ├─ 周等价总价值与回本率（月费合计 / 已选套餐周容量 / 当前约余 / 回本倍率）
│   │   ├─ 实时流式解码 TPS（活跃流式会话实时叠加）或 7 天均速 / 峰值 / TTFT
│   │   └─ 配速健康与限流预警（活跃订阅数 / 预警项数 / 最早预计触顶倒计时）
│   ├─ Q1.3 双燃尽趋势曲线（Dual Burn Timeline）
│   │   ├─ 近 5 小时 15 分钟分桶堆叠柱状图（按引擎分色 + 触摸点击/悬停/聚焦选中 aria-pressed + 读数条）
│   │   └─ 近 7 天日消耗趋势堆叠柱状图（按引擎分色 + 交互选桶 + 读数条）
│   ├─ Q1.4 分机 / 分账号多池订阅卡片与检视器
│   │   ├─ 身份头（引擎、标题、宿主机/跨主机共享、账号邮箱、套餐来源、重置卡数、回本倍率、实时 TPS、诊断说明）
│   │   ├─ 独立套餐档位选择器（StudioSelect + 切换后即时重算 + 「调预算」按钮）
│   │   ├─ 行内自定义 5h / 7天周 USD 预算编辑器（step="any"、>0 校验、IME 229 Enter 保护、非组合 Enter 提交、Esc 隔离与焦点归还、savingScopeKey 并发锁）
│   │   ├─ 套餐档位基准价值条（月费、分池 5h/周/月参考价值、满载月价值倍率、本周期约余 / 未配置引导）
│   │   ├─ 独立模型池（Antigravity 双池 / Factory Droid Standard+Core 双池 / 单池）
│   │   │   ├─ 5h / 7天周 / 30天月进度条（role="progressbar" + 匀速基准竖线刻度 pace-tick + 负余量归零）
│   │   │   ├─ 配速判定（已触顶 / 预计耗尽 / 透支 / 超前 / 储备 / 配速均衡）与卡口提示
│   │   │   ├─ 重置倒计时、日均可用 %/天、本轮实测容量、外部 CLI/IDE 消耗提示、不支持窗口说明
│   │   │   └─ 独立 Track B「实测 API 等价产出」条（托管 + 本机 CLI/桌面端来源拆解）
│   │   ├─ 单池子池芯片条（subPools）与托管流式吞吐/延迟汇总 + 分模型 TPS 列表
│   │   └─ 列表分页（> 10–12 条默认分段展开，保活当前选中项 H9）
│   └─ Q1.5 7 态面板与平台分池口径折叠参考（<details>）
│       └─ Loading / Error+重试 / Empty+立即同步 / Filtering / Syncing / CustomEditing / Guarded-Disabled
└─ Q2 Codex 订阅账户与重置卡弹层（CodexQuotaInfoPopover.tsx · S-2.4.1 同目录收口）
    ├─ 触发钮（InfoIcon + 重置卡 ×N / 自定义通道标签 + aria-haspopup/expanded）
    ├─ 桌面智能视口定位 + 滚动越界自动关闭；移动端底部抽屉 + 背景锁 + 触控滚动守卫 + Tab 焦点陷阱 + Esc 隔离焦点归还
    ├─ 异常拦截警示（rpcMismatch）、自定义通道网关/协议/本机登录对照
    ├─ 订阅账户（邮箱一键复制与状态播报、套餐方案、工作区、登录方式、有效期与临期高亮）
    ├─ 重置卡列表（可用张数、状态、发放与过期时间及临期警示、旧版主机升级提示）
    ├─ 积分与限额明细（额外积分、个人消费限额、常规额度、消费上限、限流原因、extraBuckets）
    └─ 底部同步时间 / 来源与「立即采集 / 刷新」实时回执
```

---

## 2. 现有状态与操作清单（「只增不减」核对基准 · Batch 1）

1. **二级弹窗顶栏（Slice 0）**：4 个同级 `role="tab"`（`定时自动化 / 工作流 / 订阅额度 / 用量统计`）点击切换与键盘漫游、关闭按钮。
2. **订阅额度看板（`SubscriptionQuotaDashboard`）**：
   - `按宿主机筛选订阅额度`（`StudioSelect`）与 `filtering` 状态；
   - `Token 明细`、`备选链设置`、`同步实时额度`（loading 态 + `quotasApi.refresh()` + 3.5s 静默复刷 + 离线主机诚实提示）；
   - `Banner` 错误（含重试）/ 成功通知关闭；
   - 7 态：`initialLoading`、`!data` 错误 `StatePanel`、`items.length === 0` 空态 `StatePanel`、`ready`、`filtering`、`syncingQuotas`、`customEditing`；
   - 双曲线 5h / 7d 所有柱条 `click / mouseEnter / focus` 选桶与 `aria-pressed`；
   - 每订阅独立 `StudioSelect` 切套餐、切 `custom` 打开行内预算表单、`调预算` 按钮、行内编辑 `取消`/`保存自定义额度`、IME 229 Enter 保护、Esc 隔离与焦点归还、正数小数校验；
   - 全部多池进度条（5h/周/月）、`pace-tick` 刻度、套餐价值、Track B 实测等价产出、子池、TPS 汇总与分模型数据、底部平台口径 `<details>`。
3. **Codex 订阅详情弹层（`CodexQuotaInfoPopover`）**：
   - 触发钮、关闭钮、复制邮箱钮（含复制成功/失败 `aria-live` 反馈）、底部 `刷新 / 立即采集` 钮（含状态/错误内联条）；
   - 桌面定位与滚动关闭、移动底抽屉与手势/焦点陷阱、Esc 顶层隔离与焦点归还、全部 3 个信息分区与 `rpcMismatch` / `customProvider` 分支。

---

## 3. Before 基线高熵 Stress 实测诊断（`quotas-before` + `codex-popover-before`）

- **主夹具 `quotas-baseline`**：`8 states`（含 7 态、`24` 订阅高熵 Fuzz 压力、`744px` 受限容器、已达标兄弟 Tab `定时自动化`）× `4 viewports (1280/1024/375/320)` × `6 themes` = **180 张截图** + 3 帧交互状态帧 → **1,488 项违规**。
- **弹层夹具 `codex-popover-baseline`**：`2 states`（全量账户重置卡 + 自定义通道冲突高熵）× `4 viewports` × `6 themes` = **48 张截图** → **60 项违规**。

| 审计指标 | `quotas-before` | `codex-popover-before` | 根因定位（对照 Design Language v0.5） |
|---|---:|---:|---|
| **总违规数** | **1,488** | **60** | 两大入口均未迁移至 v0.5 令牌与布局纪律 |
| **水平溢出 / 跨列碰撞** | **396**（碰撞 **156**） | **0** | 高熵长标题/诊断徽章冲破 `.cc-sub-card-titles`（`+218px`）并与右侧 `.cc-sub-plan-picker` 碰撞（`224px`）；`744px` 受限屏单屏爆发 372 处溢出 |
| **单字竖排挤压 (`H21`)** | **24** | **0** | `320px` 下 `.cc-sub-rules-summary` 内 `展开 / 收起` 缺少 `white-space: nowrap; flex-shrink: 0` 被挤成 `28.7×49.5px` 竖排面条 |
| **信息密度违规 (`H9/H13/H19`)** | **108** | **0** | ① `providerNote` 裸露 `NEEDS_OPTIMIZATION`、`HEALTHY_NOOP`、`command_error:`、`allowedFiles`（`machine_token_leak`）；② 24 张巨卡无分页纵向堆叠（`unpaginated_long_list`）；③ 视觉上单卡堆砌 15+ 彩虹徽章、故障态红底染屏（违反 S1/S2）且 5h 图 20 桶时间轴全部截断成 `05:..` |
| **移动端触控 `< 44px` (`S5`)** | **960** | **60** | ① 二级弹窗 `.cc-secondary-tabs button` 仅 `32px` 高（连带污染已达标兄弟 Tab `定时自动化` 产生 48 处触控违规）；② 20 根 `button.cc-sub-bar-col` 仅 `32px` 宽；③ `.cc-studio-select.is-input` 仅 `40px`、`cc-banner-close` 仅 `36px`；④ Codex 弹层关闭/复制仅 `40px`、底部刷新仅 `32px` |
| **嵌套边框层深 (`S6`)** | **5 层** | **3 层** | Modal → Card → PoolSection → GaugeBox → Badge/Chip 达 5 层套娃边框（规范上限 `<= 2`） |
| **非 v0.5 字号 (`S3/S4`)** | `9.5, 10.5, 11, 12.5, 13, 17.5, 18px` | `10.5, 11, 12.5px` | 脱离 `11.5 / 12 / 14 / 16 / 20` 阶梯 |
