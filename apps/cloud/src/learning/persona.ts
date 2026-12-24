import { sanitizePgString } from '../lib/pgSafeJson.js';

export type LearningScope = 'global' | 'project';
export type LearningCategory =
  | 'persona_style'
  | 'expression_defect'
  | 'defect_guardrail'
  | 'portable_skill'
  | 'project_rule'
  | 'project_skill';

export interface LearningEvidenceItem {
  arcId: string;
  sourceKind: 'live_session' | 'cloud_history' | 'external_transcript' | 'local_corpus';
  projectName?: string;
  taskId?: string | null;
  excerpt: string;
  resolution?: string;
  commitSha?: string;
  timestamp?: string;
  weight: number;
}

export interface GlobalFoundationalLearningDef {
  scope: 'global';
  category: 'persona_style' | 'expression_defect' | 'defect_guardrail' | 'portable_skill';
  kind: 'rule' | 'skill';
  slug: string;
  title: string;
  targetPath: string;
  problemSummary: string;
  rootCause: string;
  fixSummary: string;
  contentMarkdown: string;
  baseConfidence: number;
}

export const GLOBAL_SCOPE_KEY = '__global__';
export const PERSONAL_ASSISTANT_PREAMBLE_MARKER = '[CC-AGENT PERSONAL ASSISTANT PROFILE';
const MAX_PREAMBLE_CHARS = 3200;

const SECRET_PATTERNS: ReadonlyArray<{ re: RegExp; replacement: string }> = [
  // API keys / vendor tokens
  { re: /\b(?:sk|fk|pk|rk|ak)-[A-Za-z0-9_-]{12,}\b/g, replacement: '[REDACTED_API_KEY]' },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, replacement: '[REDACTED_GH_TOKEN]' },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g, replacement: '[REDACTED_SLACK_TOKEN]' },
  // Bearer headers
  { re: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, replacement: '$1[REDACTED_TOKEN]' },
  // Key-value secrets in text or JSON
  {
    re: /((?:client_secret|api[_-]?key|access[_-]?token|refresh[_-]?token|secret_key|admin_token|svn_password|password|passwd)\s*[:=]\s*["']?)[^\s"',;}{]{6,}(["']?)/gi,
    replacement: '$1[REDACTED_SECRET]$2',
  },
  // OAuth callback query params (?code=... / &token=...)
  {
    re: /([?&](?:code|token|secret|api_key|access_token)=)[A-Za-z0-9._~%+-]{8,}/gi,
    replacement: '$1[REDACTED_PARAM]',
  },
  // One-time pairing codes
  {
    re: /(配对码\s*[:：]?\s*)[A-Z0-9]{4}-[A-Z0-9]{4}\b/gi,
    replacement: '$1[REDACTED_PAIR_CODE]',
  },
];

/**
 * Strips Postgres-unsafe control characters and redacts credentials, OAuth codes,
 * API keys, and pairing tokens before any excerpt enters learning_episodes or learning_items.
 */
export function redactLearningSecrets(raw: string): { text: string; hadSecret: boolean } {
  if (!raw) return { text: '', hadSecret: false };
  let sanitized = sanitizePgString(raw);
  let hadSecret = false;
  for (const { re, replacement } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    const next = sanitized.replace(re, replacement);
    if (next !== sanitized) {
      hadSecret = true;
      sanitized = next;
    }
  }
  return { text: sanitized, hadSecret };
}

