# S1 双源拆解与基线档案 · 设置中心（`SettingsModal` 全 4 主 Tab + 3 子页签）

- **范围层级**：功能级（`L2+`，4 个同级主菜单 + `模型与配额` 内直接 `role="tablist"` 3 个子页签）
- **功能树关联节点**（`apps/cloud/src/learning/featureTree.ts`）：
  - `S-5.3.2`（`observability.pwa-themes-modals.modal-focus-escape`）：`apps/web/src/features/modals/SettingsModal.tsx`
  - `S-2.3.1`（`harnesses.catalog-channels-picker.host-catalog-channels`）：`apps/web/src/features/channels/ModelChannelsPanel.tsx` + 主机模型目录
  - `S-2.4.1`（`harnesses.quota-watchdog-failover.dual-pool-dashboard`）：`apps/web/src/features/quotas/QuotaPage.tsx`
  - `S-4.1.2`（`hosts.pairing-wss-replay.settings-offline-version`）：`apps/web/src/features/settings/SettingsPage.tsx`（Batch 2 & Batch 4）
  - `S-5.3.1 / S-5.3.3`：`apps/web/src/features/pwa/AddToHomeScreenGuide.tsx` + 6 主题设置（Batch 3）
- **合规基线**（`docs/design/compliant-files.json`）：当前 `0/4` 主 Tab、`0/3` 子页签达标。
- **本批范围（Batch 1）**：`Slice 0` 跨 Tab 公共弹窗头/导航/页头降噪骨架 + **Tab 1「模型与配额」全 3 子页签**（`自定义渠道` / `实时额度与切换` / `主机模型目录`）；其余 3 个同级 Tab 纳入联动回归夹具并排入 Batch 2–4。

---

## 1. 三级功能拆解树（功能 → 主 Tab / 子页签 → 细小能力）

```text
设置中心弹窗（SettingsModal · role="dialog" · ⌘,）
├─ S0 公共外壳与跨 Tab 基础设施
│   ├─ 弹窗顶栏（标题 + 脏守卫关闭按钮）
│   ├─ 4 主分组导航（模型与配额 / 宿主机与连接 / 外观与偏好 / 安全与审计；键盘方向键漫游 + 告警/在线计数）
│   ├─ 未保存离开拦截（ConfirmModal · pageDirty || channelDirty）
│   ├─ 焦点管理与 Esc 分层（useModalFocus + 嵌套表单/弹层/ConfirmArm 隔离）
│   └─ 切换复位（scrollTop = 0）+ ErrorBoundary 隔离 + 移动端滚动锁
├─ T1 模型与配额（models · Batch 1 核心 · 含 role="tablist" 3 子页签）
│   ├─ T1.1 自定义渠道（ModelChannelsPanel）
│   │   ├─ 顶部双新建入口（添加自定义渠道 / 添加 Droid 订阅账号）与旧版宿主机兼容提示
│   │   ├─ 空态 6 套预设模板卡片（Factory Droid / Anthropic / OpenAI / OpenRouter / DeepSeek / GLM / Ollama）
│   │   ├─ 渠道列表（>=5 条搜索筛选、启停、快速连通探测、编辑、两步确认删除、复制 Base URL、Droid 双池进度、软预算条、探活失败诊断）
│   │   └─ 专注新建/编辑表单（一键套用预设、协议/承载 CLI/鉴权、路由说明、API Key 显隐/清空、自定义请求头、探活与 /models 自动拉取导入、模型列表与单价、可折叠 Claude 槽位映射与软预算、离开二次确认与焦点归还）
│   ├─ T1.2 实时额度与切换（QuotaPage）
│   │   ├─ 顶部操作栏（5h/周订阅看板跳转、立即刷新额度、采集等待与离线告警）
│   │   ├─ 7 态面板（初始加载、加载失败 StatePanel 重试、无宿主机引导配对、无快照立即采集、模型组加载/失败/空态）
│   │   ├─ 按宿主机分组额度卡（5h 主窗口 + 周配额微进度、CodexQuotaInfoButton 账户/重置卡弹层、被动限流/软预算两步清除标记、过时快照提示）
│   │   └─ 跨引擎等价模型组 & 默认限流备选链（成员增删、缺失/停用渠道告警、拖拽与 ↑/↓ 重排、Esc 隔离内联添加框）
│   └─ T1.3 主机模型目录（catalogs）
│       ├─ 刷新全部主机模型（无在线主机时 DisabledHint）与错误横幅
│       └─ 按宿主机×引擎目录列表（来源标签、更新时间、单行刷新、模型列表展开/收起、报错提示）
├─ T2 宿主机与连接（hosts · Batch 2）
│   ├─ WS 实时连接状态与探活/重连
│   ├─ SettingsPage (hosts)：主机列表/升级命令/释放空闲锁/停止/吊销、一次性配对码、默认权限/Clone 目录/Web Push/DND
│   └─ 可折叠项目 Worktree 配置与 Setup SHA-256 哈希门禁
├─ T3 外观与偏好（appearance · Batch 3）
│   ├─ 6 套视觉主题单选卡片 + 日夜明暗分段开关
│   ├─ 高频全局快捷键网格 + 完整快捷键表入口
│   └─ 可折叠 PWA 安装指南（AddToHomeScreenGuide）
└─ T4 安全与审计（security · Batch 4）
    └─ SettingsPage (security)：Passkey 多设备绑定/两步移除（保底因子锁定）、只读审计日志检索/展开/复制/分页、退出登录
```

