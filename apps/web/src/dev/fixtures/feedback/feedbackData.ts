import type { FeedbackReportItem, FeedbackSummaryCounts } from '../../../lib/api';
import {
  fuzzList,
  FUZZ_LONG_CJK_TITLE,
  FUZZ_UNBROKEN_MODEL_TOKEN,
  FUZZ_RAW_CLI_DIAGNOSTIC,
  FUZZ_DEEP_FILE_PATH,
  FUZZ_MARKDOWN_DOCUMENT,
} from '../fuzz';

const statuses = ['review_ready', 'running', 'failed', 'queued', 'completed', 'discarded'] as const;
const timestamp = '2026-11-09T10:28:00Z';

export const stressContext = {
  view: '工作台',
  activeProjectName: `跨主机项目 · ${FUZZ_LONG_CJK_TITLE} / ${FUZZ_UNBROKEN_MODEL_TOKEN}`,
  activeTaskId: 'feedback-stress-2026',
};

export const reports = fuzzList<FeedbackReportItem>(({ index }) => {
  const status = statuses[index % statuses.length]!;
  const resident = index % 5 === 1;
  return {
    id: `example-${index}`,
    projectId: null,
    hostId: null,
    kind: index % 2 ? 'optimization' : 'bug',
    executionMode: resident ? 'resident_session' : 'self_optimize_pipeline',
    message: `在手机上切换工作区后，输入框挡住了提交按钮。\n${FUZZ_LONG_CJK_TITLE} · 第 ${index + 1} 次复现\n${FUZZ_UNBROKEN_MODEL_TOKEN}\n${FUZZ_MARKDOWN_DOCUMENT}`,
    attachments: [],
    context: stressContext,
    status,
    deliveryNote: status === 'queued' ? '已保存，等待主机上线。' : '',
    findingId: null,
    optimizationRunId: resident ? null : `run-${index}`,
    residentTaskId: resident ? `task-${index}` : null,
    residentSessionId: null,
    residentQueueItemId: null,
    pipelineStage: null,
    stages: [],
    resolutionSummary: status === 'completed' ? '已修复窄屏下的提交按钮遮挡。' : '',
    touchedFiles: [FUZZ_DEEP_FILE_PATH],
    additions: 157,
    deletions: 34,
    mergedCommitSha: null,
    lastError: status === 'failed' ? FUZZ_RAW_CLI_DIAGNOSTIC : null,
    actor: 'fixture',
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: status === 'completed' ? timestamp : null,
  };
}, 30);

export function counts(items: FeedbackReportItem[]): FeedbackSummaryCounts {
  const count = (status: FeedbackReportItem['status']) =>
    items.filter((item) => item.status === status).length;
  return {
    total: items.length,
    queued: count('queued'),
    running: count('running'),
    reviewReady: count('review_ready'),
    completed: count('completed'),
    failed: count('failed'),
    discarded: count('discarded'),
    latestUpdatedAt: items.length ? timestamp : null,
  };
}

export function attachScreenshots(input: HTMLInputElement) {
  const transfer = new DataTransfer();
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 160;
  const ctx = canvas.getContext('2d')!;
  // Synthetic attachments only. No screen capture permission or external images.
  for (const label of ['工作台', '会话', '编辑器', '提交结果']) {
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--well');
    ctx.fillRect(0, 0, 320, 160);
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--ink');
    ctx.font = '600 26px sans-serif';
    ctx.fillText(label, 22, 57);
    ctx.font = '18px sans-serif';
    ctx.fillText(FUZZ_LONG_CJK_TITLE, 22, 103, 280);
    const bytes = Uint8Array.from(atob(canvas.toDataURL().split(',')[1]!), (c) => c.charCodeAt(0));
    transfer.items.add(new File([bytes], `${label}-${FUZZ_UNBROKEN_MODEL_TOKEN}.png`, { type: 'image/png' }));
  }
  input.files = transfer.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}
