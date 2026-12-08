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
