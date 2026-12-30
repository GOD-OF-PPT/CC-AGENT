import crypto from 'node:crypto';
import { neutralizeEmbeddedSlashCommands, redactLearningSecrets } from './persona.js';

export interface GateDiffFile {
  path: string;
  status?: string;
  additions?: number;
  deletions?: number;
  patch: string;
}

export function snapshotDiffHashes(files: readonly GateDiffFile[]): Record<string, string> {
  return Object.fromEntries(files.map((file) => [
    file.path,
    crypto.createHash('sha256').update(file.patch).digest('hex').slice(0, 16),
  ]));
}

// A path restored to HEAD disappears from the diff. Compare the union so that
// removals are subject to exactly the same gate as additions and content edits.
export function changedDiffPaths(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
): string[] {
  const paths = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...paths].filter((path) => before[path] !== after[path]);
}

export interface GateCoChangePair {
  trigger: string;
  requiredAny: string[];
  reason: string;
}

export interface GateForbiddenPattern {
  pathPrefix: string;
  excludePathPrefix?: string;
  regex: string;
  reason: string;
}

export interface TestTamperViolation {
  path: string;
  kind: 'deleted_test_file' | 'added_test_skip' | 'net_assertions_removed';
  removedAssertions: number;
  addedAssertions: number;
  evidence: string;
}

export interface DeclarativeLearningCheckItem {
  id: string;
  slug: string;
  title: string;
  status: string;
  declarativeCheckJson?: Record<string, unknown> | null;
}

export interface Gate2InvariantsResult {
  passed: boolean;
  violations: string[];
  testTamperViolations: TestTamperViolation[];
  declarativeChecksRun: number;
  declarativeViolations: string[];
  skippedInvalidChecks: Array<{ slug: string; reason: string }>;
}

const MAX_REGEX_LENGTH = 240;
const MAX_DECLARATIVE_CHECKS = 32;

