// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyTaskHistoryPage, mergeRefreshedTaskDetail } from '../../../App';
import { tasksApi, type TaskDetailResponse } from '../../../lib/api';
import { normalizeLiveToolEvent } from '../../../lib/modelCatalog';
import {
  clearHydratedThreadPromptHistory,
  getHistoryForThread,
  hydrateThreadPromptHistory,
  recordPromptHistory,
} from '../composer/promptHistory';
import {
  buildTimelineBlocks,
  classifySystemFoldedUserBlock,
  ConversationTimeline,
  extractEmbeddedCodexImageTags,
  unwrapCrossSessionDisplayBody,
} from '../ConversationTimeline';
import { buildSandboxedHtmlPreviewDoc, normalizeRelativeAssetPath } from '../RightInspectorDock';
import { buildTurnDirectoryEntries, TurnDirectorySheet } from './TurnDirectorySheet';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function makeBaseDetail(overrides: Partial<TaskDetailResponse> = {}): TaskDetailResponse {
  return {
    task: {
      id: 't-9f37907b',
      projectId: 'prj_1',
      hostId: 'hst_1',
      title: 'UI/交互细节改造',
      description: '',
      status: 'running',
      mode: 'worktree',
      branchName: 'feat/ui',
      worktreePath: '/repo/.wt',
      baseBranch: 'main',
      harness: 'codex',
      model: 'gpt-5.4',
      effort: 'xhigh',
      permissionLevel: 'full_auto',
      queueOrder: 0,
      queuedOffline: false,
      createdAt: '2026-12-29T00:00:00Z',
      updatedAt: '2026-12-30T00:00:00Z',
    },
    sessions: [],
    events: [],
    eventsPagination: {
      hasMore: true,
      nextCursor: 'ev:hev_10',
      totalEvents: 500,
    },
    approvals: [],
    comments: [],
    artifacts: [],
    switches: [],
    ...overrides,
  };
}

