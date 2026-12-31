# S2 区块微规格卡 · 设置中心 Batch 3「外观与偏好」

- **归属**：`SettingsModal.tsx`（`activePrimaryMenu === 'appearance'`）+ `AddToHomeScreenGuide.tsx` + `settings-modal.css`
- **关联功能树节点**：`S-5.3.1`（6 主题语义变量与 WCAG AA 对比度）、`S-5.3.2`（弹窗焦点与 2D 键盘漫游）、`S-5.3.3`（iOS Safari 防双击、320px/375px 与 PWA 安装）
- **依据**：[design-language.md](file:///E:/githome/.cc-worktrees/cc-agent-t-e63924ae/docs/design/design-language.md)（v0.5 · S1–S9, H1–H22）

---

## 1. 用户核心任务与优先级假设
1. **P1 主题风格与日夜明暗即时切换**：在 3 套视觉预设（敦煌金泥 / 宋韵禅院 / 精密单色）× 日夜明暗双境（共 6 套主题）间直观预览、键盘漫游与一键切换。
2. **P2 高频全局快捷键速览与全表直达**：桌面端快速扫读 6 项高频快捷键（`⌘J/K`, `⌘B`, `⌘,`, `⌘/`, `⌘S`, `⌘Z`），并可一键呼出完整快捷键速查表（`ShortcutsHelpModal`）。
3. **P3 PWA 主屏幕 / 桌面独立应用安装引导**：按设备环境（iOS Safari / iOS 第三方 / Android / 桌面 / 内置浏览器 / 非 HTTPS / 已 Standalone）给出精准安装状态、一键安装 CTA（`beforeinstallprompt`）或 3 步引导与地址复制反馈。

## 2. 三层信息结构（3-Tier · 严守 H1–H22）
- **Tier 1（首屏唯一焦点）**：视觉主题预设选择器（清晰色板缩略预览 + 简明气质描述 + 明确选中信号）与日夜明暗分段切换条。
- **Tier 2（常驻高频上下文）**：桌面端 6 项高频快捷键索引与「查看完整快捷键表」次级入口。
- **Tier 3（按需渐进披露）**：PWA 安装引导（`AddToHomeScreenGuide`），移除多余重复页头与内嵌 `<Card>` 4 层边框，压平为干净无套娃底色区块。

## 3. 七态矩阵与状态转换（只增不减基线）
| 状态 | 表现与恢复动作 |
|---|---|
| **Empty / Fallback** | 未知主题预设值安全回退至默认预设并保证 `.v6-theme-grid` 恰有 1 枚 `tabIndex=0` 单选项；无 `currentUrl` 时禁用复制按钮 |
| **Loading / Installing** | PWA `triggerPwaInstall` 安装中显示 `安装中…` 并锁定按钮防重入 |
| **Ready** | 6 主题实时预览 + 明暗双境 `aria-pressed` 同步 + 快捷键双栏/列表 + 3 步安装指南 |
| **Optimistic / Feedback** | 复制当前地址 2 秒内联 `.is-ok`「已复制」状态反馈；切换主题即时应用至 `documentElement` |
| **Offline / In-App / Insecure** | 检测微信/QQ/飞书/钉钉内置浏览器、非安全上下文（非 HTTPS）、Standalone 已安装态并展示对应引导横幅 |
| **Error-Recoverable** | 剪贴板写入失败呈现 `.is-fail`「复制失败」+ 错误 `FieldHint`；PWA 安装异常展示可关闭错误 `Banner` |
| **Disabled** | `beforeinstallprompt` 安装中禁用安装钮；缺少有效 URL 时禁用复制钮 |

## 4. 六维边界检查表
1. **四视口与受限容器**：`1280px`、`1024px`、`744px`、`375px`、`320px` 全零横向溢出、零碰撞、零垂直碾压；移动端 `.cc-theme-mode-seg` 与按钮全达标 `>= 44px`。
2. **六主题对比度**：6 套主题下 `.v6-theme-active-badge`、色板边框、快捷键 keycap 与 PWA 引导横幅均满足 WCAG AA。
3. **文案与字号收敛**：严格使用 v0.5 字号阶梯（消除 `AddToHomeScreenGuide.tsx` 中 `13.5px` 等非标字号），边框层深压平至 `<= 2`。
4. **键盘与无障碍**：`.v6-theme-grid[role="radiogroup"]` 支持 2D `Arrow/Home/End` 漫游（IME 229 守卫）；`button.cc-settings-disclosure-head[aria-controls="cc-settings-pwa-panel"]` 严格维持 `aria-expanded` 与延迟挂载契约。
5. **移动端触控**：`@media (hover: hover)` 防双击，所有可点元素 `>= 44px`。
6. **测试契约保护**：100% 保留 `AddToHomeScreenGuide` 的 `ol` 网格、`.cc-inline-code`、`.is-ok`/`.is-fail` 及 `SettingsModalAndPwaBoundaries.test.tsx` / `GlobalModalsAndPrimitivesBoundaries.test.tsx` 全部断言。

## 5. S3 强制 A / B 架构对比
| 维度 | 方案 A：精致单页呼吸流（微预览主题卡 + 紧凑快捷键清单 + 底部 PWA 折叠） | 方案 B：对称双子页签工作台（`主题与快捷键` / `应用安装 (PWA)` + 顶部紧凑明暗工具条） |
|---|---|---|
| **顶栏与层级** | 合并页头与明暗模式为单行顶栏（左标题、右日夜分段切换），下方 3 列微预览主题画廊 → 紧凑双栏快捷键表 → 底部扁平化 PWA 折叠抽屉 | 延续 Batch 1/2 对称工具条，拆为 2 枚子页签（`主题与快捷键` / `安装为应用 (PWA)`），工具条右侧常驻日夜明暗快切胶囊 |
| **主题卡片设计** | 3 列「真实迷你界面缩略图」预设卡（用纯 CSS 几何块直出浅/深双境微缩画布，取消冗余英文长副标与 3 行超长描述折行，改用精炼 2 行气质说明） | 横向「单列画廊条 / 宽幅陈列卡」：左侧迷你双境预览窗 + 中间主题名与完整描述 + 右侧当前使用态标识，单行扫读零卡片高度参差 |
| **PWA 安装指南** | 底部静音可折叠抽屉（保持既有 `aria-expanded` 折叠交互），展开后压平嵌套 `<Card>` 为无框分步清单 | 作为子页签 2 一键直达，首屏完整呈现设备环境检测、一键安装与 3 步地址复制引导（同时保留 `cc-settings-disclosure-head` 契约） |
| **核心优势** | 零子页签切换；明暗切换提到顶栏与主题卡同屏联动；3 列缩略预览卡一眼分辨三套审美气质 | 与 Batch 1/2 的子页签工具条全弹窗 100% 统一；PWA 安装不再被压在最底部；单列主题陈列卡在 `744px` 与长文案下最稳 |
| **主要权衡** | 底部 PWA 仍需滚动后点击展开 | 查看 PWA 安装需切一次子页签（不过本就属低频安装引导） |
