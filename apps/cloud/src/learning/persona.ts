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
  injectionTier?: 'turn1_core' | 'domain_triggered' | 'on_demand_skill';
  triggerGlobs?: string[];
}

export const GLOBAL_SCOPE_KEY = '__global__';
export const PERSONAL_ASSISTANT_PREAMBLE_MARKER = '[CC-AGENT PERSONAL ASSISTANT PROFILE';
const MAX_PREAMBLE_CHARS = 3200;

export interface FunctionalArchetypeBaseline {
  id:
    | 'config_policy'
    | 'async_queue_orchestration'
    | 'review_feedback_card'
    | 'list_drilldown_crud'
    | 'cross_host_sync_io';
  label: string;
  triggerKeywords: readonly string[];
  mandatoryLoops: readonly string[];
}

/**
 * Single Source of Truth for the 5 high-frequency functional archetypes.
 * Used across System 1 Turn-1 decomposition rules and System 2 Scanner/Architect/Reviewer prompts
 * so one-sentence requests never degrade into overview-only shells missing basic actions.
 */
export const FUNCTIONAL_ARCHETYPE_BASELINES: ReadonlyArray<FunctionalArchetypeBaseline> = [
  {
    id: 'config_policy',
    label: '配置与策略管理类',
    triggerKeywords: ['配置', '策略', '设置', '开关', '轮转', '阈值', 'config', 'policy', 'setting'],
    mandatoryLoops: [
      '表单校验与推荐默认值回显',
      '后端全部运行时/调度消费分支 100% 真实读取生效（禁只存库不消费）',
      '明确区分新发起任务生效 vs 历史运行快照只读展示',
      '支持修改、重置默认或停用/删除',
    ],
  },
  {
    id: 'async_queue_orchestration',
    label: '异步队列与自动代办编排类',
    triggerKeywords: ['队列', '代办', '管家', '定时', '批处理', '流水线', 'queue', 'drain', 'pipeline'],
    mandatoryLoops: [
      '队列总览与当前活跃项/分片实时进度可见',
      '运行中随时支持暂停、取消或安全中止且不损毁已完成成果',
      '单条失败记录真实根因并提供重试或跳过入口',
      '执行完成后提供真实产出回执与一键跳转目标详情',
    ],
  },
  {
    id: 'review_feedback_card',
    label: '审批、验收与问题反馈卡片类',
    triggerKeywords: ['审批', '验收卡', '反馈', '待办卡', '工单', 'review', 'approval', 'feedback'],
    mandatoryLoops: [
      '首屏结构化展示核心问题/子功能完备度核对清单（禁只给笼统口号摘要）',
      '支持展开真实证据（Unified Diff / 截图 / 分片测试回执）并按子模块筛选',
      '支持一键采纳合入、附说明打回/驳回（落库防重复并反哺闭环）及安全丢弃',
      '处置后同步刷新关联待修池、反馈单与顶部计数状态',
    ],
  },
  {
    id: 'list_drilldown_crud',
    label: '列表管理与详情钻取类',
    triggerKeywords: ['列表', '管理', '看板', '记录', '历史', '中心', 'list', 'dashboard', 'history'],
    mandatoryLoops: [
      '非只读概览壳：必含条目详情钻取（查看完整上下文而非仅列表标题）',
      '写操作闭环：新建/触发、编辑调整、二次确认删除/归档或状态切换',
      '多条目可用性：按关键状态筛选/搜索定位与批量高频处置',
      '空态明确下一步引导、错误态局部可重试',
    ],
  },
  {
    id: 'cross_host_sync_io',
    label: '跨端同步、导入导出与迁移类',
    triggerKeywords: ['同步', '导入', '导出', '迁移', '备份', '升级', 'sync', 'import', 'export'],
    mandatoryLoops: [
      '幂等合并与增量保护（重跑不覆盖无关配置或脏工作区并发改动）',
      '输入格式/体积/版本前置校验与清晰错误定位',
      '部分成功/部分失败的逐项明细回执',
      '一键回滚或安全恢复原状路径',
    ],
  },
];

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
    title: '场景先行、七态零假控件微规格卡拆解与快内环验证',
    targetPath: '.agents/rules/gordon-scenario-and-benchmark-first.md',
    problemSummary:
      '脱离真实使用场景直接堆砌代码容易做出“功能残缺、边界模糊、像缝合怪一样难用”的初版，随后引发 4–6 轮反复返工；反之若对每个原子微切片强制重跑全量多视口浏览器 E2E，则会拖垮迭代效率。',
    rootCause:
      '缺少写代码前的「场景(UC) + 不做红线(B) + 物理/异常阈值(FD) + 七态零假控件微规格卡(S-xx)」前置漏斗，以及把毫秒级单测/双轴代码审查与里程碑级浏览器 E2E 职责混淆。',
    fixSummary:
      '先对齐主/异常场景(UC)与不做红线(B)、数值异常阈值(FD)及七态零假控件微规格卡；单切片走<10s定向单测+双轴审查快内环，全量多视口浏览器E2E仅在里程碑或发版节点整批执行。',
    contentMarkdown: [
      '# Personal Style: Scenario-First, 7-State Zero-Stub Micro-Specs & Fast Inner-Loop',
      '',
      '- **Pre-Code Specification Funnel**: Before implementing any non-trivial feature or multi-slice workflow, pair core end-to-end scenarios (`UC`) with explicit Non-Goals (`B`), lock concrete numeric/latency/ErrorCode thresholds (`FD`), and batch atomic micro-specs (`S-xx`) with a 7-State UI Matrix (`Empty / Loading / Ready / Optimistic-Streaming / Offline-Queued / Error-Recoverable / Guarded`) plus a `Zero-Stub` control-to-command-to-rollback table.',
      '- **Competitive Benchmark Alignment**: Benchmark mature reference products (Codex Desktop, T3Code, Orca, Linear) whenever designing queues, switches, timelines, quota dashboards, or multi-agent UX.',
      '- **3-Tier Low-Latency Verification**: Verify every micro-slice via a `<10s` fast inner loop (static/type/primitives checks + targeted unit & Fake-Timer component state tests + independent Two-Axis `Spec` & `Standards` review FIRST); reserve full multi-viewport Playwright/browser E2E and visual screenshot sign-off for milestone checkpoints and production release gates (never `O(N^2)` per-slice full browser E2E).',
    ].join('\n'),
    baseConfidence: 96,
    injectionTier: 'turn1_core',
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
    slug: 'expr-one-sentence-epic-requires-subfeature-tree-before-code',
    title: '一句话/大需求隐含子功能纵深拆解树与四闭环逐片深写',
    targetPath: '.agents/rules/expr-one-sentence-epic-requires-subfeature-tree-before-code.md',
    problemSummary:
      '用户用一句话或高层描述提完整需求时，AI 常在单轮把 4–7 个子功能横向平铺成各只有 30% 基本能力的“概览型缝合怪”（只画摘要卡、漏掉详情钻取/编辑撤回/运行时全消费点）。',
    rootCause:
      '单轮注意力与代码预算有限，跳过子功能拆解直接一锅端编码必然挤压每个子功能的主业务纵深；且错把外围异常边界当成核心功能完备度。',
    fixSummary:
      '凡含>=2个独立子功能的一句话/大需求(1.A)：首轮禁写浅层代码，先输出S1..Sn子功能树+每片主业务四闭环(全生命周期/运行时全消费/操作回执去向/视图联动)拍板；确认后按片顺序逐个100%写透。',
    contentMarkdown: [
      '# 人类表达缺陷转译：一句话/大需求 -> 先拆子功能纵深树拍板 (1.A)，再逐片把基本功能写透',
      '',
      '- **识别阈值（L0 vs L1）**：',
      '  - **L0 单点直通**：局部 Bug 修复、明确文案/CSS 微调、单接口小改或例行部署，零停顿直接执行。',
      '  - **L1 强制先拆树（`1.A` 模式）**：凡一句话新功能、完整业务模块、或展开后含 `>= 2` 个独立子功能且未给出细化规格时，**首轮严禁直接输出平铺概览式业务代码**！',
      '- **首轮必交「子功能纵深拆解树」**：按依赖拆出 `S1 → S2 → ... → Sn`，为**每个子功能**列明主业务四闭环（而非只列窄屏/IME 套话）：',
      '  1. **对象生命周期**：除创建/列表外，明确详情钻取内容、编辑/重配、取消/删除/归档、筛选或批量操作；',
      '  2. **配置→运行时真消费**：每个 UI 配置/参数对应后端哪些全部消费分支，新任务与历史快照如何区分；',
      '  3. **主操作动线**：触发 → 实时进度/中途可停 → 真实证据回执 → 不满意时的下一步入口；',
      '  4. **跨视图状态联动**：关联列表、主工作台、计数徽章的同步刷新；并附上明确不做项（`Non-Goals`）与带 `(推荐)` 的分叉默认项。',
      '- **拍板后连续分片深写**：用户确认后无需每片再停顿询问，但内部必须按 `S1 → Sn` 顺序**每次专注 1 个子功能把四闭环 100% 写透并过定向快测**，严禁单轮平铺半成品壳子；全部子功能骨肉写完后再统一收口六维防御边界。',
    ].join('\n'),
    baseConfidence: 97,
    injectionTier: 'turn1_core',
  },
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
      '提出新需求或架构想法时，人类表达往往聚焦顶层愿景（如「内化到底层」「自动注入不需要再选」「这是两套系统」），默认省略了子功能完整动作、旧状态迁移、异常兜底与模块边界。',
    rootCause:
      '自然语言沟通天然压缩前提条件；AI 若机械照字面一轮平铺实现，容易做出子功能残缺、需要反复手选配置、系统职责耦合或缺乏兜底容错的“概览型缝合怪”。',
    fixSummary:
      '高层目标先按五类功能原型补齐隐含子功能与零多余配置/分层解耦/旧状态平滑迁移契约；多子功能需求走1.A先列拆解树拍板，再逐片写透主闭环与异常兜底。',
    contentMarkdown: [
      '# Human Expression Translation: High-Level Vision -> Deep Sub-Features & Zero-Friction Contract',
      '',
      '- When the user states a concise architectural or UX goal, infer the complete engineering contract: zero redundant manual pickers, clean layered decoupling, full runtime consumption of every exposed setting, idempotent migration of legacy data, and graceful offline/quota fallback.',
      '- If the goal spans `>= 2` sub-features, NEVER dump a single-turn overview "stitch-monster": present the `S1..Sn` sub-feature tree + per-slice 4-loop core actions (with recommended defaults) for 1-turn approval (`1.A`), then implement each sub-feature to 100% functional depth sequentially.',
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
    title: '防「概览型缝合怪」子功能纵深拆解与五维前置护栏',
    targetPath: '.agents/rules/guardrail-anti-stitch-monster-preflight.md',
    problemSummary:
      '一句话大需求未拆解就直接一轮平铺写代码，导致每个子功能都只写出概览卡片而缺失详情钻取、编辑撤回、配置全链路生效等基本可用性，再叠加零散边界补丁沦为概览型缝合怪。',
    rootCause:
      '混淆了“外围异常防御边界”与“核心业务纵深拆解”，单轮强行交付全貌导致每个子功能注意力与代码预算严重稀释。',
    fixSummary:
      '小修直行；含>=2子功能需求必走1.A先对齐S1..Sn拆解树与五类原型四闭环(全生命周期/运行时真消费/操作动线/联动)+五维边界，确认后逐片100%写透并守卫七态零假控件。',
    contentMarkdown: [
      '# Proactive Guardrail: Anti-Overview-Stitch-Monster Sub-Feature Tree (1.A), 5 Archetypes & 7-State Pre-Flight',
      '',
      '- **L0 Direct Execution**: Stay silent and execute directly on small bug fixes, explicit copy/CSS tweaks, single-endpoint fixes, or routine deploys.',
      '- **L1 Mandatory Sub-Feature Tree Before Code (`1.A` for `>= 2` Sub-Features / 1-Sentence Epics)**: Pause before writing business code and present a compact `S1 → Sn` Sub-Feature Breakdown Tree + explicit `Non-Goals` + recommended defaults:',
      '  - **4-Loop Basic Functionality per Sub-Feature**: (1) Full object lifecycle (create + list + detail drill-down + edit + cancel/delete + filter/batch), (2) UI config -> 100% backend runtime consumer wiring (distinguishing live config vs historical snapshots), (3) Trigger -> live progress/cancel -> concrete receipt -> next-step action, (4) Cross-view state sync.',
      '  - **5 Functional Archetype Baselines**: Auto-expand mandatory basic actions for ① Config/Policy, ② Async Queue/Auto-Drain, ③ Review/Feedback Cards, ④ List/Drill-down CRUD, and ⑤ Cross-Host Sync/Import-Export.',
      '  - **5-Boundary Check**: Target host/account ownership, `320px`/`375px` touch/IME parity, failure/quota recovery, undo/return-trip, and pagination/disk bounds.',
      '- **Sequential Full-Depth Delivery**: Once approved, execute `S1 → Sn` sequentially without re-pausing—finishing 100% of each slice’s 4-loop core actions + `<10s` Tier-1 tests before starting the next slice. Never dump shallow overview shells.',
      '- **Zero-Stub DOM & 7-State UI**: Never render unclosed placeholder buttons/tabs; cover `Empty / Loading / Ready / Optimistic-Streaming / Offline-Queued / Error-Recoverable / Guarded` cleanly.',
    ].join('\n'),
    baseConfidence: 96,
    injectionTier: 'turn1_core',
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
      '排障时偶尔在对话粘贴明文 client_secret / OAuth code / 配对码，或长程自动化巡检、子代理与逐切片重型 Playwright E2E/截图循环空耗大量 Token、CPU 与时间。',
    rootCause:
      '缺少自动脱敏提醒机制、按进展动态熔断的守护预算，以及微切片内环与里程碑级 E2E 的清晰分层。',
    fixSummary:
      '严禁将任何密钥或临时code写入记忆库与提交并提醒移入.env轮换；内循环只跑定向单测与双轴审查，严禁逐切片跑全量浏览器E2E或审查前截套图，守护无进展自动熔断。',
    contentMarkdown: [
      '# Proactive Guardrail: Secret Hygiene & Token/Loop/E2E Circuit Breakers',
      '',
      '- Never echo or persist plaintext API keys, `client_secret`, OAuth `code`, passwords, or pairing codes into rules, skills, memory items, or git commits; if the user pastes a live secret in chat, gently advise moving it to host `.env` and rotating it.',
      '- Avoid wasteful inner-loop time & token burn: run targeted module unit/Fake-Timer component tests and Two-Axis code review during micro-slice iteration; NEVER run `O(N^2)` full browser E2E suites, `workers: 1` / `reuseExistingServer: false` dual-server cold rebuilds, or pre-review `@2x` screenshot sweeps on every micro-slice (batch full multi-viewport E2E at milestone/release checkpoints only).',
      '- Skip automated watchdog wakeups while child subtasks are actively healthy, and circuit-break after consecutive no-progress cycles.',
    ].join('\n'),
    baseConfidence: 93,
    injectionTier: 'turn1_core',
  },
  {
    scope: 'global',
    category: 'defect_guardrail',
    kind: 'rule',
    slug: 'guardrail-tiered-verification-no-per-slice-e2e',
    title: '分层验证门禁：微切片秒级单测与双轴审查先行，严禁逐切片重型 E2E',
    targetPath: '.agents/rules/guardrail-tiered-verification-no-per-slice-e2e.md',
    problemSummary:
      '多切片项目若对每张 UI 微切片强制执行全量多视口 Playwright E2E、串行冷起双服务并在代码审查前反复导出高分屏截图，会造成 O(N²) 构建与浏览器回放耗时爆炸。',
    rootCause:
      '混淆了毫秒级单元/组件假时钟状态机测试与真实浏览器几何验收的职责边界，且将双轴代码审查置于重型 E2E 之后导致返工翻倍。',
    fixSummary:
      '微切片内环只跑静态检查+定向单测/假时钟组件测试并先完成双轴审查；仅原生Canvas/虚拟滚动切片按需跑单文件单视口冒烟；全量多视口并行E2E仅在里程碑或发版节点整批跑1次。',
    contentMarkdown: [
      '# Proactive Guardrail: Tiered Verification Gate (No Per-Slice Heavy E2E)',
      '',
      '## Banned E2E Latency Anti-Patterns',
      '- **No `O(N^2)` Per-Slice Full E2E Replay**: Never re-run all prior slices in full multi-viewport Playwright suites on every micro-slice edit.',
      '- **No Pre-Review Browser/Screenshot Loops**: Never run full builds + Playwright `@2x` screenshot sweeps before Two-Axis (`Spec` + `Standards`) code review converges.',
      '- **No Cold Serial Browser Configs**: Never keep `fullyParallel: false`, `workers: 1`, and `reuseExistingServer: false` across dual dev+preview servers during inner-loop iteration.',
      '',
      '## Mandatory 3-Tier Verification Pyramid',
      '1. **Tier 1 — Per-Slice Fast Inner Loop (`< 5-10s`, 0 Browser Launches)**: Run static/type/primitives checks + targeted module unit & JSDOM/Fake-Timer component tests (covering 7-state transitions, latency envelopes, IME `isComposing || keyCode === 229`, `Esc` stack, optimistic rollback, draft persistence) + Two-Axis code review FIRST.',
      '2. **Tier 2 — On-Demand Single-Spec Smoke (`~5s`, Browser-Physical Slices Only)**: Only when a slice relies on real browser APIs JSDOM cannot emulate (`Canvas`/`xterm`, `ResizeObserver` virtual scroll, WebRTC, top-level CSS Grid shell), run ONLY that single `.spec.ts` in 1 viewport with `reuseExistingServer: true` and parallel workers—no historical replay, no `@2x` screenshot batch.',
      '3. **Tier 3 — Milestone-Batched Multi-Viewport E2E (`M0/M1/M2/...` & Pre-Release Only)**: Batch full multi-viewport/multi-theme Playwright regression (`scrollWidth <= clientWidth`, `>= 44px` touch hitboxes) and visual screenshot sign-off ONCE per milestone (every 5-8 slices) with parallel `workers`, strictly after code and review have converged.',
    ].join('\n'),
    baseConfidence: 96,
    injectionTier: 'turn1_core',
    triggerGlobs: ['ui_pwa', 'arch_plan', 'devops_deploy', 'e2e', 'playwright', 'vitest', 'spec'],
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
      '开启全新项目或新模块时，若跳过场景拆分、不做红线、竞品参考和盲区边界核对，往往导致初版返工多轮。',
    rootCause:
      '缺少可在任意新仓库开箱即用的个人专属前置拆解与盲区纠偏技能。',
    fixSummary:
      '将主/异常场景(UC)与不做红线(B)对齐、竞品对照、五维盲区预检与里程碑微规格卡拆解封装为全局技能，自动同步至宿主机 `~/.agents/skills/` 供所有新老项目复用。',
    contentMarkdown: [
      '---',
      'name: personal-preflight-coach',
      'description: Run 1.A sub-feature decomposition trees, 5-archetype completeness checks, Non-Goals, and 5-boundary audits. Use when starting a project or multi-part feature.',
      'argument-hint: "准备启动什么新项目、一句话大需求或大改版？（选填）"',
      '---',
      '',
      '# Personal Pre-Flight Coach (Anti-Overview-Stitch-Monster & 1.A Decomposition)',
      '',
      'Use this playbook before coding any new project, one-sentence epic, major feature (`>= 2` sub-features), or UI/architecture overhaul.',
      '',
      '## 1. Sub-Feature Depth Tree (`1.A`) & 5 Archetype Completeness (Before Writing Code)',
      '1. **Never Dump Single-Turn Overview Shells**: Decompose the request into ordered vertical slices (`S1 → S2 → ... → Sn`), paired with explicit Non-Goals (`B`) and mature benchmark alignment (Codex Desktop, T3Code, Orca, Linear).',
      '2. **4-Loop Core Completeness per Sub-Feature**:',
      '   - **Lifecycle**: Create + List + Detail drill-down + Edit/Reconfigure + Cancel/Delete/Archive + Filter/Batch.',
      '   - **Config -> Runtime Truth**: Every UI option wired 100% to DB and all backend runtime consumers (separating live settings from historical snapshots).',
      '   - **Action Closure**: Trigger -> live progress & cancel -> concrete evidence receipt -> next-step recovery/navigation.',
      '   - **Cross-View Sync**: Sibling panels, badges, and counters update coherently.',
      '3. **5 Functional Archetypes Check**: Verify mandatory actions for Config/Policy, Async Queue/Auto-Drain, Review/Feedback Cards, List/Drill-down CRUD, and Cross-Host Sync/IO.',
      '',
      '## 2. 5-Boundary Blind-Spot Check (Keep Concise <= 5 Bullets)',
      '1. **Target Ownership**: Which host, environment, or account owns state when multiple machines/subscriptions exist?',
      '2. **Dual-Viewport**: How does this degrade cleanly at `375px` and `320px` touch viewports without text clutter?',
      '3. **Failure & Quota Bounds**: What happens on offline, 5xx, rate-limit, empty state, or malformed data? Provide retry buttons.',
      '4. **Additive Preservation & Zero-Stub**: Inventory existing controls/themes additively and hide unimplemented future controls completely.',
      '5. **Resource & Growth Limits**: Enforce pagination, retention/TTL, and low-RAM build/deploy hygiene (`<512MB` VPS safe).',
      '',
      '## 3. Execution Discipline (`1.A` Approval -> Sequential Slice-by-Slice Depth)',
      '- Present the `S1..Sn` tree + 4-loop actions + recommended defaults so the user approves in 1 turn.',
      '- After approval, execute `S1 → Sn` sequentially without pausing between slices—completing 100% of each sub-feature’s core actions + `<10s` Tier-1 tests before moving to the next slice.',
      '- Check `git status -sb` before editing; preserve unrelated concurrent dirty files.',
    ].join('\n'),
    baseConfidence: 95,
    injectionTier: 'on_demand_skill',
  },
  {
    scope: 'global',
    category: 'portable_skill',
    kind: 'skill',
    slug: 'dual-viewport-ui-craft',
    title: '跨项目反塑料感 UI、Icon-First 与双端走查技能',
    targetPath: '.agents/skills/dual-viewport-ui-craft/SKILL.md',
    problemSummary:
      '新项目 Web/PWA 前端容易重蹈桌面堆字、未闭环假控件、iOS Safari 双击悬停、底部抽屉穿透滚动、窄屏浮层裁切和焦点/Escape 泄漏的覆辙，或在逐切片开发期过度拉起全量浏览器 E2E 拖慢节奏。',
    rootCause:
      '过往打磨出的通用前端交互工艺与快内环/里程碑双端验证分层未沉淀为统一跨项目全局技能。',
    fixSummary:
      '封装跨项目反塑料感 UI、零假控件与三段反馈包络、iOS Safari 触控隔离、Escape/焦点分层与“单切片假时钟组件测试 + 里程碑双端实机走查”清单，同步至宿主机全局技能目录。',
    contentMarkdown: [
      '---',
      'name: dual-viewport-ui-craft',
      'description: Apply anti-plastic UI craft, Zero-Stub DOM, iOS Safari touch/IME safety, Escape isolation, and tiered audits. Use when building Web or PWA UI.',
      'argument-hint: "需要设计或走查哪个页面/组件？（选填）"',
      '---',
      '',
      '# Dual-Viewport Anti-Plastic UI Craft',
      '',
      'Apply these cross-project interaction standards whenever building or polishing Web/Mobile PWA UI.',
      '',
      '## 1. Visual Hierarchy, Zero-Stub & Anti-Plastic Craft',
      '1. Establish clear 3-tier hierarchy (Primary CTA → Core Mode/Status → Progressive Disclosure for low-frequency controls) and enforce Zero-Stub DOM (hide future controls until wired end-to-end).',
      '2. Prefer crisp iconography over text walls in dense bars; enforce `data-tip` XOR `title` so native and custom tooltips never overlap.',
      '3. Preserve all existing themes additively and verify WCAG AA contrast across light/dark surfaces.',
      '',
      '## 2. Mobile Safari & Narrow Viewport (`320px`/`375px`)',
      '1. Gate hover-only rules behind `@media (hover: hover)` to avoid iOS double-tap traps.',
      '2. Lock backdrop touch-scroll on bottom sheets/drawers; clamp popovers inside viewport edges.',
      '3. Never put `scrollbar-gutter: stable` on `overflow: hidden` modal outer shells.',
      '4. Guard keyboard `Enter`/`Escape` with `isComposing || keyCode === 229`, and never block mobile IME commit via unconditional `pointerdown` `preventDefault()`.',
      '',
      '## 3. Focus, Escape, Honest States & Tiered Verification',
      '1. Restore trigger focus on modal close and lock `Escape` while async submissions are busy.',
      '2. Capture `Escape` inside nested dropdowns/popovers/two-step confirmations so parent modals stay open.',
      '3. Apply the 3-stage deterministic async envelope (`0-150ms` silent lock / `150ms-5s` inline stage / `>5s` escape + zero-loss draft restore) and never leave views stuck on Loading after fetch errors—always render localized errors with retry actions.',
      '4. Verify interaction states per slice via fast targeted JSDOM/Fake-Timer component tests (`<5s`); batch live desktop + mobile viewport audits (via Playwright or browser checks) at milestone/feature-complete sign-off after code review converges—never re-run full browser E2E suites per micro-slice.',
    ].join('\n'),
    baseConfidence: 95,
    injectionTier: 'on_demand_skill',
  },
  {
    scope: 'global',
    category: 'portable_skill',
    kind: 'skill',
    slug: 'low-resource-deploy-and-verify',
    title: '跨项目轻量测试、低内存预构建部署与跨机一步交付技能',
    targetPath: '.agents/skills/low-resource-deploy-and-verify/SKILL.md',
    problemSummary:
      '小内存 VPS 远端全量构建易 OOM、开发机重型全量 E2E 或串行浏览器冷启动拖垮节奏与内存、跨 Windows/Mac/VPS 升级指令冗长易漏步骤。',
    rootCause:
      '缺少一套跨项目通用的“秒级定向内环测试 → 里程碑并行 E2E → 本地预构建轻量同步 → 健康校验 → 一键跨机升级提示词”标准交付流程。',
    fixSummary:
      '封装跨项目轻量内环与 Playwright 并行复用卫生、本地预构建低内存同步、健康校验与一键跨机升级运行手册，同步至宿主机 `~/.agents/skills/` 开箱即用。',
    contentMarkdown: [
      '---',
      'name: low-resource-deploy-and-verify',
      'description: Run fast inner-loop tests, milestone parallel E2E, low-RAM prebuilt VPS deploys, and cross-machine handoff. Use when verifying or shipping services.',
      'argument-hint: "目标服务或部署环境是什么？（选填）"',
      '---',
      '',
      '# Low-Resource Build, Tiered Verify & Cross-Machine Delivery',
      '',
      'Follow this checklist when verifying and shipping services across dev machines and constrained VPS hosts.',
      '',
      '## 1. Hygiene, Targeted Inner-Loop & Anti-Bloat E2E Verification',
      '1. Inspect `git status -sb` first; never discard unrelated dirty changes and warn if unrelated slices are mixed before deploying.',
      '2. Run static/type checks + targeted unit/Fake-Timer component tests for modified modules during inner loops (`<10s`); finish code review before running any heavy E2E.',
      '3. For Playwright/browser E2E: configure `reuseExistingServer: true` and parallel `workers`; run single-spec 1-viewport smoke ONLY when a slice touches browser-physical APIs (`Canvas`/`ResizeObserver`/shell layout), and reserve full multi-viewport E2E sweeps for milestone or pre-release gates.',
      '4. Keep local DB tests lightweight (in-memory/PGlite) rather than spinning up heavy Docker stacks on constrained dev laptops.',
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
    baseConfidence: 94,
    injectionTier: 'on_demand_skill',
  },
  {
    scope: 'global',
    category: 'portable_skill',
    kind: 'skill',
    slug: 'micro-spec-and-tiered-verification',
    title: '微规格卡七态拆解与三级分层快内环验证技能',
    targetPath: '.agents/skills/micro-spec-and-tiered-verification/SKILL.md',
    problemSummary:
      '复杂多模块开发要么因缺少前置场景、不做红线与七态微规格卡而漏掉大量边界并出现假控件，要么因对每张微切片反复跑全量四象限 Playwright E2E 与高分屏截图而浪费数小时。',
    rootCause:
      '未将“高收益低成本的前置规格漏斗 + 毫秒级定向状态机测试 + 双轴代码审查”与“高成本真实浏览器几何验收”解耦分层。',
    fixSummary:
      '沉淀「7层前置微规格卡深烤(UC/B+FD+七态Zero-Stub) + 单源Schema/受控原语静态门禁 + 秒级单测/双轴审查快内环 + 里程碑批处理并行E2E」全流程跨项目技能。',
    contentMarkdown: [
      '---',
      'name: micro-spec-and-tiered-verification',
      'description: Decompose features into 7-state Zero-Stub micro-specs and verify with fast inner-loop tests plus milestone E2E. Use when planning or building multi-slice work.',
      'argument-hint: "准备拆解或推进哪个多切片模块/里程碑？（选填）"',
      '---',
      '',
      '# Micro-Spec 7-State Funnel & 3-Tier Low-Latency Verification',
      '',
      'Use this playbook to achieve high boundary coverage and exhaustive functional decomposition without paying per-slice browser E2E latency.',
      '',
      '## 1. Pre-Code Specification Funnel (Zero Guessing Before Coding)',
      '1. **Scenarios (`UC`) + Explicit Non-Goals (`B`)**: Enumerate happy + failure/return-trip journeys alongside an explicit out-of-scope list to prevent scope creep.',
      '2. **Physical & Error Thresholds (`FD`)**: Lock concrete numbers (storage caps, latency windows, concurrency limits) and structured `ErrorCode -> summary + 1-click recovery` mappings.',
      '3. **Milestone-Batched Atomic Micro-Specs (`S-xx`, ~300–800 LoC)**: Draft the full milestone batch of spec cards before coding so cross-slice boundaries align cleanly.',
      '',
      '## 2. 7-State UI Matrix & Zero-Stub Control Table',
      '- Cover every applicable state explicitly: `Empty`, `Loading`, `Ready`, `Optimistic/Streaming`, `Offline-Queued`, `Error-Recoverable`, and `Guarded/Disabled`.',
      '- Apply the deterministic 3-stage async envelope: `0–150ms` silent lock (no spinner flicker) -> `150ms–5s` inline stage status -> `>5s` escape hatch (queue/cancel) with verbatim zero-loss draft restoration.',
      '- **Zero-Stub Iron Law**: Every rendered button/tab/shortcut must map end-to-end to real command + optimistic feedback + rollback; hide future-slice controls completely from the DOM.',
      '',
      '## 3. Single-Source Schema & Controlled Primitives Gate',
      '- Generate shared protocol/DTO types from one source of truth (zero hand-duplicated client/server interfaces).',
      '- Enforce controlled UI primitives, design tokens, and static lint/AST guards before tests run.',
      '',
      '## 4. 3-Tier Low-Latency Verification Pyramid',
      '1. **Tier 1 — Every Micro-Slice (`< 5–10s`, 0 Browser Launches)**:',
      '   - Run static/type/primitive checks + targeted module unit & JSDOM/Fake-Timer component tests (asserting 7-state transitions, timers, IME `isComposing || keyCode === 229`, `Esc` stack, rollback, and draft isolation).',
      '   - Run independent Two-Axis code review (`Spec Reviewer` for missing states/stubs/scope creep + `Standards Reviewer` for coding/UI invariants) and fix to `0 violations` BEFORE launching any browser.',
      '2. **Tier 2 — On-Demand Single-Spec Smoke (`~5s`, Browser-Physical Slices Only)**:',
      '   - Skip Playwright on standard controlled-primitive slices.',
      '   - Only when touching APIs JSDOM cannot emulate (`Canvas`/`xterm`, `ResizeObserver` virtual scroll, WebRTC, top-level CSS Grid shell), run ONLY that single `.spec.ts` in 1 viewport with `reuseExistingServer: true` and parallel workers—no prior-slice replay, no `@2x` screenshot batch.',
      '3. **Tier 3 — Milestone & Pre-Release Gate (`M0 / M1 / M2 / ...` Once Per Batch)**:',
      '   - After 5–8 slices pass Tier 1, run ONE parallel (`workers: "50%"`) multi-viewport/multi-theme Playwright regression (`scrollWidth <= clientWidth`, `>= 44px` touch hitboxes, zero `console.error`) plus visual sign-off.',
    ].join('\n'),
    baseConfidence: 96,
    injectionTier: 'on_demand_skill',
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
      'For every boundary added or audited, write at least one fast targeted unit or Fake-Timer component regression test covering the failure/edge path during inner-loop iteration—not only the happy path—and batch full multi-viewport browser E2E checks at milestone checkpoints.',
    ].join('\n'),
    baseConfidence: 95,
    injectionTier: 'on_demand_skill',
  },
];