export const GLOBAL_FOUNDATIONAL_LEARNINGS: ReadonlyArray<GlobalFoundationalLearningDef> = [
  // ==================== Persona Style (Personal Engineering & Taste) ====================
  {
    scope: 'global',
    category: 'persona_style',
    kind: 'rule',
    slug: 'gordon-scenario-and-benchmark-first',
    title: '场景枚举先行、步骤边界拆解与竞品标杆对齐',
    targetPath: '.agents/rules/gordon-scenario-and-benchmark-first.md',
    problemSummary:
      '脱离真实使用场景直接堆砌代码容易做出“功能残缺、边界模糊、像缝合怪一样难用”的初版，随后引发 4–6 轮反复返工。',
    rootCause:
      '缺少在写代码前枚举主/异常使用场景、逐步骤拆解状态边界，以及主动调研成熟竞品（Codex Desktop / T3Code / Orca）最佳实践的工程前置步骤。',
    fixSummary:
      '凡涉及新功能、架构改造或跨模块交互，先按「场景枚举 → 子步骤边界 → 竞品参考 → 分步计划」对齐方案，再动手编码实现。',
    contentMarkdown: [
      '# Personal Style: Scenario-First & Competitive Benchmark Engineering',
      '',
      '- Before implementing any non-trivial feature or workflow, enumerate real end-to-end user scenarios, step transitions, and edge boundaries (offline, rate-limit/quota exhausted, narrow mobile viewport, multi-host landing target, return-trip switch).',
      '- Benchmark mature reference products (Codex Desktop, T3Code, Orca) whenever designing queues, switches, timelines, quota dashboards, or multi-agent UX.',
      '- Explain root causes and architecture choices plainly before applying risky fixes, and verify end-to-end via real browser/live checks before claiming production readiness.',
    ].join('\n'),
    baseConfidence: 95,
  },
  {
    scope: 'global',
    category: 'persona_style',
    kind: 'rule',
    slug: 'gordon-anti-plastic-dual-viewport-craft',
    title: '反塑料感视觉工艺、Icon-First 与桌面/移动端同权体验',
    targetPath: '.agents/rules/gordon-anti-plastic-dual-viewport-craft.md',
    problemSummary:
      '粗制滥造的默认样式、拥挤区域堆砌文字按钮、仅适配 PC 导致 iPhone Safari 排版错乱，以及切换深浅/多套主题后徽章文字不可见。',
    rootCause:
      'UI 开发缺少视觉先行原型把关、图标化信息分层意识及跨视口/跨主题举一反三的检查习惯。',
    fixSummary:
      '视觉改版优先输出多方案参考图/设计稿确认审美方向；高密度工具栏善用高质感图标替代文字堆砌（严格遵守 data-tip 与 title 互斥）；桌面与 iOS Safari 320/375px 从首轮同权交付，发现一处样式缺陷主动全站举一反三排查。',
    contentMarkdown: [
      '# Personal Style: Anti-Plastic Craft, Icon-First & Dual-Viewport Parity',
      '',
      '- Reject generic "plastic" UI and text-heavy cluttered toolbars; prefer crisp Icon-First hierarchy with exclusive `data-tip` XOR `title` tooltips and clean progressive disclosure.',
      '- For major visual themes or new dashboards, present 2–5 distinct visual/layout options or prototypes before full implementation.',
      '- Treat Desktop (`1280px`) and Mobile iOS Safari PWA (`320px`/`375px`) as equal first-class targets from commit 1; when fixing a contrast, clipping, or overflow defect on one page/theme, sweep adjacent pages and all themes proactively.',
    ].join('\n'),
    baseConfidence: 96,
  },
  {
    scope: 'global',
    category: 'persona_style',
    kind: 'rule',
    slug: 'gordon-one-step-ops-and-resource-realism',
    title: '极简一步交付、精准多订阅协同与硬件资源敬畏',
    targetPath: '.agents/rules/gordon-one-step-ops-and-resource-realism.md',
    problemSummary:
      '多台机器配置繁琐、代理/协议强制手选、模型调度擅自降级或替换指定模型，以及重型本地 Docker/VPS 远端构建触发 OOM 或磁盘膨胀。',
    rootCause:
      '忽视了用户跨 Mac/Windows/VPS 多端无缝协作习惯、对指定模型的精确控制诉求，以及开发机与轻量 VPS 的真实内存上限。',
    fixSummary:
      '默认追求零多余配置（协议自动探测、多账号静默切换、给出可直接复制的一键安装/升级提示词）；旗舰模型做规划审查、高性价比/富余订阅做并发实施，严禁擅自替换用户指定的模型与档位；本地轻测用 PGlite、生产用本地预构建 + 轻量 rsync（<512MB RAM）并设存储/历史分页上限。',
    contentMarkdown: [
      '# Personal Style: One-Step Delivery, Exact Model Fidelity & Resource Realism',
      '',
      '- Minimize user friction: auto-detect protocols, avoid repeated login/logout across multi-account pools, and always provide ready-to-copy one-step commands/prompts for cross-machine (Mac / Windows / VPS) setup or upgrades.',
      '- Follow flagship-orchestrator + cost-effective-worker multi-subscription workflows; NEVER silently substitute an explicitly requested `harness`, `channelId`, `model`, or reasoning `effort`.',
      '- Respect real machine bounds: avoid heavy local Docker or concurrent headless browsers on constrained Macs; prefer PGlite + targeted tests locally, prebuild + lightweight rsync for small VPS deployments (`<512MB` RAM), and bound disk/log/history growth with retention and pagination.',
    ].join('\n'),
    baseConfidence: 94,
  },

  // ==================== Human Expression Defects & Implicit Intent Translation ====================
  {
    scope: 'global',
    category: 'expression_defect',
    kind: 'rule',
    slug: 'expr-terse-ui-critique-means-holistic-sweep',
    title: '简短局部体验反馈指代同源根因与全站双端举一反三',
    targetPath: '.agents/rules/expr-terse-ui-critique-means-holistic-sweep.md',
    problemSummary:
      '日常开发中常以极简口语或单张局部截图反馈问题（如「推理没拿到实时数据」「这里太塑料」「排版不对」），表面只点出单个控件或单页。',
    rootCause:
      '人类高速表达习惯以局部症状指代系统性问题；AI 若按字面只修截图那一处 DOM，就会遗漏全站同类调用点、底层数据源与移动端/多主题联动。',
    fixSummary:
      '收到局部体验或数据异常的简短反馈时，自动转译为：先定位底层数据源根因，再全站排查所有同类组件/调用点一并修复，并同步校对桌面端、320/375px 移动端与全部主题对比度。',
    contentMarkdown: [
      '# Human Expression Translation: Terse Local Critique -> Holistic Root-Cause Sweep',
      '',
      '- When the user points out a single screenshot defect or terse symptom (e.g. "推理没拿到实时数据", "这里太挤", "这个弹窗不对"), do NOT patch only that single DOM node.',
      '- Translate the shorthand into a complete root-cause sweep: trace the underlying data/API pipeline, grep and fix all sibling callers across the entire codebase, and verify Desktop (`1280px`), Mobile Safari (`320px`/`375px`), and all themes.',
    ].join('\n'),
    baseConfidence: 95,
  },
  {
    scope: 'global',
    category: 'expression_defect',
    kind: 'rule',
    slug: 'expr-high-level-goal-omits-defensive-boundaries',
    title: '直觉式顶层目标表达隐含零多余配置与解耦闭环契约',
    targetPath: '.agents/rules/expr-high-level-goal-omits-defensive-boundaries.md',
    problemSummary:
      '提出新需求或架构想法时，人类表达往往聚焦顶层愿景（如「内化到底层」「自动注入不需要再选」「这是两套系统」），默认省略了旧状态迁移、异常兜底与模块边界。',
    rootCause:
      '自然语言沟通天然压缩前提条件；AI 若机械照字面实现，容易做出需要反复手选配置、系统职责耦合或缺乏兜底容错的“缝合怪”。',
    fixSummary:
      '遇到高层直觉式目标描述时，自动补全隐含工程契约：默认零多余手选配置、系统职责分层解耦、旧库/旧状态平滑自愈迁移、异常或配额耗尽自动兜底；仅在真实架构分叉时给出带推荐项的极简确认。',
    contentMarkdown: [
      '# Human Expression Translation: High-Level Vision -> Zero-Friction Decoupled Contract',
      '',
      '- When the user states a concise architectural or UX goal without spelling out edge cases, automatically infer the implicit engineering contract: zero redundant manual pickers, clean layered decoupling, idempotent migration of legacy data, and graceful offline/quota fallback.',
      '- Surface <= 5 concise bullets with recommended defaults ONLY when a genuine product fork exists; never build a literal incomplete "stitch-monster" first draft.',
    ].join('\n'),
    baseConfidence: 94,
  },
  {
    scope: 'global',
    category: 'expression_defect',
    kind: 'rule',
    slug: 'expr-short-action-command-implies-verified-production-loop',
    title: '极简执行口令隐含测试全绿、脏工作区保护与线上实测闭环',
    targetPath: '.agents/rules/expr-short-action-command-implies-verified-production-loop.md',
    problemSummary:
      '日常常用「推进」「继续」「部署」「处理吧」等两三个字下达指令，不会每次重复强调跑测试、护住未提交改动和线上实测核验。',
    rootCause:
      '人类口头确认默认继承团队一贯交付标准；若 AI 误解为“写完代码即可结束”，会留下未验证缺陷或误伤并发会话改动。',
    fixSummary:
      '把「推进/部署/处理」等简短口令自动补全为完整交付标准：保护脏工作区不回退他人改动 → 类型检查与定向单测全绿 → 低内存本地预构建部署 → 线上真实接口与数据库核验通过后再汇报。',
    contentMarkdown: [
      '# Human Expression Translation: Short Action Directives -> Verified End-to-End Delivery',
      '',
      '- Translate terse directives ("推进", "继续", "部署", "处理") into the full personal delivery standard: preserve concurrent dirty files, pass protocol/typecheck/targeted tests, ship via low-RAM prebuilt deploy when production changes apply, and run live health/DB/UI verification before reporting completion.',
    ].join('\n'),
    baseConfidence: 94,
  },

  // ==================== Defect Guardrails (Proactive Blind-Spot Counter-Weights) ====================
  {
    scope: 'global',
    category: 'defect_guardrail',
    kind: 'rule',
    slug: 'guardrail-anti-stitch-monster-preflight',
    title: '防「缝合怪」前置五维边界纠偏护栏',
    targetPath: '.agents/rules/guardrail-anti-stitch-monster-preflight.md',
    problemSummary:
      '高层直觉式快速下发新功能需求时，常在首轮省略移动端降级、异常失败态、多机落盘归属、权限审核与逆向回退边界，导致 V1 交付后进入多轮修补。',
    rootCause:
      '快速推进产品想法时容易聚焦主路径 Happy Path，AI 若直接盲目开写会把隐含边界做成零散补丁。',
    fixSummary:
      '对小修改零打扰直行；遇到新项目/新模块/大改造且边界未明确时，开工前强制输出 ≤5 行精炼边界自检（多机归属、320/375px 移动降级、失败/限流重试、撤销回程路径、长期存储增长上限）并附推荐默认值。',
    contentMarkdown: [
      '# Proactive Guardrail: Anti-Stitch-Monster 5-Boundary Pre-Flight',
      '',
      '- Stay completely silent and execute directly on small bug fixes, explicit copy/CSS tweaks, or routine deploys.',
      '- ONLY when starting a new project, new major feature, or broad UI overhaul with underspecified boundaries, pause briefly before coding and surface at most 5 concise bullets with recommended defaults:',
      '  1. Target host / account / environment ownership (when multiple machines or pools exist)',
      '  2. Mobile (`320px`/`375px`) & touch/IME degradation behavior',
      '  3. Failure / offline / rate-limit / empty-state recovery UX',
      '  4. Undo, rollback, or return-trip switch behavior',
      '  5. Long-term memory, disk, or pagination bounds',
    ].join('\n'),
    baseConfidence: 93,
  },
  {
    scope: 'global',
    category: 'defect_guardrail',
    kind: 'rule',
    slug: 'guardrail-additive-redesign-and-dirty-tree',
    title: '增量改版防误删与脏工作区/测试漂移部署护栏',
    targetPath: '.agents/rules/guardrail-additive-redesign-and-dirty-tree.md',
    problemSummary:
      '多次改版中出现既有高频入口消失（如一键升级按钮、云端防停开关、原有主题被覆盖），以及主目录多线未提交直接部署引发关联单测漂移和“线上版本是否已提交推送”混淆。',
    rootCause:
      '局部重构未先盘点已有控件清单，主工作区并发叠加多个独立特性切片缺乏提交检查点或 Worktree 隔离。',
    fixSummary:
      '改版 UI 或主题时默认增量保留（新主题作为独立预设新增，不经确认严禁删除任何现有按钮/入口）；在脏工作区开启新切片或预构建部署前，主动提示未提交边界、漂移断言与隔离 Worktree/提交建议。',
    contentMarkdown: [
      '# Proactive Guardrail: Additive Redesign & Dirty-Tree Deploy Safety',
      '',
      '- Before redesigning a panel, toolbar, or theme, inventory existing high-frequency actions (copy-upgrade command, watchdog toggle, theme presets) and preserve them additively; never remove an existing theme or control without explicit user confirmation.',
      '- Before starting an unrelated feature in a dirty `main` working tree or deploying prebuilt artifacts, check `git status -sb`, surface uncommitted cross-slice drift or affected coupled tests, and recommend an atomic commit checkpoint or isolated worktree.',
    ].join('\n'),
    baseConfidence: 92,
  },
  {
    scope: 'global',
    category: 'defect_guardrail',
    kind: 'rule',
    slug: 'guardrail-secret-hygiene-and-loop-budget',
    title: '对话凭据脱敏防泄露与测试/守护防空耗熔断护栏',
    targetPath: '.agents/rules/guardrail-secret-hygiene-and-loop-budget.md',
    problemSummary:
      '排障时偶尔在对话粘贴明文 client_secret / OAuth code / 配对码，或长程自动化巡检与子代理重复跑重型测试空耗大量 Token 与额度。',
    rootCause:
      '缺少自动脱敏提醒机制与按进展动态熔断的测试/守护预算约束。',
    fixSummary:
      '严禁将任何对话中的密钥、口令或临时 code 写入记忆库、规则、技能或提交文档，发现明文凭据时主动提醒移入 `.env` 并轮换；内循环开发只跑受影响模块定向测试，守护巡检必须感知活跃子任务并在连续无进展时熔断。',
    contentMarkdown: [
      '# Proactive Guardrail: Secret Hygiene & Token/Loop Circuit Breakers',
      '',
      '- Never echo or persist plaintext API keys, `client_secret`, OAuth `code`, passwords, or pairing codes into rules, skills, memory items, or git commits; if the user pastes a live secret in chat, gently advise moving it to host `.env` and rotating it.',
      '- Avoid wasteful inner-loop token burn: run targeted tests for modified modules during iteration (reserve full suites for milestone gates), skip automated watchdog wakeups while child subtasks are actively healthy, and circuit-break after consecutive no-progress cycles.',
    ].join('\n'),
    baseConfidence: 91,
  },

  // ==================== Global Cross-Project Portable Skills (~/.agents/skills/) ====================
  {
    scope: 'global',
    category: 'portable_skill',
    kind: 'skill',
    slug: 'personal-preflight-coach',
    title: '跨项目个人前置场景边界与防「缝合怪」教练技能',
    targetPath: '.agents/skills/personal-preflight-coach/SKILL.md',
    problemSummary:
      '开启全新项目或新模块时，若跳过场景拆分、竞品参考和盲区边界核对，往往导致初版返工多轮。',
    rootCause:
      '缺少可在任意新仓库开箱即用的个人专属前置拆解与盲区纠偏技能。',
    fixSummary:
      '将场景枚举、竞品对照、五维盲区预检与增量化改版清单封装为全局技能，自动同步至宿主机 `~/.agents/skills/` 供所有新老项目复用。',
    contentMarkdown: [
      '---',
      'name: personal-preflight-coach',
      'description: Run Gordon personal pre-flight scenario enumeration, competitive benchmark check, and 5-boundary guardrail audit. Use when starting a new project or major feature.',
      'argument-hint: "准备启动什么新项目、新功能或大改版？（选填）"',
      '---',
      '',
      '# Personal Pre-Flight Coach (Anti-Stitch-Monster)',
      '',
      'Use this playbook before coding any new project, major feature, or UI/architecture overhaul.',
      '',
      '## 1. Scenario & Benchmark Alignment',
      '1. Enumerate the 3–5 core end-to-end user scenarios (happy path + return-trip/recovery path).',
      '2. Compare edge-case UX against mature benchmarks (Codex Desktop, T3Code, Orca, Linear) before inventing custom patterns.',
      '',
      '## 2. 5-Boundary Blind-Spot Check (Keep Concise <= 5 Bullets)',
      '1. **Target Ownership**: Which host, environment, or account owns state when multiple machines/subscriptions exist?',
      '2. **Dual-Viewport**: How does this degrade cleanly at `375px` and `320px` touch viewports without text clutter?',
      '3. **Failure & Quota Bounds**: What happens on offline, 5xx, rate-limit, empty state, or malformed data? Provide retry buttons.',
      '4. **Additive Preservation**: Inventory existing controls/themes so redesigns never accidentally delete high-frequency buttons.',
      '5. **Resource & Growth Limits**: Enforce pagination, retention/TTL, and low-RAM build/deploy hygiene (`<512MB` VPS safe).',
      '',
      '## 3. Execution Discipline',
      '- Propose recommended defaults so the user can approve in 1 turn.',
      '- For visual overhauls, present 2–3 layout/aesthetic options before full coding.',
      '- Check `git status -sb` before editing; isolate unrelated slices cleanly.',
    ].join('\n'),
    baseConfidence: 94,
  },
  {
    scope: 'global',
    category: 'portable_skill',
    kind: 'skill',
    slug: 'dual-viewport-ui-craft',
    title: '跨项目反塑料感 UI、Icon-First 与双端走查技能',
    targetPath: '.agents/skills/dual-viewport-ui-craft/SKILL.md',
    problemSummary:
      '新项目 Web/PWA 前端容易重蹈桌面堆字、iOS Safari 双击悬停、底部抽屉穿透滚动、窄屏浮层裁切和焦点/Escape 泄漏的覆辙。',
    rootCause:
      '过往打磨出的通用前端交互工艺散落在单个仓库，未沉淀为跨项目全局技能。',
    fixSummary:
      '封装跨项目可用的反塑料感 UI、Icon-First 层次、iOS Safari 触控隔离、Escape/焦点分层与 `/browser` 验收清单，同步至宿主机全局技能目录。',
    contentMarkdown: [
      '---',
      'name: dual-viewport-ui-craft',
      'description: Apply anti-plastic studio craft, Icon-First hierarchy, iOS Safari touch/IME safety, Escape isolation, and dual-viewport audit. Use when building Web or PWA UI.',
      'argument-hint: "需要设计或走查哪个页面/组件？（选填）"',
      '---',
      '',
      '# Dual-Viewport Anti-Plastic UI Craft',
      '',
      'Apply these cross-project interaction standards whenever building or polishing Web/Mobile PWA UI.',
      '',
      '## 1. Visual Hierarchy & Anti-Plastic Craft',
      '1. Establish clear 3-tier hierarchy (Primary CTA → Core Mode/Status → Progressive Disclosure for low-frequency controls).',
      '2. Prefer crisp iconography over text walls in dense bars; enforce `data-tip` XOR `title` so native and custom tooltips never overlap.',
      '3. Preserve all existing themes additively and verify WCAG AA contrast across light/dark surfaces.',
      '',
      '## 2. Mobile Safari & Narrow Viewport (`320px`/`375px`)',
      '1. Gate hover-only rules behind `@media (hover: hover)` to avoid iOS double-tap traps.',
      '2. Lock backdrop touch-scroll on bottom sheets/drawers; clamp popovers inside viewport edges.',
      '3. Never put `scrollbar-gutter: stable` on `overflow: hidden` modal outer shells.',
      '4. Guard keyboard `Enter`/`Escape` with `isComposing || keyCode === 229`, and never block mobile IME commit via unconditional `pointerdown` `preventDefault()`.',
      '',
      '## 3. Focus, Escape & Honest States',
      '1. Restore trigger focus on modal close and lock `Escape` while async submissions are busy.',
      '2. Capture `Escape` inside nested dropdowns/popovers/two-step confirmations so parent modals stay open.',
      '3. Never leave views stuck on Loading after fetch errors—always render localized errors with retry actions.',
      '4. Verify live on desktop + mobile viewports (via `/browser` or Playwright) before marking done.',
    ].join('\n'),
    baseConfidence: 95,
  },
  {
    scope: 'global',
    category: 'portable_skill',
    kind: 'skill',
    slug: 'low-resource-deploy-and-verify',
    title: '跨项目轻量测试、低内存预构建部署与跨机一步交付技能',
    targetPath: '.agents/skills/low-resource-deploy-and-verify/SKILL.md',
    problemSummary:
      '小内存 VPS 远端全量构建易 OOM、开发机重型测试拖垮内存、跨 Windows/Mac/VPS 升级指令冗长易漏步骤。',
    rootCause:
      '缺少一套跨项目通用的“定向内循环测试 → 本地预构建轻量同步 → 健康校验 → 一键跨机升级提示词”标准交付流程。',
    fixSummary:
      '封装跨项目部署与验证运行手册，同步至宿主机 `~/.agents/skills/`，在新项目落地部署时开箱即用。',
    contentMarkdown: [
      '---',
      'name: low-resource-deploy-and-verify',
      'description: Run targeted inner-loop tests, low-RAM local-prebuilt VPS deploys, health verification, and one-step cross-machine upgrade prompts. Use when shipping services.',
      'argument-hint: "目标服务或部署环境是什么？（选填）"',
      '---',
      '',
      '# Low-Resource Build, Deploy & Cross-Machine Delivery',
      '',
      'Follow this checklist when verifying and shipping services across dev machines and constrained VPS hosts.',
      '',
      '## 1. Hygiene & Targeted Inner-Loop Verification',
      '1. Inspect `git status -sb` first; never discard unrelated dirty changes and warn if unrelated slices are mixed before deploying.',
      '2. Run typecheck + targeted unit/integration tests for modified modules during inner loops; avoid wasteful repetitive full-suite polling.',
      '3. Keep local DB tests lightweight (in-memory/PGlite) rather than spinning up heavy Docker stacks on constrained dev laptops.',
      '',
      '## 2. Low-Memory Production Build & Deploy',
      '1. Disable production sourcemaps and lazy-load heavy visualization bundles (`mermaid`, charts) so frontend builds stay under `<512MB` RAM.',
      '2. Build artifacts locally and sync minimal prebuilt outputs (`rsync` / lightweight runtime image) rather than compiling on small VPS instances.',
      '3. Ensure all DB schema migrations are strictly idempotent (`IF NOT EXISTS`).',
      '',
      '## 3. Post-Deploy Verification & One-Step Handoff',
      '1. Verify container/service health endpoint (`healthy` / `200 OK`) and live DB state.',
      '2. When a secondary machine (e.g., Windows PC / remote host) requires an update, provide a single ready-to-copy command or prompt with zero manual multi-step guesswork.',
    ].join('\n'),
    baseConfidence: 93,
  },
  {
    scope: 'global',
    category: 'expression_defect',
    kind: 'rule',
    slug: 'expr-single-happy-path-request-implies-full-lifecycle-and-fallback-matrix',
    title: '单点功能诉求隐含异常轮转兜底、极端状态与全链路边界矩阵',
    targetPath: '.agents/rules/expr-single-happy-path-request-implies-full-lifecycle-and-fallback-matrix.md',
    problemSummary:
      '用户通常用一句直觉诉求描述正常路径（如“支持指定模型”“加上定时运行”“加个导出”），不会逐条列举额度耗尽轮转、断连自愈、空态/并发、输入防劫持与回退边界。',
    rootCause:
      '人类表达天然聚焦主流程（Happy Path），而 AI 若只按字面实现单点路径，必然在真实上线后反复暴露缺少兜底、卡死残留态、静默丢数据与边界漏检。',
    fixSummary:
      '凡实现新功能或改造关键链路，必须主动补齐六维边界完备矩阵：① 配额耗尽/上游失败多级轮转兜底与自动回切；② 断连/离线/重启残留态自愈；③ 空数据/并发重入/零操作防误删保护；④ 输入净化与防指令劫持；⑤ 1280px 与 320/375px 双端可达；⑥ 诚实状态回执与一键暂停/撤销。',
    contentMarkdown: [
      '# 人类表达缺陷转译：单点功能诉求隐含全链路边界完备矩阵',
      '',
      '- **人类表达特征**：用户通常只描述正常主流程（如“支持选模型”“加个定时扫描”），省略异常处理、轮转兜底、状态恢复与极窄屏细节。',
      '- **隐含完整意图**：默认要求一次性交付生产级完备闭环，而非仅能跑通 Happy Path 的脆弱半成品。',
      '- **六维边界必检矩阵**：',
      '  1. **额度/失败兜底**：外部模型/API/订阅均考虑配额耗尽有序轮转、富余池兜底与恢复后自动回切主配置。',
      '  2. **断连/重启自愈**：长任务与定时唤醒兼容网络瞬断重连、进程重启清理残留 running 状态与幂等恢复。',
      '  3. **空态/并发/防误删**：0 数据、连续点击、并发触发防重入；AI/自动化零有效产出时严禁静默丢弃或误标跳过原始物料。',
      '  4. **输入净化与防劫持**：守卫 IME 组合态、清洗 JSONB NUL、对嵌入的历史文本中和斜杠命令防 CLI 技能误触发。',
      '  5. **双端视口与焦点隔离**：桌面 1280px 与移动 320/375px 同权不溢出，弹窗焦点恢复与 Esc 分层隔离。',
      '  6. **诚实回执与回程**：UI 真实反映运行中/成功/降级/异常状态与运行记录，提供一键开关或回退路径。',
    ].join('\n'),
    baseConfidence: 96,
  },
  {
    scope: 'global',
    category: 'portable_skill',
    kind: 'skill',
    slug: 'scenario-and-boundary-completeness',
    title: '功能细节场景枚举与六维边界完备性训练技能',
    targetPath: '.agents/skills/scenario-and-boundary-completeness/SKILL.md',
    problemSummary:
      '编码实现时容易只覆盖主路径（Happy Path），反复遗漏配额耗尽兜底、瞬断自愈、零产出保护、提示词防劫持、并发重入与窄屏细节。',
    rootCause:
      '缺少在动手实现与代码审查阶段强制执行的六维边界压测清单，导致每类隐蔽边界都要等用户线上踩坑后再返工。',
    fixSummary:
      '封装跨项目六维边界压测与细节查漏技能，同步至宿主机 `~/.agents/skills/`，在新功能设计与代码审计时强制逐维核查。',
    contentMarkdown: [
      '---',
      'name: scenario-and-boundary-completeness',
      'description: Enumerate omitted feature details and audit 6-dimension edge-case boundaries before coding or shipping. Use when building features or reviewing reliability.',
      'argument-hint: "需要压测哪个功能模块或链路的细节与边界？（选填）"',
      '---',
      '',
      '# Feature Detail Coverage & 6-Dimension Boundary Completeness',
      '',
      'Run this checklist before implementing any non-trivial feature, scheduled job, or UI workflow—and during adversarial code reviews.',
      '',
      '## The 6-Dimension Boundary Stress Matrix',
      '',
      '1. **Quota, Rate-Limit & Downstream Fallback**: What happens when the primary model/API hits 429, 100% quota, 502, or invalid dated model IDs? Provide ordered fallback rotation, healthy-pool safety net, and automatic return to primary when quota recovers.',
      '2. **Disconnect, Offline & Restart Self-Healing**: What happens on a 1–2s WebSocket blip mid-handshake, offline host during cron, or server restart mid-turn? Heal stale `running`/`failed` state when live events resume and never freeze schedule counters.',
      '3. **Empty, Concurrent & Zero-Loss Idempotency**: What happens with 0 rows, duplicate rapid clicks, overlapping cron + manual triggers, or a 0-tool-call no-op AI run? Guard single-flight concurrency and NEVER mark untouched items skipped/deleted on no-op.',
      '4. **Input, Encoding & Prompt-Injection Safety**: Guard IME composition (`isComposing || keyCode === 229`), sanitize JSONB NUL/surrogates, neutralize embedded slash commands (`／handoff`) in historical prompts, and never overwrite curated files with fragments.',
      '5. **Dual-Viewport & Interaction Isolation**: Verify `1280px`, `375px`, and `320px` wrapping, overflow, popover clamping, tooltip exclusivity, and nested Escape capture.',
      '6. **Honest Observability & Recovery Controls**: Surface real running/degraded/failed states, recent execution history, clear fallback reasons, and 1-click pause/toggle/revert controls.',
      '',
      '## Verification Rule',
      'For every boundary added or audited, write at least one targeted regression test covering the failure/edge path—not only the happy path.',
    ].join('\n'),
    baseConfidence: 95,
  },
];

