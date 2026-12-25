import { beforeEach, describe, expect, it } from 'vitest';
import { formatPromptWithChips } from './composerFormat';
import {
  detectTriggerAtCaret,
  extractFolderCandidates,
  replaceRange,
} from './composerTriggers';
import {
  getHistoryForThread,
  loadPromptHistory,
  PROMPT_HISTORY_MAX_ITEMS,
  recordPromptHistory,
  stepHistoryIndex,
} from './promptHistory';

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem(k: string) {
      return store.get(k) ?? null;
    },
    setItem(k: string, v: string) {
      store.set(k, v);
    },
    removeItem(k: string) {
      store.delete(k);
    },
    clear() {
      store.clear();
    },
  };
}

describe('Stage 5 composerTriggers: mid-sentence @/$/slash detection & range replacement', () => {
  it('detects @ and $ mid-sentence based on caret position and ignores emails/mid-word tokens', () => {
    const text = '请帮我检查 @src/app 和后面的代码';
    const caretAfterAt = '请帮我检查 @src/app'.length;
    expect(detectTriggerAtCaret(text, caretAfterAt)).toEqual({
      trigger: '@',
      query: 'src/app',
      start: 6,
      end: caretAfterAt,
    });

    // Mid-sentence $skill trigger
    const dollarText = '请用 $tdd 补全单测';
    const caretAfterDollar = '请用 $tdd'.length;
    expect(detectTriggerAtCaret(dollarText, caretAfterDollar)).toEqual({
      trigger: '$',
      query: 'tdd',
      start: 3,
      end: caretAfterDollar,
    });

    // Email address should NOT trigger @
    expect(detectTriggerAtCaret('contact dev@example.com', 'contact dev@example.com'.length)).toBeNull();
    // Backtick inside query should NOT trigger
    expect(detectTriggerAtCaret('check @foo`bar', 14)).toBeNull();
  });

  it('detects / only at start of line (line 1 or after newline), never mid-sentence', () => {
    expect(detectTriggerAtCaret('/comp', 5)).toEqual({
      trigger: '/',
      query: 'comp',
      start: 0,
      end: 5,
    });
    expect(detectTriggerAtCaret('第一行说明\n/rev', 10)).toEqual({
      trigger: '/',
      query: 'rev',
      start: 6,
      end: 10,
    });
    // URL or path mid-line must NOT trigger `/`
    expect(detectTriggerAtCaret('see http://localhost/api', 24)).toBeNull();
    expect(detectTriggerAtCaret('check /etc/hosts', 16)).toBeNull();
  });

  it('replaceRange strips mid-sentence trigger cleanly while keeping surrounding text intact', () => {
    const text = '请帮我检查 @src/app 然后运行测试';
    const trigger = detectTriggerAtCaret(text, '请帮我检查 @src/app'.length)!;
    const replaced = replaceRange(text, trigger.start, trigger.end, '');
    expect(replaced.text).toBe('请帮我检查 然后运行测试');
    expect(replaced.caret).toBe(6);

    const startRemoved = replaceRange('/compact 保留后面', 0, 8, '');
    expect(startRemoved.text).toBe('保留后面');
    expect(startRemoved.caret).toBe(0);
  });

  it('preserves trailing CJK punctuation, closing brackets, and prose when selecting mid-sentence triggers', () => {
    // @ after CJK text followed by CJK comma and prose
    const atCommaText = '请检查@src/App，然后跑测试';
    const atCommaTrig = detectTriggerAtCaret(atCommaText, '请检查@src/App'.length)!;
    expect(atCommaTrig).toEqual({
      trigger: '@',
      query: 'src/App',
      start: 3,
      end: '请检查@src/App'.length,
    });
    expect(replaceRange(atCommaText, atCommaTrig.start, atCommaTrig.end, '')).toEqual({
      text: '请检查，然后跑测试',
      caret: 3,
    });

    // Mid-token @ inside fullwidth parentheses extends through `.tsx` but stops before `）`
    const atParenText = '请看（@src/App.tsx），然后修复';
    const atParenTrig = detectTriggerAtCaret(atParenText, '请看（@src/Ap'.length)!;
    expect(atParenTrig).toEqual({
      trigger: '@',
      query: 'src/Ap',
      start: 3,
      end: '请看（@src/App.tsx'.length,
    });
    expect(replaceRange(atParenText, atParenTrig.start, atParenTrig.end, '')).toEqual({
      text: '请看（），然后修复',
      caret: 3,
    });

    // @ directly before CJK prose (no whitespace or punctuation) must not swallow trailing prose
    const atBareCjk = '请看@然后跑测试';
    const atBareTrig = detectTriggerAtCaret(atBareCjk, 3)!;
    expect(atBareTrig).toEqual({ trigger: '@', query: '', start: 2, end: 3 });
    expect(replaceRange(atBareCjk, atBareTrig.start, atBareTrig.end, '')).toEqual({
      text: '请看然后跑测试',
      caret: 2,
    });

    // Mid-token $ inside CJK brackets stops before `」`
    const dollarBracket = '请用「$tdd」补全单测';
    const dollarTrig = detectTriggerAtCaret(dollarBracket, '请用「$td'.length)!;
    expect(dollarTrig).toEqual({
      trigger: '$',
      query: 'td',
      start: 3,
      end: '请用「$tdd'.length,
    });
    expect(replaceRange(dollarBracket, dollarTrig.start, dollarTrig.end, '')).toEqual({
      text: '请用「」补全单测',
      caret: 3,
    });

    // Fullwidth triggers ＠ / ￥ / ／ followed by CJK punctuation preserve trailing text
    const fwAt = '请看，＠src/App，再核对';
    const fwAtTrig = detectTriggerAtCaret(fwAt, '请看，＠src/App'.length)!;
    expect(replaceRange(fwAt, fwAtTrig.start, fwAtTrig.end, '')).toEqual({
      text: '请看，，再核对',
      caret: 3,
    });

    const fwDollar = '请用：￥tdd，继续';
    const fwDollarTrig = detectTriggerAtCaret(fwDollar, '请用：￥tdd'.length)!;
    expect(replaceRange(fwDollar, fwDollarTrig.start, fwDollarTrig.end, '')).toEqual({
      text: '请用：，继续',
      caret: 3,
    });

    const slashComma = '／diff，顺便看看';
    const slashTrig = detectTriggerAtCaret(slashComma, '／diff'.length)!;
    expect(slashTrig).toEqual({ trigger: '/', query: 'diff', start: 0, end: 5 });
    expect(replaceRange(slashComma, slashTrig.start, slashTrig.end, '')).toEqual({
      text: '，顺便看看',
      caret: 0,
    });

    // Trailing English sentence period is preserved while `.tsx` extension stays consumed
    const enPeriod = 'See @src/App. Next';
    const enPeriodTrig = detectTriggerAtCaret(enPeriod, 'See @src/App'.length)!;
    expect(replaceRange(enPeriod, enPeriodTrig.start, enPeriodTrig.end, '')).toEqual({
      text: 'See . Next',
      caret: 4,
    });
  });

  it('closes trigger detection after punctuation boundaries and isolates chained triggers without spaces', () => {
    // Caret after trailing CJK punctuation / prose must NOT keep an earlier trigger stuck open
    expect(detectTriggerAtCaret('请看@src/App，然后跑测试', '请看@src/App，然后跑测试'.length)).toBeNull();
    expect(detectTriggerAtCaret('（@src/App）', '（@src/App）'.length)).toBeNull();
    expect(detectTriggerAtCaret('/diff，顺便看看', '/diff，顺便看看'.length)).toBeNull();
    expect(detectTriggerAtCaret('请看@a，', '请看@a，'.length)).toBeNull();

    // Multiple triggers separated only by CJK punctuation still detect the active second trigger
    expect(detectTriggerAtCaret('@src/App，再看@docs/b', '@src/App，再看@docs/b'.length)).toEqual({
      trigger: '@',
      query: 'docs/b',
      start: 11,
      end: 18,
    });
    expect(detectTriggerAtCaret('/diff，再看@src', '/diff，再看@src'.length)).toEqual({
      trigger: '@',
      query: 'src',
      start: 8,
      end: 12,
    });

    // Mid-path Unix slash and mid-currency caret remain safely ignored
    expect(detectTriggerAtCaret('/Users/gordon/repo', '/Users'.length)).toBeNull();
    expect(detectTriggerAtCaret('价格是$100', '价格是$'.length)).toBeNull();
  });

  it('handles fullwidth ＄ triggers, mid-amount currency carets, caret clamping, and non-empty replacement', () => {
    expect(detectTriggerAtCaret('请用＄tdd', '请用＄tdd'.length)).toEqual({
      trigger: '$',
      query: 'tdd',
      start: 2,
      end: 6,
    });

    // Mid-amount currency carets remain ignored across ASCII & fullwidth currency symbols
    expect(detectTriggerAtCaret('价格是$100', '价格是$1'.length)).toBeNull();
    expect(detectTriggerAtCaret('价格是￥50.5', '价格是￥50.'.length)).toBeNull();
    expect(detectTriggerAtCaret('价格是＄50.5', '价格是＄50.'.length)).toBeNull();

    // Caret clamping + closing punctuation after fullwidth token
    expect(detectTriggerAtCaret('请看@src', -5)).toBeNull();
    expect(detectTriggerAtCaret('请看@src', 999)).toEqual({
      trigger: '@',
      query: 'src',
      start: 2,
      end: 6,
    });
    expect(detectTriggerAtCaret('请看（＠src/App）后面', '请看（＠src/App）'.length)).toBeNull();

    // Non-empty insertion keeps surrounding prose and advances caret past inserted text
    expect(replaceRange('前缀 @x 后缀', 3, 5, '@src/App.tsx')).toEqual({
      text: '前缀 @src/App.tsx 后缀',
      caret: 3 + '@src/App.tsx'.length,
    });
  });

  it('extractFolderCandidates derives unique parent directories and explicit isDir matches', () => {
    const folders = extractFolderCandidates(
      ['apps/web/src/App.tsx', 'apps/web/src/styles/theme.css', 'apps/cloud/src/index.ts'],
      [{ path: 'packages/protocol', isDir: true, score: 100 }],
      'web',
    );
    expect(folders).toContain('apps/web');
    expect(folders).toContain('apps/web/src');
    expect(folders).toContain('apps/web/src/styles');
    expect(folders).not.toContain('apps/cloud');
  });
});