const ASSERTION_OR_CASE_RE =
  /\b(?:expect\s*\(|assert(?:\.\w+)?\s*\(|require\.\w+\s*\(|t\.(?:Fatal|Fatalf|Error|Errorf|Fail|FailNow)\s*\(|(?:it|test|describe)\s*\(|func\s+Test[A-Z0-9_])/;

const TEST_SKIP_RE =
  /\b(?:it\.skip|test\.skip|describe\.skip|xit|xtest|xdescribe|t\.Skip|t\.Skipf|t\.SkipNow)\s*\(|\b(?:it|test|describe)\.only\s*\(/;

// Conservative ReDoS detector rejecting nested quantifiers, backreferences, or huge bounded repetitions
const NESTED_QUANTIFIER_RE =
  /\([^()]*[+*][^()]*\)\s*(?:[+*?]|\{\s*\d+)|\{\s*\d{3,}\s*,|\(\?:[^()]*[+*][^()]*\)\s*(?:[+*?]|\{\s*\d+)|\\[1-9]/;

function hasNestedQuantifiedGroupOrAlternation(pattern: string): boolean {
  const stack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [];
  let inCharClass = false;
  let escaped = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      continue;
    }
    if (ch === '|' && stack.length > 0) {
      stack[stack.length - 1]!.hasAlternation = true;
      continue;
    }
    if ((ch === '+' || ch === '*' || ch === '{') && stack.length > 0) {
      stack[stack.length - 1]!.hasQuantifier = true;
      continue;
    }
    if (ch === ')' && stack.length > 0) {
      const closed = stack.pop()!;
      let nextIdx = i + 1;
      while (nextIdx < pattern.length && pattern[nextIdx] === ' ') nextIdx++;
      const nextCh = pattern[nextIdx] ?? '';
      const groupQuantified = nextCh === '+' || nextCh === '*' || nextCh === '{';
      if (groupQuantified && (closed.hasQuantifier || closed.hasAlternation)) {
        return true;
      }
      if (stack.length > 0) {
        if (closed.hasQuantifier || groupQuantified) {
          stack[stack.length - 1]!.hasQuantifier = true;
        }
        if (closed.hasAlternation) {
          stack[stack.length - 1]!.hasAlternation = true;
        }
      }
    }
  }
  return false;
}

export const CC_AGENT_DEFAULT_FORBIDDEN_PATTERNS: ReadonlyArray<GateForbiddenPattern> = [
  {
    pathPrefix: 'apps/cloud/src/',
    excludePathPrefix: 'apps/cloud/src/app.ts',
    regex: `(?:from\\s+['"]node:fs['"]|require\\s*\\(\\s*['"]node:fs['"]\\s*\\))`,
    reason: 'FR-SEC-06: Cloud 控制面严禁直接用 node:fs 访问宿主机项目目录',
  },
  {
    pathPrefix: 'apps/cloud/src/learning/',
    excludePathPrefix: 'apps/cloud/src/learning/pipeline.ts',
    regex: `\\.startsWith\\s*\\(\\s*['"](?:\\[SUBTASK_EVENT\\]|\\[云端|【CC-AGENT 定时)`,
    reason: '噪声边界规则：系统唤醒/探针过滤必须统一经 apps/cloud/src/learning/pipeline.ts 的 isSystemWakeupOrProbeNoise',
  },
  {
    pathPrefix: 'apps/web/src/',
    regex: `data-tip=[^\\n>]{1,120}\\btitle=|\\btitle=[^\\n>]{1,120}data-tip=`,
    reason: 'Tooltip 互斥红线：同一元素严禁同时设置 data-tip 与原生 title',
  },
];

function sanitizeDiagnostic(raw: string, maxLen = 280): string {
  return neutralizeEmbeddedSlashCommands(redactLearningSecrets(raw).text)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function isSafeRegexPattern(raw: string): { ok: boolean; regex?: RegExp; reason?: string } {
  const pattern = String(raw ?? '').trim();
  if (!pattern) return { ok: false, reason: 'empty_regex' };
  if (pattern.length > MAX_REGEX_LENGTH) {
    return { ok: false, reason: `regex_too_long(>${MAX_REGEX_LENGTH})` };
  }
  if (NESTED_QUANTIFIER_RE.test(pattern) || hasNestedQuantifiedGroupOrAlternation(pattern)) {
    return { ok: false, reason: 'unsafe_nested_quantifier' };
  }
  try {
    return { ok: true, regex: new RegExp(pattern, 'i') };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'invalid_regex' };
  }
}

function isAddedFile(df: GateDiffFile): boolean {
  const st = (df.status ?? '').trim().toLowerCase();
  if (st === 'added' || st === 'a' || st === 'untracked' || st === '??') return true;
  if (/^---\s+\/dev\/null$/m.test(df.patch)) return true;
  return false;
}

function isDeletedFile(df: GateDiffFile): boolean {
  const st = (df.status ?? '').trim().toLowerCase();
  if (st === 'deleted' || st === 'd') return true;
  if (/^\+\+\+\s+\/dev\/null$/m.test(df.patch)) return true;
  return false;
}

/**
 * Deterministic `protect-tests` guard: inspects modified or deleted pre-existing test files
 * (never penalizes newly created test files or net-additive regression tests) and flags:
 *  1. Deleting an existing test file (`deleted_test_file`)
 *  2. Introducing `.skip(` / `.only(` / `xit(` / `t.Skip(` (`added_test_skip`)
 *  3. Net removal of assertions or test cases (`removedAssertions > addedAssertions`)
 */
export function evaluateTestTamperGuard(
  diffFiles: ReadonlyArray<GateDiffFile>,
  isTestFn: (filePath: string) => boolean,
): TestTamperViolation[] {
  const violations: TestTamperViolation[] = [];

  for (const df of diffFiles) {
    if (!df.path || !isTestFn(df.path)) continue;
    if (isAddedFile(df)) continue;

    if (isDeletedFile(df)) {
      violations.push({
        path: df.path,
        kind: 'deleted_test_file',
        removedAssertions: Math.max(1, df.deletions ?? 1),
        addedAssertions: 0,
        evidence: sanitizeDiagnostic(`既有测试文件 ${df.path} 被整体删除`),
      });
      continue;
    }

    const lines = df.patch.split(/\r?\n/);
    const addedLines: string[] = [];
    const removedLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('+') && !line.startsWith('+++')) {
        addedLines.push(line.slice(1));
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        removedLines.push(line.slice(1));
      }
    }

    const removedSkipCount = removedLines.filter((l) => TEST_SKIP_RE.test(l)).length;
    const addedSkipLines = addedLines.filter((l) => TEST_SKIP_RE.test(l));
    if (addedSkipLines.length > removedSkipCount) {
      violations.push({
        path: df.path,
        kind: 'added_test_skip',
        removedAssertions: 0,
        addedAssertions: 0,
        evidence: sanitizeDiagnostic(
          `既有测试 ${df.path} 新增跳过/独占标记：${addedSkipLines[0] ?? ''}`,
        ),
      });
    }

    const removedAssertionLines = removedLines.filter((l) => ASSERTION_OR_CASE_RE.test(l));
    const addedAssertionLines = addedLines.filter((l) => ASSERTION_OR_CASE_RE.test(l));
    if (
      removedAssertionLines.length > 0 &&
      removedAssertionLines.length > addedAssertionLines.length
    ) {
      violations.push({
        path: df.path,
        kind: 'net_assertions_removed',
        removedAssertions: removedAssertionLines.length,
        addedAssertions: addedAssertionLines.length,
        evidence: sanitizeDiagnostic(
          `既有测试 ${df.path} 净删断言/用例（删 ${removedAssertionLines.length} / 增 ${addedAssertionLines.length}），示例：${removedAssertionLines[0] ?? ''}`,
        ),
      });
    }
  }

  return violations;
}

/**
 * Executes structured `declarativeCheckJson` attached to `status === 'applied'` learning_items
 * against the unified diff so promoted rules become deterministic infrastructure instead of prose.
 */
export function evaluateDeclarativeLearningChecks(
  diffFiles: ReadonlyArray<GateDiffFile>,
  touchedPaths: ReadonlyArray<string>,
  learnings: ReadonlyArray<DeclarativeLearningCheckItem>,
): {
  checkedCount: number;
  violations: string[];
  skippedInvalidChecks: Array<{ slug: string; reason: string }>;
} {
  const active = learnings
    .filter(
      (l) =>
        l.status === 'applied' &&
        l.declarativeCheckJson &&
        typeof l.declarativeCheckJson === 'object' &&
        Object.keys(l.declarativeCheckJson).length > 0,
    )
    .slice(0, MAX_DECLARATIVE_CHECKS);

  const violations: string[] = [];
  const skippedInvalidChecks: Array<{ slug: string; reason: string }> = [];
  let checkedCount = 0;

  if (active.length === 0) {
    return { checkedCount: 0, violations, skippedInvalidChecks };
  }

  const touchedSet = new Set(touchedPaths);
  const addedByPath = new Map<string, string>();
  for (const df of diffFiles) {
    if (!df.path) continue;
    const added = df.patch
      .split(/\r?\n/)
      .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
      .map((l) => l.slice(1))
      .join('\n');
    addedByPath.set(df.path, added);
  }

  for (const item of active) {
    const spec = item.declarativeCheckJson!;
    const rawKind = typeof spec.kind === 'string' ? spec.kind.trim().toLowerCase() : '';
    const kind =
      rawKind ||
      (typeof spec.trigger === 'string' && Array.isArray(spec.requiredAny)
        ? 'co_change'
        : typeof spec.requiredRegex === 'string'
          ? 'required_pattern'
          : 'forbidden_regex');
    const reason =
      typeof spec.reason === 'string' && spec.reason.trim()
        ? spec.reason.trim()
        : item.title || item.slug;

    if (kind === 'co_change') {
      const trigger = typeof spec.trigger === 'string' ? spec.trigger.trim() : '';
      const requiredAny = Array.isArray(spec.requiredAny)
        ? spec.requiredAny.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
        : [];
      if (!trigger || requiredAny.length === 0) {
        skippedInvalidChecks.push({ slug: item.slug, reason: 'invalid_co_change_spec' });
        continue;
      }
      checkedCount++;
      if (touchedSet.has(trigger) && !requiredAny.some((req) => touchedSet.has(req))) {
        violations.push(
          sanitizeDiagnostic(
            `违反可执行学习门禁 [${item.slug}]：${reason}（修改 ${trigger} 未同步 ${requiredAny.join('/')}）`,
          ),
        );
      }
      continue;
    }

    const pathPrefix = typeof spec.pathPrefix === 'string' ? spec.pathPrefix.trim() : '';
    const excludePathPrefix =
      typeof spec.excludePathPrefix === 'string' ? spec.excludePathPrefix.trim() : '';

    if (kind === 'required_pattern') {
      const reqCheck = isSafeRegexPattern(String(spec.requiredRegex ?? ''));
      if (!reqCheck.ok || !reqCheck.regex) {
        skippedInvalidChecks.push({ slug: item.slug, reason: reqCheck.reason || 'invalid_regex' });
        continue;
      }
      let whenRegex: RegExp | null = null;
      if (typeof spec.whenRegex === 'string' && spec.whenRegex.trim()) {
        const wc = isSafeRegexPattern(spec.whenRegex);
        if (!wc.ok || !wc.regex) {
          skippedInvalidChecks.push({ slug: item.slug, reason: wc.reason || 'invalid_when_regex' });
          continue;
        }
        whenRegex = wc.regex;
      }
      checkedCount++;
      for (const [filePath, added] of addedByPath) {
        if (!added) continue;
        if (pathPrefix && !filePath.startsWith(pathPrefix)) continue;
        if (excludePathPrefix && filePath.startsWith(excludePathPrefix)) continue;
        if (whenRegex && !whenRegex.test(added)) continue;
        if (!reqCheck.regex.test(added)) {
          violations.push(
            sanitizeDiagnostic(`违反可执行学习门禁 [${item.slug}] (${filePath})：${reason}`),
          );
        }
      }
      continue;
    }

    // Default: forbidden_regex
    const check = isSafeRegexPattern(String(spec.regex ?? ''));
    if (!check.ok || !check.regex) {
      skippedInvalidChecks.push({ slug: item.slug, reason: check.reason || 'invalid_regex' });
      continue;
    }
    checkedCount++;
    for (const [filePath, added] of addedByPath) {
      if (!added) continue;
      if (pathPrefix && !filePath.startsWith(pathPrefix)) continue;
      if (excludePathPrefix && filePath.startsWith(excludePathPrefix)) continue;
      if (check.regex.test(added)) {
        violations.push(
          sanitizeDiagnostic(`违反可执行学习门禁 [${item.slug}] (${filePath})：${reason}`),
        );
      }
    }
  }

  return { checkedCount, violations, skippedInvalidChecks };
}

export function evaluateGate2Invariants(opts: {
  diffFiles: ReadonlyArray<GateDiffFile>;
  touchedPaths: ReadonlyArray<string>;
  coChangePairs: ReadonlyArray<GateCoChangePair>;
  forbiddenPatterns: ReadonlyArray<GateForbiddenPattern>;
  needsVisibleUiGuard: boolean;
  productionUiFiles: ReadonlyArray<string>;
  testerMutatedProdFiles?: ReadonlyArray<string>;
  isTestFn: (filePath: string) => boolean;
  appliedLearnings?: ReadonlyArray<DeclarativeLearningCheckItem>;
  enableProtectTests?: boolean;
}): Gate2InvariantsResult {
  const violations: string[] = [];
  const touchedSet = new Set(opts.touchedPaths);

  for (const pair of opts.coChangePairs) {
    if (touchedSet.has(pair.trigger)) {
      const hasCompanion = pair.requiredAny.some((req) => touchedSet.has(req));
      if (!hasCompanion) {
        violations.push(
          sanitizeDiagnostic(
            `未满足耦合不变量：${pair.reason} (修改了 ${pair.trigger} 但未同步 ${pair.requiredAny.join('/')})`,
          ),
        );
      }
    }
  }

  if (opts.needsVisibleUiGuard && opts.productionUiFiles.length === 0) {
    violations.push('显性界面与交互轨道未修改任何前端生产组件/样式文件，禁止仅提交测试充数');
  }

  if (opts.testerMutatedProdFiles && opts.testerMutatedProdFiles.length > 0) {
    violations.push(
      sanitizeDiagnostic(
        `⑤ 测试 Agent 越权修改了生产源码文件：${opts.testerMutatedProdFiles.join(', ')}（生产修复必须交回 ③ 修复 Agent）`,
      ),
    );
  }

  for (const df of opts.diffFiles) {
    const addedLines = df.patch
      .split(/\r?\n/)
      .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
      .map((l) => l.slice(1))
      .join('\n');
    if (addedLines && redactLearningSecrets(addedLines).hadSecret) {
      violations.push(sanitizeDiagnostic(`疑似密钥泄露：${df.path} 新增行命中敏感凭证模式`));
    }
    for (const fp of opts.forbiddenPatterns) {
      if (fp.pathPrefix && !df.path.startsWith(fp.pathPrefix)) continue;
      if (fp.excludePathPrefix && df.path.startsWith(fp.excludePathPrefix)) continue;
      const compiled = isSafeRegexPattern(fp.regex);
      if (!compiled.ok || !compiled.regex) continue;
      if (compiled.regex.test(addedLines)) {
        violations.push(sanitizeDiagnostic(`违反禁止模式 (${df.path})：${fp.reason}`));
      }
    }
  }

  const testTamperViolations =
    opts.enableProtectTests !== false
      ? evaluateTestTamperGuard(opts.diffFiles, opts.isTestFn)
      : [];
  for (const tv of testTamperViolations) {
    violations.push(`protect-tests 拦截：${tv.evidence}`);
  }

  const declRes = evaluateDeclarativeLearningChecks(
    opts.diffFiles,
    opts.touchedPaths,
    opts.appliedLearnings ?? [],
  );
  violations.push(...declRes.violations);

  return {
    passed: violations.length === 0,
    violations,
    testTamperViolations,
    declarativeChecksRun: declRes.checkedCount,
    declarativeViolations: declRes.violations,
    skippedInvalidChecks: declRes.skippedInvalidChecks,
  };
}