---

## 2. 现有状态与操作清单（「只增不减」核对基准 · Batch 1）

1. **外壳与导航**：关闭按钮、4 个主菜单、3 个子页签（`#cc-models-tab-channels / quotas / catalogs`）、未保存脏守卫 `ConfirmModal`、键盘漫游与 Esc 分层隔离、滚动复位。
2. **自定义渠道**：`+ 添加渠道`、`+ Droid 账号`、6 套空态预设、关键词筛选、每条渠道的 `启用/停用` / `测试连通` / `编辑` / `删除(3.5s 二次确认)` / `复制 Base URL`、Factory Droid 双池进度条（`role="progressbar"`）、软预算进度条、探活错误详情、完整表单全部字段与探活导入/单价/槽位/软预算/取消保存闭环。
3. **实时额度与切换**：`5h/周订阅看板` 跳转、`立即刷新额度`、宿主机无数据 `立即采集`、空主机 `前往配对宿主机`、每条额度进度条、`CodexQuotaInfoButton` 弹层、被动限流 `清除标记(3.5s 二次确认)`、等价模型组与备选链的 `↑/↓` 与拖拽排序、成员移除（保底成员保护）、内联 `+ 添加成员`（`StudioSelect` + 模型 datalist + 推理强度 + Esc 隔离）。
4. **主机模型目录**：`刷新全部主机模型`（离线 `DisabledHint`）、每行 `刷新`（离线 `DisabledHint`）、完整模型列表查看/展开收起、错误状态呈现。

---

## 3. Before 基线实测诊断（`settings-modal-before`，324 张截图，2,900 项违规）

| 指标 | Before 实测 | 根因定位（对照 Design Language v0.5） |
|---|---:|---|
| **总违规数** | **2,900** | 全 4 视口（`1280/1024/375/320`）× 6 主题基线采集实证 |
| **水平溢出 / 跨列碰撞** | **18** (`channels-form`) + `stress-quotas` 紫色长渠道徽章出界 | 表单页脚与双列网格在 `320px` 碰撞；`.cc-badge` 未限 `max-width: 100%` 导致超长渠道名冲破卡片右边界 |
| **单字竖排挤压 (`H21`)** | **18** (`channels-form`) | `.v3-channel-collapse-trigger` 右侧「收起 ▲」缺少 `white-space: nowrap; flex-shrink: 0` 被挤成 `25×34px` |
| **信息密度违规 (`H9/H13/H19/H22`)** | **1,092** | `machine_token_leak`（180：原始 `command_error:` / `INFRA_ERROR` / `allowedFiles` 直出首屏）、`list_row_card_wall`（738：渠道卡高达 `362px`、目录药丸墙 `>200px`）、`list_row_tag_clutter`（144：单行 5–6 枚彩虹徽章）、`unpaginated_long_list`（30：24 条渠道与 22 组目录无分页） |
| **对比度违规 (`S9`)** | **44**（全 4 主 Tab） | 移动端 `.cc-settings-nav-badge.is-warn` 用 `font-size: 0` + 红底黄字黑科技导致对比度仅 `1.61:1` |
| **移动端热区 `< 44px` (`S5`)** | **1,728** | 移动主导航（`38px`）、子页签（`40px`）、关闭钮（`28px`）、`.cc-mini-btn`（`32–38px`）、`.cc-input`（`40px`）、`.v4-quota-info-btn`（`36px`）、`.cc-banner-close`（`36px`）均低于 `44px` |
| **嵌套边框层深 (`S6`)** | 最深 **5 层**（`channels-form`）/ **4 层**（`quotas`） | Modal 卡片 → Card → Subbox/Well → 子列表行 → 徽章/输入框层层加框 |
| **首屏层级浪费** | `320px` 首屏 **0 条渠道可见** | 弹窗头 + 导航 + 主页头副标题 + 子页签 + 子面板长标题/46 字加密说明 + 双条黄色兼容横幅 + 搜索框叠满首屏 |