describe('Stage 5 composerFormat: client parity with Cloud formatPromptWithChips', () => {
  it('formats skills as $name for codex and /name for other harnesses on line 1, plus folder/reply/review_comment', () => {
    const chips = [
      { id: 's1', kind: 'skill' as const, label: 'review', value: 'review' },
      { id: 'f1', kind: 'folder' as const, label: 'timeline', value: 'apps/web/src/features/workbench/timeline' },
      { id: 'r1', kind: 'reply' as const, label: '回复', value: '先排查并发问题' },
      { id: 'c1', kind: 'review_comment' as const, label: 'App.tsx L12', value: '这里缺少空值判断' },
    ];
    const codexOut = formatPromptWithChips('请修复', chips, 'codex');
    expect(codexOut.startsWith('$review\n\n')).toBe(true);
    expect(codexOut).toContain('- 引用目录: `apps/web/src/features/workbench/timeline`');
    expect(codexOut).toContain('> 回复此前消息：\n> 先排查并发问题');
    expect(codexOut).toContain('- 代码批注 App.tsx L12:\n  这里缺少空值判断');
    expect(codexOut.endsWith('请修复')).toBe(true);

    const claudeOut = formatPromptWithChips('请修复', [{ id: 's1', kind: 'skill', label: 'review', value: 'review' }], 'claude');
    expect(claudeOut).toBe('/review\n请修复');
  });
});