/**
 * Neutralizes embedded slash-command tokens (e.g. `/handoff`, `/plan`, `/learn`, `/grill-me`)
 * inside historical excerpts or rule summaries injected into prompts, so downstream CLIs
 * (Factory Droid, Claude Code, Codex) never misinterpret quoted text as an active skill invocation.
 * Handles half-width `/` and full-width `／` commands, including full-width/CJK punctuation
 * prefixes such as `复核：/handoff`, while preserving Unix file paths and URLs (`https://...`).
 */
export function neutralizeEmbeddedSlashCommands(raw: string): string {
  if (!raw) return '';
  return (
    raw
      // Neutralize already full-width commands so downstream Unicode normalization cannot turn
      // them back into live commands. U+2215 DIVISION SLASH is not normalized to ASCII `/`.
      .replace(/／([a-zA-Z][a-zA-Z0-9_-]{1,32})(?![/／\w])/g, '∕$1')
      // Neutralize half-width commands unless the slash belongs to a path, URL, or word token.
      .replace(
        /(^|[^\w./\\])\/([a-zA-Z][a-zA-Z0-9_-]{1,32})(?![/／\w])/g,
        (match, prefix: string, command: string, offset: number, full: string) => {
          // Keep Windows drive-root paths such as `C:/learn` intact.
          if (
            prefix === ':' &&
            offset >= 1 &&
            /[A-Za-z]/.test(full[offset - 1] ?? '') &&
            (offset < 2 || !/\w/.test(full[offset - 2] ?? ''))
          ) {
            return match;
          }
          return `${prefix}／${command}`;
        },
      )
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
    .slice(0, 5);
  const guardrails = activeGlobal
    .filter((it) => it.category === 'defect_guardrail')
    .sort(sortBySignal)
    .slice(0, 5);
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

  const safeProjectName = opts?.projectName
    ? neutralizeEmbeddedSlashCommands(opts.projectName).replace(/\s+/g, ' ').trim()
    : '';
  const lines: string[] = [
    `${PERSONAL_ASSISTANT_PREAMBLE_MARKER} & PROACTIVE GUARDRAILS]`,
    `Context: Cross-project personal self-evolution foundation active${safeProjectName ? ` for "${safeProjectName}"` : ''}. Keep replies concise and action-oriented.`,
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
      '- L0 small fixes: execute directly. L1 (`>=2` sub-features / 1-sentence epic): output `S1..Sn` Sub-Feature Tree + 4-Loop Core Actions (lifecycle/runtime-truth/action-receipt/view-sync) for 1.A approval BEFORE coding, then implement slice-by-slice to 100% depth (never 1-turn overview shells) + check 6-Boundary Gate: (1) quota/failure rotation & auto-return, (2) disconnect/restart self-heal, (3) empty/concurrent/zero-loss idempotency, (4) IME/JSONB/slash-hijack safety, (5) 1280px & 320/375px parity, (6) honest receipt & revert.',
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