describe('S2 — Lossless Multi-Window History Merge, Prompt History Hydration & Turn Directory', () => {
  let hostEl: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    clearHydratedThreadPromptHistory();
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    hostEl?.remove();
    hostEl = null;
    document.body.innerHTML = '';
  });

  it('preserves older loaded history when live WS events carry ws_<seq> or DB hev_* IDs and inserts recoverable gap dividers on reconnect gaps', () => {
    const prevWithWsTail = makeBaseDetail({
      events: [
        {
          id: 'hev_old_1',
          seq: -1,
          sessionId: 'ses_1',
          eventType: 'message',
          payload: { role: 'user', text: '早期提问 01' },
          createdAt: '2026-12-29T01:00:00Z',
        },
        {
          id: 'ws_101',
          seq: 101,
          sessionId: 'ses_1',
          eventType: 'message',
          payload: { role: 'assistant', delta: true, text: '流式分片 1' },
          createdAt: '2026-12-29T02:00:00Z',
        },
      ],
      eventsPagination: {
        hasMore: true,
        nextCursor: 'ev:hev_old_1',
        totalEvents: 500,
      },
    });

    const freshOverlappingBySeq = makeBaseDetail({
      events: [
        {
          id: 'hev_db_101',
          seq: 101,
          sessionId: 'ses_1',
          eventType: 'message',
          payload: { role: 'assistant', delta: true, coalesced: true, text: '流式分片 1 完整版' },
          createdAt: '2026-12-29T02:00:00Z',
        },
      ],
      eventsPagination: {
        hasMore: true,
        nextCursor: 'ev:hev_db_101',
        totalEvents: 500,
      },
    });

    const merged = mergeRefreshedTaskDetail(prevWithWsTail, freshOverlappingBySeq);
    expect(merged.events.map((e) => e.id)).toEqual(['hev_old_1', 'hev_db_101']);
    expect(merged.eventsPagination?.nextCursor).toBe('ev:hev_old_1');
    expect(merged.eventGaps).toBeUndefined();

    // Simulate a 20-minute offline reconnect where fresh tail starts strictly after prev tail with no overlap
    const freshAfterOfflineGap = makeBaseDetail({
      events: [
        {
          id: 'hev_new_500',
          seq: -20,
          sessionId: 'ses_1',
          eventType: 'message',
          payload: { role: 'user', text: '断线重连后的新提问 20' },
          createdAt: '2026-12-29T05:00:00Z',
        },
      ],
      eventsPagination: {
        hasMore: true,
        nextCursor: 'ev:hev_new_500',
        totalEvents: 620,
      },
    });

    const lossless = mergeRefreshedTaskDetail(merged, freshAfterOfflineGap);
    expect(lossless.events.map((e) => e.id)).toEqual(['hev_old_1', 'hev_db_101', 'hev_new_500']);
    expect(lossless.eventGaps).toHaveLength(1);
    expect(lossless.eventGaps![0]).toMatchObject({
      afterEventId: 'hev_db_101',
      beforeEventId: 'hev_new_500',
      cursor: 'ev:hev_new_500',
    });

    const blocks = buildTimelineBlocks({
      liveEvents: lossless.events,
      eventGaps: lossless.eventGaps,
      harness: 'codex',
    });
    const gapDivider = blocks.find((b) => b.type === 'divider' && b.canLoadGap);
    expect(gapDivider).toBeTruthy();

    // Filling the gap closes eventGaps cleanly without duplicating neighbors
    const filled = applyTaskHistoryPage(
      lossless,
      't-9f37907b',
      {
        kind: 'events',
        events: [
          {
            id: 'hev_mid_300',
            seq: -10,
            sessionId: 'ses_1',
            eventType: 'message',
            payload: { role: 'user', text: '中间缺失提问 10' },
            createdAt: '2026-12-29T03:30:00Z',
          },
        ],
        hasMore: true,
        nextCursor: 'ev:hev_db_101',
        gapFilled: true,
        totalEvents: 620,
      },
      { fillGapId: lossless.eventGaps![0]!.id },
    );
    expect(filled?.events.map((e) => e.id)).toEqual([
      'hev_old_1',
      'hev_db_101',
      'hev_mid_300',
      'hev_new_500',
    ]);
    expect(filled?.eventGaps).toBeUndefined();
  });

  it('hydrates per-thread Composer prompt history from server turnIndex without losing local chip entries', () => {
    hydrateThreadPromptHistory('task:t-9f37907b', [
      { text: '第 1 轮历史提问 <image path="/tmp/x.png"></image>', timestamp: '2026-12-29T01:00:00Z' },
      { text: '第 2 轮历史提问', timestamp: '2026-12-29T02:00:00Z' },
    ]);
    recordPromptHistory({
      threadKey: 'task:t-9f37907b',
      prompt: '第 3 轮本地新增提问',
      chips: [{ id: 'c1', kind: 'file', label: '@App.tsx', value: 'apps/web/src/App.tsx' }],
    });

    const hist = getHistoryForThread('task:t-9f37907b');
    expect(hist.map((h) => h.prompt)).toEqual([
      '第 1 轮历史提问',
      '第 2 轮历史提问',
      '第 3 轮本地新增提问',
    ]);
    expect(hist[2]!.chips).toHaveLength(1);
  });

  it('renders TurnDirectorySheet across loaded and unloaded cloud turns and dispatches jump + prompt reuse actions', () => {
    const entries = buildTurnDirectoryEntries({
      turnIndex: [
        {
          id: 'ev_u_1',
          seq: -1,
          turnNumber: 1,
          preview: '第一轮架构摸底',
          text: '第一轮架构摸底与边界梳理',
          timestamp: '2026-12-29T01:00:00Z',
          source: 'live',
        },
        {
          id: 'ev_u_41',
          seq: -41,
          turnNumber: 41,
          preview: '第四十一轮细节验收',
          text: '第四十一轮细节验收与部署',
          timestamp: '2026-12-30T01:00:00Z',
          source: 'live',
        },
      ],
      loadedUserBlockIds: new Set(['ev_u_41']),
    });

    expect(entries[0]!.isLoaded).toBe(false);
    expect(entries[1]!.isLoaded).toBe(true);

    const onJump = vi.fn();
    const onReuse = vi.fn();
    const onClose = vi.fn();

    hostEl = document.createElement('div');
    document.body.appendChild(hostEl);
    root = createRoot(hostEl);

    act(() => {
      root!.render(
        <TurnDirectorySheet
          open={true}
          onClose={onClose}
          items={entries}
          isMobileTouch={true}
          onJumpToTurn={onJump}
          onReusePrompt={onReuse}
        />,
      );
    });

    const dialog = document.body.querySelector('[role="dialog"][aria-label="提问历史目录"]');
    expect(dialog).toBeTruthy();
    expect(dialog!.textContent).toContain('云端按需跳转');
    expect(dialog!.textContent).toContain('已加载');

    const reuseBtns = Array.from(dialog!.querySelectorAll('button')).filter((b) =>
      b.textContent?.includes('填入输入框'),
    );
    expect(reuseBtns.length).toBe(2);
    // Default newestFirst=true -> index 1 is turn #1
    act(() => {
      reuseBtns[1]!.click();
    });
    expect(onReuse).toHaveBeenCalledWith('第一轮架构摸底与边界梳理');
    expect(onClose).toHaveBeenCalled();
  });

  it('S3 & S4 — prevents cross-item concatenation, guards running/errored commentary phase, unwraps system & cross-session envelopes, humanizes JS REPL tools, and prevents Cmd+F getEventDetail storms', () => {
    const blocks = buildTimelineBlocks({
      harness: 'codex',
      model: 'gpt-5.4',
      activeTaskRole: 'orchestrator',
      isRunning: true,
      sessions: [
        {
          id: 'ses_orch',
          harness: 'codex',
          role: 'orchestrator',
          model: 'gpt-5.4',
          effort: 'xhigh',
          status: 'running',
          externalThreadId: 'th_1',
          parentSessionId: null,
          handoffSummary: null,
        },
        {
          id: 'ses_sup',
          harness: 'codex',
          role: 'supervisor',
          model: 'gpt-5.4-mini',
          effort: 'medium',
          status: 'ended',
          externalThreadId: 'th_sup',
          parentSessionId: null,
          handoffSummary: null,
        },
      ],
      liveEvents: [
        {
          id: 'u1',
          seq: -1,
          sessionId: 'ses_orch',
          eventType: 'message',
          payload: { role: 'user', text: '优化消息分段可读性' },
          createdAt: '2026-12-30T01:00:00Z',
        },
        {
          id: 'c1',
          seq: 1,
          sessionId: 'ses_orch',
          eventType: 'message',
          payload: {
            role: 'assistant',
            delta: true,
            coalesced: true,
            itemId: 'item_1',
            phase: 'commentary',
            text: '我先读取时间线组件。',
          },
          createdAt: '2026-12-30T01:00:01Z',
        },
        {
          id: 'sup_leak',
          seq: 2,
          sessionId: 'ses_sup',
          eventType: 'message',
          payload: {
            role: 'assistant',
            delta: true,
            text: '监督者旁路巡检结论：主控进展正常。',
          },
          createdAt: '2026-12-30T01:00:02Z',
        },
        {
          id: 'c2',
          seq: 3,
          sessionId: 'ses_orch',
          eventType: 'message',
          payload: {
            role: 'assistant',
            delta: true,
            coalesced: true,
            itemId: 'item_2',
            phase: 'commentary',
            text: '接下来运行单元测试…',
          },
          createdAt: '2026-12-30T01:00:03Z',
        },
        ...Array.from({ length: 10 }, (_, idx) => ({
          id: `tool_omitted_${idx}`,
          seq: 10 + idx,
          sessionId: 'ses_orch',
          eventType: 'tool_result',
          payload: {
            toolName: 'exec',
            category: 'other',
            summary: 'exec',
            outputPreview: 'ok',
            outputOmitted: true,
            outputByteSize: 16384,
            detailEventSeq: 10 + idx,
          },
          createdAt: '2026-12-30T01:00:04Z',
        })),
      ],
    });

    // Supervisor session excluded, distinct coalesced commentary items NOT glued, and running commentary NOT promoted to final_answer!
    const asstBlocks = blocks.filter(
      (b): b is Extract<(typeof blocks)[number], { type: 'message' }> =>
        b.type === 'message' && b.role === 'assistant',
    );
    expect(asstBlocks).toHaveLength(2);
    expect(asstBlocks[0]!.text).toBe('我先读取时间线组件。');
    expect(asstBlocks[0]!.phase).toBe('commentary');
    expect(asstBlocks[1]!.text).toBe('接下来运行单元测试…');
    expect(asstBlocks[1]!.phase).toBe('commentary');

    // System pseudo-user folding, cross-session unwrapping, <image> tag cleanup & JS REPL tool humanization
    expect(
      classifySystemFoldedUserBlock('[SUBTASK_EVENT] subtaskId=t-2 role=implementer status=completed title="CSS 样式改造"'),
    ).toMatchObject({
      tagLabel: '子任务完工回执',
      summary: '「CSS 样式改造」已完成',
    });
    expect(
      unwrapCrossSessionDisplayBody(
        '[CROSS_SESSION_MESSAGE id=smsg_1 fromTaskId=t-1]\n- **发件会话**: 「A」\n- **回信方式**: 请调用 MCP...\n\n请核对接口字段对齐。',
      ),
    ).toBe('请核对接口字段对齐。');
    expect(
      extractEmbeddedCodexImageTags('请参考截图 <image name=[Image #1] path="/repo/.agents/task/ui.png"> </image> 调整间距'),
    ).toEqual({
      cleanText: '请参考截图   调整间距',
      imagePaths: ['/repo/.agents/task/ui.png'],
    });
    expect(
      normalizeLiveToolEvent('tool_result', {
        toolName: 'exec',
        category: 'other',
        summary: 'exec',
      }),
    ).toMatchObject({
      category: 'command',
      summary: '执行内置 JS 脚本',
    });
    expect(
      normalizeLiveToolEvent('tool_call', {
        toolName: 'commandExecution',
        category: 'command',
        summary: "/opt/homebrew/bin/rtk proxy python3 - <<'PY'\nprint(1)\nPY",
        command: "/opt/homebrew/bin/rtk proxy python3 - <<'PY'\nprint(1)\nPY",
      }),
    ).toMatchObject({
      category: 'command',
      summary: '执行 Python 内联脚本',
    });

    // Opening Cmd+F (findOpen=true) expands WorkSpanGroup locally WITHOUT firing getEventDetail HTTP storm!
    const detailSpy = vi.spyOn(tasksApi, 'getEventDetail').mockResolvedValue({
      id: 'tool_omitted_0',
      seq: 10,
      sessionId: 'ses_orch',
      eventType: 'tool_result',
      fullOutput: 'full',
      totalByteSize: 4,
      truncatedToCap: false,
      createdAt: '2026-12-30T01:00:04Z',
    });

    hostEl = document.createElement('div');
    document.body.appendChild(hostEl);
    root = createRoot(hostEl);
    act(() => {
      root!.render(
        <ConversationTimeline
          blocks={blocks}
          viewMode="showAll"
          taskId="t-9f37907b"
          harness="codex"
          isRunning={true}
          findOpen={true}
          emptyText="empty"
          onOpenFilePath={() => {}}
          onZoomImage={() => {}}
        />,
      );
    });

    expect(detailSpy).not.toHaveBeenCalled();
    detailSpy.mockRestore();

    // S5 — Sandboxed HTML preview rewrites relative images (including ../) into inline data: URLs while leaving external URLs intact
    expect(normalizeRelativeAssetPath('.agents/task/sub', '../mockup.png')).toBe(
      '.agents/task/mockup.png',
    );
    expect(normalizeRelativeAssetPath('sub', '../../outside.png')).toBeNull();
    const rewrittenHtml = buildSandboxedHtmlPreviewDoc(
      '<div><img src="../mockup.png" /><img src="https://example.com/a.png" /></div>',
      (rel) =>
        normalizeRelativeAssetPath('.agents/task/sub', rel) === '.agents/task/mockup.png'
          ? 'data:image/png;base64,AAAA'
          : null,
    );
    expect(rewrittenHtml).toContain('data:image/png;base64,AAAA');
    expect(rewrittenHtml).toContain('https://example.com/a.png');

    // Acceptance SOP & ALL_TOOLS review fixes
    expect(
      unwrapCrossSessionDisplayBody(
        '[ACCEPTANCE_REQUEST contractId=hc_1 sourceTaskId=t-1 round=1/5]\n这是提交验收摘要。\n\n## 你的验收与处置操作规程（必须调用 MCP 完成闭环）\n1. 审查代码...',
      ),
    ).toBe('这是提交验收摘要。');
    expect(
      normalizeLiveToolEvent('tool_call', {
        toolName: 'exec',
        category: 'other',
        summary: 'exec',
        command: 'ALL_TOOLS.filter(t => t.name)',
      }),
    ).toMatchObject({
      category: 'search',
      summary: '检索可用工具',
    });
  });
});