describe('Stage 5 promptHistory: thread-scoped recall with global fallback & cap', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
  });

  it('records history, prefers current thread, falls back to global, and steps up/down', () => {
    recordPromptHistory({ threadKey: 'task:a', prompt: 'first a', chips: [] });
    recordPromptHistory({ threadKey: 'task:b', prompt: 'first b', chips: [] });
    recordPromptHistory({ threadKey: 'task:a', prompt: 'second a', chips: [] });

    const histA = getHistoryForThread('task:a');
    expect(histA.map((h) => h.prompt)).toEqual(['first a', 'second a']);

    // Thread with no history falls back to global
    const histC = getHistoryForThread('task:c');
    expect(histC.map((h) => h.prompt)).toEqual(['first a', 'first b', 'second a']);

    // Step navigation
    let idx: number | null = null;
    idx = stepHistoryIndex(idx, 'up', histA.length);
    expect(idx).toBe(1);
    idx = stepHistoryIndex(idx, 'up', histA.length);
    expect(idx).toBe(0);
    idx = stepHistoryIndex(idx, 'up', histA.length);
    expect(idx).toBe(0);
    idx = stepHistoryIndex(idx, 'down', histA.length);
    expect(idx).toBe(1);
    idx = stepHistoryIndex(idx, 'down', histA.length);
    expect(idx).toBeNull();
  });

  it('caps stored entries at PROMPT_HISTORY_MAX_ITEMS', () => {
    for (let i = 0; i < PROMPT_HISTORY_MAX_ITEMS + 20; i++) {
      recordPromptHistory({ threadKey: 'task:cap', prompt: `msg-${i}`, chips: [] });
    }
    const all = loadPromptHistory();
    expect(all.length).toBe(PROMPT_HISTORY_MAX_ITEMS);
    expect(all[all.length - 1]?.prompt).toBe(`msg-${PROMPT_HISTORY_MAX_ITEMS + 19}`);
  });
});