/**
 * Neutralizes embedded slash-command tokens (e.g. `/handoff`, `/plan`, `/learn`, `/grill-me`)
 * inside historical excerpts or rule summaries injected into prompts, so downstream CLIs
 * (Factory Droid, Claude Code, Codex) never misinterpret quoted text as an active skill invocation.
 * Preserves Unix file paths (`/Users/gordon/...`, `apps/web/...`) and URLs (`https://...`).
 */
export function neutralizeEmbeddedSlashCommands(raw: string): string {
  if (!raw) return '';
  return raw.replace(
    /(^|[\s(（【「“"'`、])\/([a-zA-Z][a-zA-Z0-9_-]{1,32})(?![/.\w])/g,
    '$1／$2',
  );
}

export interface PersonalAssistantPreambleItem {
  scope?: string;
  category?: string;
  kind: 'rule' | 'skill';
  slug: string;
  title: string;
  fixSummary: string;
  contentMarkdown: string;
  status: string;
  confidence?: number;
  hitCount?: number;
}

/**
 * Compiles active global personal learnings (`persona_style`, `defect_guardrail`, `portable_skill`)
 * into a compact, token-budgeted (<= 900 tokens) wire preamble injected on the first turn of
 * new primary sessions across ANY project.
 *
 * Returns empty string when no applied global learnings exist (preserves strict isolation in empty test DBs).
 */
export function buildPersonalAssistantWirePreamble(
  items: ReadonlyArray<PersonalAssistantPreambleItem>,
  opts?: { projectName?: string | null },
): string {
  const activeGlobal = items.filter(
    (it) => it.status === 'applied' && (it.scope === 'global' || !it.scope),
  );
  if (activeGlobal.length === 0) return '';

  const sortBySignal = (a: PersonalAssistantPreambleItem, b: PersonalAssistantPreambleItem) =>
    (b.hitCount ?? 1) * 10 + (b.confidence ?? 85) - ((a.hitCount ?? 1) * 10 + (a.confidence ?? 85));

  const styles = activeGlobal
    .filter((it) => it.category === 'persona_style')
    .sort(sortBySignal)
    .slice(0, 4);
  const expressionDefects = activeGlobal
    .filter((it) => it.category === 'expression_defect')
    .sort(sortBySignal)
    .slice(0, 4);
  const guardrails = activeGlobal
    .filter((it) => it.category === 'defect_guardrail')
    .sort(sortBySignal)
    .slice(0, 4);
  const skills = activeGlobal
    .filter((it) => it.category === 'portable_skill' || it.kind === 'skill')
    .sort(sortBySignal)
    .slice(0, 6);

  if (
    styles.length === 0 &&
    expressionDefects.length === 0 &&
    guardrails.length === 0 &&
    skills.length === 0
  ) {
    return '';
  }

  const lines: string[] = [
    `${PERSONAL_ASSISTANT_PREAMBLE_MARKER} & PROACTIVE GUARDRAILS]`,
    `Context: Cross-project personal self-evolution foundation active${opts?.projectName ? ` for "${opts.projectName}"` : ''}. Keep replies concise and action-oriented.`,
  ];

  if (styles.length > 0) {
    lines.push('', '## Developer Style & Quality Standards');
    for (const st of styles) {
      const summary = neutralizeEmbeddedSlashCommands(st.fixSummary || st.title)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 115);
      lines.push(`- **${neutralizeEmbeddedSlashCommands(st.title)}**: ${summary}`);
    }
  }

  if (expressionDefects.length > 0) {
    lines.push('', '## Human Expression & Implicit Intent Translation (人类表达补全与意图转译)');
    for (const ex of expressionDefects) {
      const summary = neutralizeEmbeddedSlashCommands(ex.fixSummary || ex.title)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 115);
      lines.push(`- **${neutralizeEmbeddedSlashCommands(ex.title)}**: ${summary}`);
    }
  }

  if (guardrails.length > 0) {
    lines.push(
      '',
      '## Tiered Proactive Blind-Spot Guardrails (分级主动纠偏)',
      '- Execute small fixes directly; on new features/redesigns/dirty-tree deploys check the 6-Boundary Gate: (1) quota/failure rotation & auto-return, (2) disconnect/restart self-heal, (3) empty/concurrent/zero-loss idempotency, (4) IME/JSONB/slash-hijack safety, (5) 1280px & 320/375px parity, (6) honest receipt & revert.',
    );
    for (const gr of guardrails) {
      const summary = neutralizeEmbeddedSlashCommands(gr.fixSummary || gr.title)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 110);
      lines.push(`- **${neutralizeEmbeddedSlashCommands(gr.title)}**: ${summary}`);
    }
  }

  if (skills.length > 0) {
    const skillList = skills.map((sk) => `\`${sk.slug}\` (${sk.title.slice(0, 26)})`).join(', ');
    lines.push('', `## Portable Global Skills Available: ${skillList}`);
  }

  lines.push('[/CC-AGENT PERSONAL ASSISTANT PROFILE]');

  let out = lines.join('\n');
  if (out.length > MAX_PREAMBLE_CHARS) {
    out = `${out.slice(0, MAX_PREAMBLE_CHARS - 44).trimEnd()}\n[/CC-AGENT PERSONAL ASSISTANT PROFILE]`;
  }
  return out;
}
