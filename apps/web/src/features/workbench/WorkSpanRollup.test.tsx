import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import type { ExternalPreviewMessage } from '../../lib/api';
import {
  buildTimelineBlocks,
  ConversationTimeline,
  groupTimelineRenderUnits,
} from './ConversationTimeline';

describe('ConversationTimeline Antigravity-aligned WorkSpanRollup, Step Progress & Turn Footer', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('collapses interleaved thinking + tools + update_steps + schedule into single-line WorkSpan rows, hides raw English CoT, renders synthetic file changes, and defers turn footer to true turn end', async () => {
    const history: ExternalPreviewMessage[] = [
      {
        id: 'u1',
        role: 'user',
        text: '请修复自进化系统并部署上线',
        timestamp: '2026-12-24T07:20:00Z',
      },
      {
        id: 'r1',
        role: 'reasoning',
        text: 'Verification suites passing completely across protocols, typechecking, and backend.',
        timestamp: '2026-12-24T07:20:10Z',
      },
      {
        id: 'f1',
        role: 'tool',
        text: '正在运行全量协议与测试校验',
        timestamp: '2026-12-24T07:20:11Z',
        toolMeta: {
          toolName: 'update_focus',
          category: 'phase',
          summary: '正在运行全量协议与测试校验',
        },
      },
      {
        id: 'c1',
        role: 'tool',
        text: 'pnpm test',
        timestamp: '2026-12-24T07:20:12Z',
        endTimestamp: '2026-12-24T07:20:31Z',
        toolMeta: {
          toolName: 'run_command',
          category: 'command',
          summary: 'pnpm test',
          command: 'pnpm test',
        },
      },
      {
        id: 'a1',
        role: 'assistant',
        text: '全量本地验证已全部通过，正在通过 `./scripts/deploy-prebuilt.sh` 发布至生产 VPS。',
        timestamp: '2026-12-24T07:20:31Z',
      },
      {
        id: 'r2',
        role: 'reasoning',
        text: 'Deployment script execution succeeded, bringing the container online.',
        timestamp: '2026-12-24T07:25:00Z',
      },
      {
        id: 'e1',
        role: 'tool',
        text: 'edit_file · apps/cloud/src/hosts/hub.ts',
        timestamp: '2026-12-24T07:25:10Z',
        toolMeta: {
          toolName: 'edit_file',
          category: 'edit',
          summary: 'edit_file · apps/cloud/src/hosts/hub.ts',
          filePath: '/Users/gordon/githome/CC-AGENT/apps/cloud/src/hosts/hub.ts',
          additions: 119,
          deletions: 12,
        },
      },
      {
        id: 'st1',
        role: 'tool',
        text: '步骤进度 (2/3)',
        timestamp: '2026-12-24T07:26:00Z',
        toolMeta: {
          toolName: 'update_steps',
          category: 'plan',
          summary: '步骤进度 (2/3)',
          todos: [
            { content: '修复代码', status: 'completed' },
            { content: '运行全量校验', status: 'completed' },
            { content: '线上健康实测', status: 'in_progress' },
          ],
        },
      },
      {
        id: 'r3',
        role: 'reasoning',
        text: 'Initial inspection of the startup logs shows the status automatically recovered.',
        timestamp: '2026-12-24T07:32:00Z',
      },
      {
        id: 'sc1',
        role: 'tool',
        text: '已等待定时唤醒 (25s)',
        timestamp: '2026-12-24T07:32:31Z',
        endTimestamp: '2026-12-24T07:32:31Z',
        toolMeta: {
          toolName: 'schedule',
          category: 'wait',
          summary: '已等待定时唤醒 (25s)',
        },
      },
      {
        id: 'u2',
        role: 'user',
        text: '顺便检查已经定时运行的自进化基座流程是否完备',
        timestamp: '2026-12-24T07:45:00Z',
      },
    ];

    const blocks = buildTimelineBlocks({
      importedHistory: history,
      harness: 'antigravity',
    });
    const units = groupTimelineRenderUnits(blocks);

    // Turn 1 structure: user -> work_span(31s) -> assistant(deferFooter) -> work_span(12m, 2/3 steps) -> synthetic_changes -> turn_footer -> Turn 2 user
    expect(units.map((u) => u.kind)).toEqual([
      'block',
      'work_span',
      'block',
      'work_span',
      'synthetic_changes',
      'turn_footer',
      'block',
    ]);

    const openedFiles: string[] = [];
    await act(async () => {
      root.render(
        <ConversationTimeline
          blocks={blocks}
          viewMode="showAll"
          harness="antigravity"
          emptyText="empty"
          onOpenFilePath={(p) => openedFiles.push(p)}
          onZoomImage={() => {}}
        />,
      );
    });

    const workHeads = Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-work-span-head'));
    expect(workHeads).toHaveLength(2);
    expect(workHeads[0]!.textContent).toContain('已工作 31s');
    expect(workHeads[1]!.textContent).toContain('已工作 12m');
    expect(workHeads[1]!.textContent).toContain('2/3 步');

    // Collapsed view must NOT leak raw English thinking snippets or bare "schedule" text
    expect(container.textContent).not.toContain('Verification suites passing');
    expect(container.textContent).not.toContain('Deployment script execution succeeded');
    expect(container.textContent).not.toContain('Initial inspection of the startup logs');

    // Synthetic turn-end file changes summary card renders +119 -12 and opens file on click
    const changesCard = container.querySelector('.v3-turn-changes-card');
    expect(changesCard?.textContent).toContain('1 个文件已变更');
    expect(changesCard?.textContent).toContain('+119');
    expect(changesCard?.textContent).toContain('−12');

    // Turn footer appears AFTER synthetic_changes (NOT prematurely above the second work span!)
    const allSlots = Array.from(container.querySelectorAll('.v3-block-slot'));
    const changesSlotIdx = allSlots.findIndex((el) => el.querySelector('.v3-turn-changes-card'));
    const footerSlotIdx = allSlots.findIndex((el) => el.classList.contains('slot-turn-footer'));
    expect(changesSlotIdx).toBeGreaterThan(-1);
    expect(footerSlotIdx).toBeGreaterThan(changesSlotIdx);

    // Expanding second work span reveals full details (todo checklist + thinking + edit + schedule)
    await act(async () => {
      workHeads[1]!.click();
    });
    expect(container.querySelector('.v3-work-span-body')).not.toBeNull();
    expect(container.textContent).toContain('已等待定时唤醒 (25s)');

    // Clicking "查看变更" on single edited file opens it directly in inspector
    const reviewBtn = container.querySelector<HTMLButtonElement>('.v3-turn-changes-review-btn');
    await act(async () => {
      reviewBtn!.click();
    });
    expect(openedFiles).toEqual(['/Users/gordon/githome/CC-AGENT/apps/cloud/src/hosts/hub.ts']);
  });
});
