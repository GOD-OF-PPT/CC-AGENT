# S2 区块微规格卡 · 设置中心 Batch 4「安全与审计」

- **归属**：`SettingsModal.tsx`（`activePrimaryMenu === 'security'`）+ `SettingsPage.tsx`（`section="security"` + 补齐全部非标字号实现整文件入 `compliant-files.json`）+ `settings-modal.css`
- **关联功能树节点**：`S-5.3.2`（弹窗焦点与审计搜索 Esc 隔离）、`S-5.3.1`（6 主题 AA 对比度）、`S-5.3.3`（320/375px 移动端触控与零溢出）、`INV-6`（`LATEST_HOST_VERSION` 同步）、`INV-7`（视觉合规棘轮）
- **依据**：[design-language.md](file:///E:/githome/.cc-worktrees/cc-agent-t-e63924ae/docs/design/design-language.md)（v0.5 · S1–S9, H1–H22）

---

## 1. 用户核心任务与优先级假设
1. **P1 管理多设备登录凭证（Passkey / TOTP / 恢复码）**：随时在 iPhone / Mac / Windows 绑定新设备 Passkey、查看剩余恢复码数量、安全移除废弃设备 Passkey（最后 1 个登录因子由 `DisabledHint` 强制锁定防自锁）。
2. **P2 检索与溯源不可篡改安全审计日志**：按操作、目标、IP 或详情实时筛选审计事件，按需展开/复制 JSON 载荷，并支持分段翻页与拉取更早记录（单调序列号 `securityReqSeqRef` 防乱序覆盖）。
3. **P3 当前登录会话管理与安全退出**：明确展示当前登录身份并在二次 `ConfirmModal` 确认后安全登出。

## 2. 三层信息结构（3-Tier · 严守 H1–H22）
- **Tier 1（首屏唯一焦点）**：Passkey 绑定表单与认证凭证列表 / 审计日志检索栏与紧凑单行事件流（视图内严格最多 1 枚 Primary CTA）。
- **Tier 2（常驻上下文与安全护栏）**：登录因子保护提示、审计命中计数、当前账户会话与登出入口。
- **Tier 3（按需渐进披露）**：单条审计事件 JSON 详情（默认收起，展开后带 `复制 JSON` 与限高滚动画框），消除嵌套 `<Card>` 4 层边框与 50/50 挤压。

## 3. 七态矩阵与状态转换（只增不减基线）
| 状态 | 表现与恢复动作 |
|---|---|
| **Empty（空态）** | 无凭证 / 无审计记录展示安静空态文案；搜索无命中展示 `.cc-state-panel.is-filtered-empty` 与 `清空筛选`（自动归还焦点至搜索框） |
| **Loading（加载态）** | 初始加载提示 + 刷新按钮旋转锁 + `加载中…` / `绑定中…` / `移除中…` / 退出确认弹窗忙碌锁 |
| **Ready（就绪态）** | 清晰凭证目录（Passkey 二次确认移除 / TOTP / 恢复码余量）+ 审计事件流（`显示更多` + `加载更早记录`）+ 当前会话登出 |
| **Optimistic / Armed** | Passkey 移除 3.5s 内联二次确认（5 类触发条件自动解除武装），复制 JSON `1.8s` 内联成功回执 |
| **Error-Recoverable** | 初始加载失败同时呈现凭证与审计两个 `.cc-state-panel.is-error` (`role="alert"`) 与 `重试加载`；退出/删除/绑定异常本地化 `Banner` |
| **Disabled（禁用态）** | 仅剩 1 种登录因子时通过 `DisabledHint`（`data-tip` XOR `title`）禁用移除；`passkeyBusy` 时锁定移除防并发 |

## 4. 六维边界检查表
1. **四视口与受限容器**：`1280/1024/744/375/320` 全零溢出、零碰撞；超长 Passkey 名称、IPv6 地址、长 `targetId` 均 `overflow-wrap: anywhere` 或安全截断。
2. **六主题对比度与合规棘轮**：`SettingsPage.tsx` 彻底消除全部非标内联字号（`11/12.5/18` → v0.5 `11.5/12/16`），`0` `#hex`、`0` `!important`，整文件正式并入 `docs/design/compliant-files.json`！
3. **键盘与焦点**：3 个 `<form noValidate>` 守卫 IME 229；审计搜索框 `data-escape-trap` 严格绑定「聚焦且非空」，首次 `Escape` 仅清查询不关弹窗，`清空筛选` / `.cc-audit-clear-btn` 归还焦点。
4. **单测契约保护**：100% 保留 `SettingsModalAndPwaBoundaries.test.tsx` tests 10–14 与 `InformationHierarchyOverhaul.test.tsx` 全部断言（含 `.cc-card-header button` 刷新、2 枚 `.cc-state-panel.is-error`、`DisabledHint`、`.cc-audit-clear-btn`、`LATEST_HOST_VERSION`）。

## 5. S3 强制 A / B 架构对比
| 维度 | 方案 A：对称双子页签安全控制台（`凭证与会话` / `只读审计日志`） | 方案 B：全宽单页分层安全流（凭证目录 → 审计日志流 → 底部会话退出条） |
|---|---|---|
| **导航与全弹窗一致性** | **4/4 主 Tab 100% 统一子页签顶栏**：`凭证与会话 (N)` / `只读审计日志 (M)`，右侧按子页提供唯一聚焦动作（`刷新` / 登出） | 单页无子页签：顶部安静页头 + 刷新，下方依次纵向排布「认证凭证目录」→「审计日志全宽检索流」→「当前登录会话」 |
| **空间利用率（`1280px` & `744px`）** | 彻底消除旧版 50/50 双列挤压与高度失衡；凭证与审计各享 100% 全宽呼吸空间，40 条审计日志与超长 IPv6/JSON 零折行挤压 | 同样消除 50/50 挤压改为全宽单列；但 12 条长凭证 + 40 条日志在同页纵向堆叠，访问底部登出需滚过凭证与审计区 |
| **核心优势** | 与 Tab 1/2/3 子页签语法 100% 统一；40 条日志全宽排查最清爽；退出登录常驻「凭证与会话」首屏底部触手可及 | 零子页签跳转，一次滚动总览全部安全信息；单页结构实现更精简 |
| **主要权衡** | 查审计日志需切一次子页签（或默认定位凭证页、点击一次看日志） | 凭证多时，审计搜索框被推至下半屏 |
