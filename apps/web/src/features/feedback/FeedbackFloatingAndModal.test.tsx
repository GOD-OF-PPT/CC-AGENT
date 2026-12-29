import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { learningsApi, type FeedbackReportItem, type FeedbackSummaryCounts } from '../../lib/api';
import { FeedbackFloatingButton } from './FeedbackFloatingButton';
import { FeedbackModal } from './FeedbackModal';

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function makeFakePngFile(name = 'shot.png'): File {
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
  const f = new File([bytes], name, { type: 'image/png' });
  if (typeof f.arrayBuffer !== 'function') {
    Object.defineProperty(f, 'arrayBuffer', {
      value: () => Promise.resolve(bytes.buffer),
    });
  }
  return f;
}

describe('FeedbackFloatingButton & FeedbackModal interactions and boundaries', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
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
    localStorage.clear();
  });

  it('FeedbackFloatingButton enforces tooltip exclusivity, reflects live badges, hides on overlay, and routes clicks cleanly', async () => {
    const onOpen = vi.fn();
    const idleSummary: FeedbackSummaryCounts = {
      total: 0,
      queued: 0,
      running: 0,
      reviewReady: 0,
      completed: 0,
      failed: 0,
      discarded: 0,
      latestUpdatedAt: null,
    };

    await act(async () => {
      root.render(
        <FeedbackFloatingButton
          summary={idleSummary}
          hasUnreadResult={false}
          hidden={false}
          isDharmaLight={true}
          onOpen={onOpen}
        />,
      );
    });

    const btn = container.querySelector(
      '[data-testid="feedback-floating-button"]',
    ) as HTMLButtonElement;
    expect(btn).toBeTruthy();
    expect(btn.getAttribute('data-tip')).toBeTruthy();
    // Tooltip exclusivity invariant: never combine data-tip and native title
    expect(btn.getAttribute('title')).toBeNull();
    expect(btn.classList.contains('is-dharma-offset')).toBe(true);

    await act(async () => {
      btn.click();
    });
    expect(onOpen).toHaveBeenCalledWith('submit');

    // When reviewReady > 0, renders amber count badge and opens directly into history tab
    await act(async () => {
      root.render(
        <FeedbackFloatingButton
          summary={{ ...idleSummary, total: 2, reviewReady: 2 }}
          hasUnreadResult={true}
          hidden={false}
          onOpen={onOpen}
        />,
      );
    });
    const badge = container.querySelector('.cc-feedback-fab-badge.is-review');
    expect(badge?.textContent).toBe('2');

    await act(async () => {
      btn.click();
    });
    expect(onOpen).toHaveBeenLastCalledWith('history');

    // When hidden=true (modal open), button gets is-hidden & tabIndex=-1
    await act(async () => {
      root.render(
        <FeedbackFloatingButton summary={idleSummary} hidden={true} onOpen={onOpen} />,
      );
    });
    expect(btn.classList.contains('is-hidden')).toBe(true);
    expect(btn.tabIndex).toBe(-1);

    // Drag vertically >= 6px persists position without triggering click, and double-click resets
    await act(async () => {
      root.render(
        <FeedbackFloatingButton summary={idleSummary} hidden={false} onOpen={onOpen} />,
      );
    });
    const makePointerEvent = (type: string, clientY: number) => {
      const ev = new MouseEvent(type, { clientY, button: 0, bubbles: true });
      Object.defineProperty(ev, 'pointerId', { value: 1 });
      Object.defineProperty(ev, 'pointerType', { value: 'mouse' });
      return ev;
    };
    const clicksBefore = onOpen.mock.calls.length;
    await act(async () => {
      btn.dispatchEvent(makePointerEvent('pointerdown', 500));
      btn.dispatchEvent(makePointerEvent('pointermove', 320));
      btn.dispatchEvent(makePointerEvent('pointerup', 320));
      btn.click();
    });
    expect(onOpen.mock.calls.length).toBe(clicksBefore);
    expect(localStorage.getItem('cc_feedback_fab_y_ratio_v1')).toBeTruthy();

    await act(async () => {
      btn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(localStorage.getItem('cc_feedback_fab_y_ratio_v1')).toBeNull();

    // Drag again and reset via right-click (contextmenu) without opening modal
    await act(async () => {
      btn.dispatchEvent(makePointerEvent('pointerdown', 500));
      btn.dispatchEvent(makePointerEvent('pointermove', 340));
      btn.dispatchEvent(makePointerEvent('pointerup', 340));
    });
    expect(localStorage.getItem('cc_feedback_fab_y_ratio_v1')).toBeTruthy();
    expect(btn.getAttribute('data-tip')).toContain('右键恢复默认位置');
    const clicksBeforeContext = onOpen.mock.calls.length;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(localStorage.getItem('cc_feedback_fab_y_ratio_v1')).toBeNull();
    expect(onOpen.mock.calls.length).toBe(clicksBeforeContext);
  });

  it('FeedbackModal submits text + screenshot, guards IME 229, isolates Lightbox Escape, and preserves draft on error', async () => {
    const submitSpy = vi.spyOn(learningsApi, 'submitFeedback');
    const onClose = vi.fn();
    const onFeedbackChanged = vi.fn();
    const onToast = vi.fn();

    await act(async () => {
      root.render(
        <FeedbackModal
          open={true}
          initialTab="submit"
          feedbacks={[]}
          summary={null}
          contextSnapshot={{
            view: 'workbench',
            viewportWidth: 1440,
            viewportHeight: 900,
            deviceKind: 'desktop',
            themePreset: 'song_zen',
            themeMode: 'light',
          }}
          onClose={onClose}
          onRefreshList={vi.fn().mockResolvedValue(undefined)}
          onFeedbackChanged={onFeedbackChanged}
          onOpenSelfOptimizeConsole={vi.fn()}
          onOpenTask={vi.fn()}
          onToast={onToast}
        />,
      );
    });

    const textarea = container.querySelector('#cc-feedback-msg-input') as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();

    // Type feedback text
    await act(async () => {
      setNativeValue(textarea, '右侧面板在窄屏下标题被截断');
    });

    // Attach PNG screenshot via file input
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const pngFile = makeFakePngFile('narrow-title.png');
    Object.defineProperty(fileInput, 'files', {
      value: [pngFile],
      configurable: true,
    });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
    });

    const thumbBtn = container.querySelector('.cc-feedback-thumb-preview') as HTMLButtonElement;
    expect(thumbBtn).toBeTruthy();

    // Open screenshot Lightbox & verify Escape closes ONLY Lightbox (not FeedbackModal)
    await act(async () => {
      thumbBtn.click();
    });
    expect(container.querySelector('[data-testid="feedback-lightbox"]')).toBeTruthy();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('[data-testid="feedback-lightbox"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // IME composition Cmd+Enter must NOT submit
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          metaKey: true,
          keyCode: 229,
          bubbles: true,
        }),
      );
    });
    expect(submitSpy).not.toHaveBeenCalled();

    // Failed submission preserves typed text and screenshot with localized error banner
    submitSpy.mockRejectedValueOnce(new Error('Network offline'));
    const submitBtn = container.querySelector(
      '[data-testid="feedback-submit-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      submitBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(textarea.value).toBe('右侧面板在窄屏下标题被截断');
    expect(container.querySelector('.cc-feedback-thumb-preview')).toBeTruthy();
    expect(container.textContent).toContain('提交反馈失败，您的文字与截图已保留，请重试');

    // Successful submission sends text + screenshot + context, clears draft, switches to history
    const createdFeedback: FeedbackReportItem = {
      id: 'fb_web_1',
      projectId: 'prj_cc',
      hostId: 'hst_1',
      kind: 'bug',
      executionMode: 'self_optimize_pipeline',
      message: '右侧面板在窄屏下标题被截断',
      attachments: [],
      context: { view: 'workbench' },
      status: 'running',
      deliveryNote: '6 角色流水线已启动',
      findingId: 'pof_1',
      optimizationRunId: 'por_1',
      residentTaskId: null,
      residentSessionId: null,
      residentQueueItemId: null,
      pipelineStage: 'scanning',
      stages: [{ role: 'scanner', status: 'running', round: 0 }],
      resolutionSummary: '',
      touchedFiles: [],
      additions: 0,
      deletions: 0,
      mergedCommitSha: null,
      lastError: null,
      actor: 'admin',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
    };
    submitSpy.mockResolvedValueOnce({ feedback: createdFeedback, delivery: 'dispatched' });

    await act(async () => {
      submitBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(submitSpy).toHaveBeenCalledTimes(2);
    const secondCallArg = submitSpy.mock.calls[1]![0];
    expect(secondCallArg.message).toBe('右侧面板在窄屏下标题被截断');
    expect(secondCallArg.attachments).toHaveLength(1);
    expect(secondCallArg.context?.view).toBe('workbench');
    expect(onFeedbackChanged).toHaveBeenCalledWith(createdFeedback);
    expect(container.querySelector('[data-testid="feedback-history-panel"]')).toBeTruthy();
  });

  it('FeedbackModal History tab supports inline Diff preview, merge approval, Escape-isolated reject form, and retry on failed items', async () => {
    const diffSpy = vi
      .spyOn(learningsApi, 'getOptimizationRunDiff')
      .mockRejectedValueOnce(new Error('Temporary diff error'))
      .mockResolvedValue({
        runId: 'por_rev_1',
        projectId: 'prj_cc',
        branchName: 'evo/cc-agent-1',
        status: 'review_ready',
        totalAdditions: 12,
        totalDeletions: 3,
        files: [
          {
            path: 'apps/web/src/styles/theme.css',
            additions: 12,
            deletions: 3,
            patch: '@@ -1,2 +1,4 @@\n+.cc-fixed { gap: 8px; }',
          },
        ],
      });
    const disposeSpy = vi.spyOn(learningsApi, 'disposeFeedback');
    const retrySpy = vi.spyOn(learningsApi, 'retryFeedback');

    const reviewItem: FeedbackReportItem = {
      id: 'fb_review_1',
      projectId: 'prj_cc',
      hostId: 'hst_1',
      kind: 'optimization',
      executionMode: 'self_optimize_pipeline',
      message: '希望优化按钮层级',
      attachments: [],
      context: {},
      status: 'review_ready',
      deliveryNote: '已生成待确认合入提案',
      findingId: 'pof_1',
      optimizationRunId: 'por_rev_1',
      residentTaskId: null,
      residentSessionId: null,
      residentQueueItemId: null,
      pipelineStage: 'settled',
      stages: [
        { role: 'scanner', status: 'passed', round: 0 },
        { role: 'architect', status: 'passed', round: 0 },
        { role: 'implementer', status: 'passed', round: 0 },
        { role: 'reviewer', status: 'passed', round: 0 },
        { role: 'tester', status: 'passed', round: 0 },
        { role: 'evolver', status: 'passed', round: 0 },
      ],
      resolutionSummary: '已完成按钮间距与层级优化，四重门禁全绿',
      touchedFiles: ['apps/web/src/styles/theme.css'],
      additions: 12,
      deletions: 3,
      mergedCommitSha: null,
      lastError: null,
      actor: 'admin',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
    };

    const failedItem: FeedbackReportItem = {
      ...reviewItem,
      id: 'fb_failed_2',
      status: 'failed',
      optimizationRunId: 'por_fail_2',
      resolutionSummary: '门禁校验失败',
      lastError: 'typecheck failed',
    };

    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <FeedbackModal
          open={true}
          initialTab="history"
          feedbacks={[reviewItem, failedItem]}
          summary={{
            total: 2,
            queued: 0,
            running: 0,
            reviewReady: 1,
            completed: 0,
            failed: 1,
            discarded: 0,
            latestUpdatedAt: reviewItem.updatedAt,
          }}
          contextSnapshot={{}}
          onClose={onClose}
          onRefreshList={vi.fn().mockResolvedValue(undefined)}
          onFeedbackChanged={vi.fn()}
          onOpenSelfOptimizeConsole={vi.fn()}
          onOpenTask={vi.fn()}
          onToast={vi.fn()}
        />,
      );
    });

    // Click 查看 Diff -> first call fails, click 重试 must actually retry and load diff
    const diffBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('查看 Diff'),
    ) as HTMLButtonElement;
    await act(async () => {
      diffBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(diffSpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('加载 Diff 失败');

    const retryDiffBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '重试',
    ) as HTMLButtonElement;
    expect(retryDiffBtn).toBeTruthy();
    await act(async () => {
      retryDiffBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(diffSpy).toHaveBeenCalledTimes(2);
    expect(diffSpy).toHaveBeenLastCalledWith('por_rev_1');
    expect(container.textContent).toContain('.cc-fixed { gap: 8px; }');

    // Open reject form -> Escape closes ONLY reject form, while header close button stays enabled
    const rejectBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '驳回',
    ) as HTMLButtonElement;
    await act(async () => {
      rejectBtn.click();
    });
    expect(container.querySelector('.cc-feedback-reject-box')).toBeTruthy();
    const headerCloseBtn = container.querySelector(
      'button[aria-label="关闭反馈弹窗"]',
    ) as HTMLButtonElement;
    expect(headerCloseBtn.disabled).toBe(false);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('.cc-feedback-reject-box')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Verify syntax-colored diff lines rendered cleanly
    expect(container.querySelector('.cc-feedback-diff-line.is-hunk')).toBeTruthy();
    expect(container.querySelector('.cc-feedback-diff-line.is-add')).toBeTruthy();

    // Approve & merge uses two-step ConfirmArm guard: arm -> Escape disarm -> re-arm -> confirm
    disposeSpy.mockResolvedValueOnce({
      feedback: { ...reviewItem, status: 'completed', mergedCommitSha: 'abc1234' },
      run: {} as never,
    });
    const mergeBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('批准并合入主分支'),
    ) as HTMLButtonElement;
    await act(async () => {
      mergeBtn.click();
    });
    expect(mergeBtn.textContent).toContain('确认合入主分支？');
    expect(disposeSpy).not.toHaveBeenCalled();

    // Escape disarms merge confirmation without closing FeedbackModal
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(mergeBtn.textContent).toContain('批准并合入主分支');
    expect(onClose).not.toHaveBeenCalled();
    expect(disposeSpy).not.toHaveBeenCalled();

    // Re-arm and confirm on 2nd click
    await act(async () => {
      mergeBtn.click();
    });
    expect(mergeBtn.textContent).toContain('确认合入主分支？');
    await act(async () => {
      mergeBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(disposeSpy).toHaveBeenCalledWith('fb_review_1', { action: 'merge' });

    // Retry failed item
    retrySpy.mockResolvedValueOnce({
      feedback: { ...failedItem, status: 'running' },
      delivery: 'dispatched',
    });
    const retryBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重新发起自优化'),
    ) as HTMLButtonElement;
    await act(async () => {
      retryBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(retrySpy).toHaveBeenCalledWith('fb_failed_2', {
      executionMode: 'self_optimize_pipeline',
    });
  });

  it('FeedbackModal upgrades stage observability, diff truncation CTA, tab scroll reset, highlight scroll, and broken thumbnail fallback', async () => {
    const longPatch = `@@ -1,2 +1,400 @@\n-old line\n${'+new line with visible diff styling\n'.repeat(240)}`;
    vi.spyOn(learningsApi, 'getOptimizationRunDiff').mockResolvedValue({
      runId: 'por_long_1',
      projectId: 'prj_cc',
      branchName: 'evo/cc-agent-long',
      status: 'review_ready',
      totalAdditions: 240,
      totalDeletions: 1,
      files: [
        {
          path: 'apps/web/src/features/feedback/FeedbackModal.tsx',
          additions: 240,
          deletions: 1,
          patch: longPatch,
        },
      ],
    });

    const reworkItem: FeedbackReportItem = {
      id: 'fb_obs_1',
      projectId: 'prj_cc',
      hostId: 'hst_1',
      kind: 'optimization',
      executionMode: 'self_optimize_pipeline',
      message: '长 Diff 与返工阶段可观测性',
      attachments: [
        {
          id: 'att_broken_1',
          name: 'missing.png',
          mimeType: 'image/png',
          sizeBytes: 1200,
          dataUrl: '/api/learnings/feedbacks/fb_obs_1/attachments/att_broken_1',
        },
      ],
      context: {},
      status: 'running',
      deliveryNote: '正在返工修复',
      findingId: 'pof_obs',
      optimizationRunId: 'por_long_1',
      residentTaskId: null,
      residentSessionId: null,
      residentQueueItemId: null,
      pipelineStage: 'implementing',
      stages: [
        { role: 'scanner', status: 'passed', round: 0, durationMs: 4200, model: 'gpt-5.4' },
        {
          role: 'reviewer',
          status: 'rework',
          round: 1,
          model: 'gemini-4-neon',
          summary: '请补齐 320px 窄屏截断提示与可访问性状态',
        },
      ],
      resolutionSummary: '',
      touchedFiles: [],
      additions: 0,
      deletions: 0,
      mergedCommitSha: null,
      lastError: null,
      actor: 'admin',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
    };

    const settledLongDiffItem: FeedbackReportItem = {
      ...reworkItem,
      id: 'fb_obs_2',
      status: 'review_ready',
      attachments: [],
      stages: [
        { role: 'scanner', status: 'passed', round: 0 },
        { role: 'implementer', status: 'running', round: 0 },
      ],
      resolutionSummary: '大补丁已生成',
      touchedFiles: ['apps/web/src/features/feedback/FeedbackModal.tsx'],
      additions: 240,
      deletions: 1,
    };

    const onClose = vi.fn();
    const onOpenSelfOptimizeConsole = vi.fn();
    const scrollIntoViewMock = vi.fn();
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    try {
      await act(async () => {
        root.render(
          <FeedbackModal
            open={true}
            initialTab="history"
            highlightFeedbackId="fb_obs_2"
            feedbacks={[reworkItem, settledLongDiffItem]}
            summary={{
              total: 2,
              queued: 0,
              running: 1,
              reviewReady: 1,
              completed: 0,
              failed: 0,
              discarded: 0,
              latestUpdatedAt: reworkItem.updatedAt,
            }}
            contextSnapshot={{}}
            onClose={onClose}
            onRefreshList={vi.fn().mockResolvedValue(undefined)}
            onFeedbackChanged={vi.fn()}
            onOpenSelfOptimizeConsole={onOpenSelfOptimizeConsole}
            onOpenTask={vi.fn()}
            onToast={vi.fn()}
          />,
        );
      });

      // Highlighted card scrolled into view automatically
      expect(scrollIntoViewMock).toHaveBeenCalled();

      // Rework stage renders dedicated amber chip, tooltip without title, and live spotlight hint
      const reworkChip = container.querySelector('.cc-feedback-stage-chip.is-rework') as HTMLElement;
      expect(reworkChip).toBeTruthy();
      expect(reworkChip.textContent).toContain('↺');
      expect(reworkChip.getAttribute('data-tip')).toContain('返工中');
      expect(reworkChip.getAttribute('title')).toBeNull();
      const liveHint = container.querySelector('[data-testid="feedback-stage-live-hint-fb_obs_1"]');
      expect(liveHint?.textContent).toContain('返工阶段 ④ 审核');
      expect(liveHint?.textContent).toContain('请补齐 320px 窄屏截断提示');

      // Settled review_ready item normalizes stale running/pending chips into passed/skipped
      const settledCard = container.querySelector('[data-testid="feedback-item-fb_obs_2"]')!;
      expect(settledCard.querySelector('.cc-feedback-stage-chip.is-running')).toBeNull();
      expect(settledCard.querySelector('.cc-feedback-stage-chip.is-skipped')).toBeTruthy();

      // Broken thumbnail image gracefully degrades to fallback chip
      const thumbImg = container.querySelector('.cc-feedback-mini-thumb img') as HTMLImageElement;
      expect(thumbImg).toBeTruthy();
      await act(async () => {
        thumbImg.dispatchEvent(new Event('error'));
      });
      expect(container.querySelector('.cc-feedback-mini-thumb.is-broken')?.textContent).toContain(
        '图片不可用',
      );

      // Long diff shows colored lines + honest truncation bar with direct Self-Optimize Console CTA
      const diffBtn = Array.from(settledCard.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('查看 Diff'),
      ) as HTMLButtonElement;
      await act(async () => {
        diffBtn.click();
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(settledCard.querySelector('.cc-feedback-diff-line.is-del')).toBeTruthy();
      const consoleLink = settledCard.querySelector(
        '.cc-feedback-diff-console-link',
      ) as HTMLButtonElement;
      expect(consoleLink).toBeTruthy();
      expect(settledCard.textContent).toContain('已截断展示前 6,000 字符');
      await act(async () => {
        consoleLink.click();
      });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onOpenSelfOptimizeConsole).toHaveBeenCalledTimes(1);

      // Switching tabs resets scrollTop to 0
      const scrollBody = container.querySelector('.v3-modal-scroll-body') as HTMLDivElement;
      scrollBody.scrollTop = 240;
      const submitTab = Array.from(container.querySelectorAll('[role="tab"]')).find((t) =>
        t.textContent?.includes('提交反馈'),
      ) as HTMLButtonElement;
      await act(async () => {
        submitTab.click();
      });
      expect(scrollBody.scrollTop).toBe(0);
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });
});
