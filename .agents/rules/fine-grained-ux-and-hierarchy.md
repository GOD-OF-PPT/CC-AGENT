# Fine-Grained UX, Draft Safety & V6 Information Hierarchy

Distilled from CC-AGENT desktop/mobile UX hierarchy and fine-grained interaction overhauls (`659f0f3`, `d31adc8`, `bdf6054`, `8efbf79`, `a7831f8`, `ComposerAndSettingsInteractions.test.tsx`, `InformationHierarchyOverhaul.test.tsx`, `UxHierarchyPolishV6.test.tsx`).

## 1. Zero-Loss Drafts, Stash Swap & Pull-Into-Composer Queue

- Picking a skill from the mobile `/` quick-picker must insert the skill chip while preserving any existing draft text verbatim.
- Restoring a Stash slot while the composer contains unsent text must **swap** the unsent draft into the stash store instead of overwriting or discarding it; keep drafts isolated per thread key.
- On mobile, `QueueTray` starts collapsed as a single-line summary bar (`队列 N`) to protect timeline reading space, toggles long-item expansion on click, supports atomic touch up/down reordering (`onReorderIds`), and uses **Pull-Into-Composer** editing (`is-editing-slot` stays highlighted across external WebSocket queue updates).

## 2. Caret Triggers, Shell Prefix & One-Step Standby Switch

- `detectTriggerAtCaret` must support CJK/punctuation immediately preceding `@` / `$` (`请检查@src/App`, `请用$tdd`) and mid-token caret range extension, while ignoring email addresses (`dev@example.com`), currency amounts (`$100`, `￥50.5`), and line-start Unix paths (`/Users/...`).
- `parseLeadingShellCommand` accepts single-line half/fullwidth `!` / `！` commands while rejecting multiline prompts and Markdown image syntax (`![alt](...)`).
- `ModelPicker` unifies inline reasoning effort selection and routes cross-harness selections into a one-step Pause + Handoff Standby banner without wrapping the composer toolbar; separate the composer bar into Execution controls vs. a structured `+ 工具` popover (with running `⏎` Queue/Steer policy and concise dynamic placeholders).

## 3. V6 Information Hierarchy, Progressive Disclosure & Tooltip Exclusivity

- Keep Sidebar structured into 3 tiers: Tier 1 primary/secondary CTAs (`新建会话` / `新建项目`), Tier 2 mode switch (`按状态` / `按项目`) + thread count, and Tier 3 collapsed-by-default desktop harness filters with one-click `重置筛选`, paired with the desktop rail footer (`订阅额度看板` strip + workspace views grid + Settings).
- Every button in the collapsed `52px` `.v5-desktop-mini-rail` must set `data-tip` **XOR** `title` (never both, avoiding overlapping native and CSS tooltips); `JumpPaletteModal` renders at most 1 right-side badge (`.v3-kbd` or `.v3-meta-tag`) per command row; `[SUPERVISOR_WAKE]` messages fold cleanly as internal system rows.
- Consolidate `SettingsModal` into 4 top-level menus (`模型与配额`, `宿主机与连接`, `外观与偏好`, `安全与审计`), collapse low-frequency advanced gates (Worktree setup hash gate) by default, reset `.v3-settings-content` `scrollTop = 0` on tab change, and intercept modal close with a discard `ConfirmModal` whenever preferences are dirty.
