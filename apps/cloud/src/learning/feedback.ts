import crypto from 'node:crypto';
import type { AttachmentPayload } from '@cc-agent/protocol';
import type {
  FeedbackClientContext,
  FeedbackExecutionMode,
  FeedbackKind,
  FeedbackReportRow,
  FeedbackStatus,
  OptimizationStageRecord,
  StoredFeedbackAttachment,
} from '../db/schema.js';
import type { ProjectFeatureNodeView } from './featureTree.js';
import { neutralizeEmbeddedSlashCommands, redactLearningSecrets } from './persona.js';

export const MAX_FEEDBACK_MESSAGE_CHARS = 10_000;
export const MAX_FEEDBACK_ATTACHMENTS = 4;
export const MAX_FEEDBACK_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_FEEDBACK_TOTAL_IMAGE_BYTES = 10 * 1024 * 1024;

export const ALLOWED_FEEDBACK_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
]);

export interface FeedbackAttachmentInput {
  name: string;
  mimeType: string;
  dataBase64: string;
}

export interface FeedbackReportView {
  id: string;
  projectId: string | null;
  hostId: string | null;
  kind: FeedbackKind;
  executionMode: FeedbackExecutionMode;
  message: string;
  attachments: StoredFeedbackAttachment[];
  context: FeedbackClientContext;
  status: FeedbackStatus;
  deliveryNote: string;
  findingId: string | null;
  optimizationRunId: string | null;
  residentTaskId: string | null;
  residentSessionId: string | null;
  residentQueueItemId: string | null;
  pipelineStage: string | null;
  stages: OptimizationStageRecord[];
  resolutionSummary: string;
  touchedFiles: string[];
  additions: number;
  deletions: number;
  mergedCommitSha: string | null;
  lastError: string | null;
  actor: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface FeedbackSummaryCounts {
  total: number;
  queued: number;
  running: number;
  reviewReady: number;
  completed: number;
  failed: number;
  discarded: number;
  latestUpdatedAt: string | null;
}

export interface FeedbackPromptMeta {
  feedbackId: string;
  kind: FeedbackKind;
  message: string;
  contextSummary?: string | null;
  stagedAttachmentPaths?: string[];
}

function estimateBase64Bytes(b64: string): number {
  const clean = b64.replace(/\s+/g, '');
  if (!clean) return 0;
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

function mimeToExtension(mimeType: string): string {
  const low = mimeType.toLowerCase();
  if (low === 'image/jpeg' || low === 'image/jpg') return 'jpg';
  if (low === 'image/webp') return 'webp';
  if (low === 'image/gif') return 'gif';
  return 'png';
}

export function normalizeFeedbackAttachments(
  raw?: ReadonlyArray<FeedbackAttachmentInput> | null,
): {
  stored: StoredFeedbackAttachment[];
  wire: AttachmentPayload[];
} {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { stored: [], wire: [] };
  }
  if (raw.length > MAX_FEEDBACK_ATTACHMENTS) {
    throw new Error(`最多仅支持上传 ${MAX_FEEDBACK_ATTACHMENTS} 张截图`);
  }

  let totalBytes = 0;
  const stored: StoredFeedbackAttachment[] = [];
  const wire: AttachmentPayload[] = [];

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]!;
    const rawMime = String(item.mimeType ?? '').trim().toLowerCase();
    const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
    if (!ALLOWED_FEEDBACK_IMAGE_MIMES.has(rawMime)) {
      throw new Error(`截图格式不支持：${rawMime || '未知格式'}（仅支持 PNG / JPEG / WebP / GIF）`);
    }

    let cleanB64 = String(item.dataBase64 ?? '').trim();
    const dataPrefix = /^data:image\/[a-zA-Z0-9.+-]+;base64,/i;
    if (dataPrefix.test(cleanB64)) {
      cleanB64 = cleanB64.replace(dataPrefix, '');
    }
    cleanB64 = cleanB64.replace(/\s+/g, '');
    if (!cleanB64 || !/^[A-Za-z0-9+/=]+$/.test(cleanB64)) {
      throw new Error(`第 ${i + 1} 张截图内容编码无效`);
    }

    const bytes = estimateBase64Bytes(cleanB64);
    if (bytes <= 0) {
      throw new Error(`第 ${i + 1} 张截图内容为空`);
    }
    if (bytes > MAX_FEEDBACK_IMAGE_BYTES) {
      throw new Error(`第 ${i + 1} 张截图超出单张 4 MB 大小上限，请压缩后重试`);
    }
    totalBytes += bytes;
    if (totalBytes > MAX_FEEDBACK_TOTAL_IMAGE_BYTES) {
      throw new Error('截图总体积超出 10 MB 上限，请减少截图数量或压缩后重试');
    }

    const ext = mimeToExtension(mimeType);
    const rawName = String(item.name ?? '').trim();
    const baseClean =
      rawName
        .replace(/\.[^.]+$/, '')
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 48) || `screenshot_${i + 1}`;
    const safeName = `${baseClean}.${ext}`;
    const attId = `fbat_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;

    stored.push({
      id: attId,
      name: safeName,
      mimeType,
      sizeBytes: bytes,
      dataUrl: `data:${mimeType};base64,${cleanB64}`,
    });
    wire.push({
      name: safeName,
      mimeType,
      dataBase64: cleanB64,
    });
  }

  return { stored, wire };
}

export function storedAttachmentsToWirePayloads(
  stored?: ReadonlyArray<StoredFeedbackAttachment> | null,
): AttachmentPayload[] {
  if (!Array.isArray(stored) || stored.length === 0) return [];
  const out: AttachmentPayload[] = [];
  for (const item of stored.slice(0, MAX_FEEDBACK_ATTACHMENTS)) {
    const dataUrl = typeof item.dataUrl === 'string' ? item.dataUrl : '';
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx < 0) continue;
    const dataBase64 = dataUrl.slice(commaIdx + 1).trim();
    if (!dataBase64) continue;
    out.push({
      name: item.name || 'screenshot.png',
      mimeType: item.mimeType || 'image/png',
      dataBase64,
    });
  }
  return out;
}

export function sanitizeFeedbackClientContext(
  raw?: FeedbackClientContext | null,
): FeedbackClientContext {
  if (!raw || typeof raw !== 'object') return {};
  const cleanStr = (v: unknown, maxLen: number): string | null => {
    if (typeof v !== 'string') return null;
    const trimmed = redactLearningSecrets(v.trim()).text;
    return trimmed ? trimmed.slice(0, maxLen) : null;
  };
  const cleanNum = (v: unknown, min: number, max: number): number | null => {
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.max(min, Math.min(max, Math.round(n)));
  };
  return {
    ...(cleanStr(raw.view, 64) ? { view: cleanStr(raw.view, 64) } : {}),
    ...(cleanStr(raw.routePath, 200) ? { routePath: cleanStr(raw.routePath, 200) } : {}),
    ...(cleanStr(raw.activeTaskId, 80) ? { activeTaskId: cleanStr(raw.activeTaskId, 80) } : {}),
    ...(cleanStr(raw.activeTaskTitle, 140)
      ? { activeTaskTitle: cleanStr(raw.activeTaskTitle, 140) }
      : {}),
    ...(cleanStr(raw.activeHarness, 40)
      ? { activeHarness: cleanStr(raw.activeHarness, 40) }
      : {}),
    ...(cleanStr(raw.activeModel, 120) ? { activeModel: cleanStr(raw.activeModel, 120) } : {}),
    ...(cleanStr(raw.activeProjectId, 80)
      ? { activeProjectId: cleanStr(raw.activeProjectId, 80) }
      : {}),
    ...(cleanStr(raw.activeProjectName, 120)
      ? { activeProjectName: cleanStr(raw.activeProjectName, 120) }
      : {}),
    ...(cleanNum(raw.viewportWidth, 200, 8000) !== null
      ? { viewportWidth: cleanNum(raw.viewportWidth, 200, 8000) }
      : {}),
    ...(cleanNum(raw.viewportHeight, 200, 8000) !== null
      ? { viewportHeight: cleanNum(raw.viewportHeight, 200, 8000) }
      : {}),
    ...(raw.deviceKind === 'desktop' || raw.deviceKind === 'mobile'
      ? { deviceKind: raw.deviceKind }
      : {}),
    ...(cleanStr(raw.themePreset, 40) ? { themePreset: cleanStr(raw.themePreset, 40) } : {}),
    ...(raw.themeMode === 'light' || raw.themeMode === 'dark'
      ? { themeMode: raw.themeMode }
      : {}),
    ...(cleanStr(raw.recentError, 400) ? { recentError: cleanStr(raw.recentError, 400) } : {}),
  };
}

export function formatFeedbackContextSummary(context?: FeedbackClientContext | null): string {
  if (!context || typeof context !== 'object') return '';
  const parts: string[] = [];
  if (context.view) parts.push(`页面视图: ${context.view}`);
  if (context.routePath) parts.push(`路径: ${context.routePath}`);
  if (context.viewportWidth && context.viewportHeight) {
    parts.push(
      `视口: ${context.viewportWidth}×${context.viewportHeight}${context.deviceKind ? ` (${context.deviceKind})` : ''}`,
    );
  }
  if (context.themePreset || context.themeMode) {
    parts.push(`主题: ${[context.themePreset, context.themeMode].filter(Boolean).join(' / ')}`);
  }
  if (context.activeProjectName || context.activeProjectId) {
    parts.push(`当前项目: ${context.activeProjectName || context.activeProjectId}`);
  }
  if (context.activeTaskId) {
    parts.push(
      `当前会话: ${context.activeTaskId}${context.activeTaskTitle ? ` (${context.activeTaskTitle})` : ''}`,
    );
  }
  if (context.activeHarness || context.activeModel) {
    parts.push(
      `当前引擎/模型: ${[context.activeHarness, context.activeModel].filter(Boolean).join(' / ')}`,
    );
  }
  if (context.recentError) {
    parts.push(`前端近期报错: ${context.recentError}`);
  }
  return parts.join(' · ');
}

export function buildFeedbackCustomFocus(opts: {
  feedbackId: string;
  kind: FeedbackKind;
  message: string;
  context?: FeedbackClientContext | null;
  stagedAttachmentPaths?: string[];
}): string {
  const kindLabel = opts.kind === 'optimization' ? '体验优化建议' : '使用问题修复';
  const safeMsg = neutralizeEmbeddedSlashCommands(redactLearningSecrets(opts.message.trim()).text);
  const ctxSummary = formatFeedbackContextSummary(opts.context);
  const lines = [
    `[用户主动提交的 CC-AGENT ${kindLabel} · ${opts.feedbackId}]`,
    safeMsg,
  ];
  if (ctxSummary) {
    lines.push(`页面上下文：${neutralizeEmbeddedSlashCommands(ctxSummary)}`);
  }
  if (opts.stagedAttachmentPaths && opts.stagedAttachmentPaths.length > 0) {
    lines.push(
      `用户附带截图（已落盘至隔离 worktree 排除目录，请使用视觉/读文件能力核查）：${opts.stagedAttachmentPaths.map((p) => `\`${p}\``).join(', ')}`,
    );
  }
  lines.push(
    '请以解决此用户反馈为本轮最高优先级：定位同源根因、覆盖 Desktop + 320px/375px 移动端与 6 主题边界、补齐定向回归测试并输出清晰中文修复摘要以反馈给用户。',
  );
  return lines.join('\n');
}

export function buildFeedbackBriefMarkdown(opts: {
  feedbackId: string;
  kind: FeedbackKind;
  message: string;
  context?: FeedbackClientContext | null;
  stagedAttachmentPaths?: string[];
  createdAtIso?: string;
}): string {
  const kindLabel = opts.kind === 'optimization' ? '体验优化建议 (optimization)' : '问题修复 (bug)';
  const safeMsg = neutralizeEmbeddedSlashCommands(redactLearningSecrets(opts.message.trim()).text);
  const ctxSummary = formatFeedbackContextSummary(opts.context);
  const lines = [
    `# CC-AGENT 用户反馈单 (${opts.feedbackId})`,
    '',
    `- **类型**：${kindLabel}`,
    `- **提交时间**：${opts.createdAtIso ?? new Date().toISOString()}`,
    ...(ctxSummary ? [`- **运行上下文**：${neutralizeEmbeddedSlashCommands(ctxSummary)}`] : []),
    '',
    '## 用户原始描述',
    '',
    safeMsg,
  ];
  if (opts.stagedAttachmentPaths && opts.stagedAttachmentPaths.length > 0) {
    lines.push('', '## 附带截图文件（隔离沙箱相对路径）', '');
    opts.stagedAttachmentPaths.forEach((p, idx) => {
      lines.push(`${idx + 1}. \`${p}\``);
    });
  }
  return lines.join('\n') + '\n';
}

const FEEDBACK_KEYWORD_HINTS: ReadonlyArray<{
  pattern: RegExp;
  nodePrefixes: string[];
  surfaceBias?: 'ui_ux' | 'cloud' | 'host' | 'boundary';
}> = [
  {
    pattern: /移动端|手机|safari|320px|375px|抽屉|底栏|dock|触控|滑动|键盘|横屏/i,
    nodePrefixes: ['ui.shell.mobile-dock', 'ui.shell', 'ui.composer'],
    surfaceBias: 'ui_ux',
  },
  {
    pattern: /输入框|composer|粘贴|草稿|暂存|stash|队列|queue|发送|斜杠|\/|@|\$|ime|输入法|截图|附件/i,
    nodePrefixes: ['ui.composer', 'ui.shell'],
    surfaceBias: 'ui_ux',
  },
  {
    pattern: /主题|暗色|浅色|颜色|对比度|木鱼|禅|敦煌|宋韵|样式|布局|css|弹窗|modal|按钮|悬浮|界面|ui|ux|排版|字体|图标|滚动|遮挡/i,
    nodePrefixes: ['ui.shell', 'ui.settings', 'ui.composer', 'ui.timeline'],
    surfaceBias: 'ui_ux',
  },
  {
    pattern: /时间线|消息|流式|markdown|mermaid|代码块|折叠|diff|审阅|检查器|inspector|右侧|终端|terminal|pty/i,
    nodePrefixes: ['ui.timeline', 'ui.inspector', 'ui.diff'],
    surfaceBias: 'ui_ux',
  },
  {
    pattern: /侧边栏|sidebar|会话列表|置顶|归档|搜索|跳转|jump|快捷键/i,
    nodePrefixes: ['ui.sidebar', 'ui.shell'],
    surfaceBias: 'ui_ux',
  },
  {
    pattern: /设置|settings|配对|宿主机|host|离线|重连|ws|websocket|心跳/i,
    nodePrefixes: ['ui.settings', 'host.transport', 'cloud.hub'],
    surfaceBias: 'boundary',
  },
  {
    pattern: /配额|quota|额度|切换|模型|model|渠道|channel|handoff|交接|codex|claude|droid|antigravity|dsh/i,
    nodePrefixes: ['harness.', 'quota.', 'ui.composer.model'],
    surfaceBias: 'boundary',
  },
  {
    pattern: /自优化|自进化|学习|learn|feedback|反馈|自动化|定时|cron|工作流|workflow|看板|kanban/i,
    nodePrefixes: ['evolution.', 'learning.', 'automation.', 'ui.automations'],
    surfaceBias: 'cloud',
  },
];

export function inferFeedbackSurface(opts: {
  message: string;
  kind: FeedbackKind;
  hasAttachments: boolean;
  context?: FeedbackClientContext | null;
}): 'ui_ux' | 'cloud' | 'host' | 'boundary' {
  const text = `${opts.message} ${opts.context?.view ?? ''}`;
  for (const hint of FEEDBACK_KEYWORD_HINTS) {
    if (hint.pattern.test(text) && hint.surfaceBias) {
      return hint.surfaceBias;
    }
  }
  if (opts.hasAttachments || opts.kind === 'optimization') {
    return 'ui_ux';
  }
  return 'boundary';
}

export function inferFeatureNodeKeyForFeedback(
  allNodes: ReadonlyArray<ProjectFeatureNodeView>,
  opts: {
    message: string;
    kind: FeedbackKind;
    hasAttachments: boolean;
    context?: FeedbackClientContext | null;
  },
): string | null {
  if (allNodes.length === 0) return null;
  const leafNodes = allNodes.filter((n) => !n.children || n.children.length === 0);
  const candidates = leafNodes.length > 0 ? leafNodes : allNodes;
  const rawText = `${opts.message} ${opts.context?.view ?? ''} ${opts.context?.routePath ?? ''}`.toLowerCase();

  const preferredPrefixes: string[] = [];
  for (const hint of FEEDBACK_KEYWORD_HINTS) {
    if (hint.pattern.test(rawText)) {
      preferredPrefixes.push(...hint.nodePrefixes);
    }
  }

  let bestNode: ProjectFeatureNodeView | null = null;
  let bestScore = -1;
  for (const node of candidates) {
    let score = 0;
    const hay = `${node.nodeKey} ${node.title} ${node.description} ${node.webPaths.join(' ')} ${node.cloudPaths.join(' ')} ${node.hostPaths.join(' ')}`.toLowerCase();
    for (let i = 0; i < preferredPrefixes.length; i++) {
      const pref = preferredPrefixes[i]!.toLowerCase();
      if (node.nodeKey.toLowerCase().startsWith(pref) || hay.includes(pref)) {
        score += 30 - Math.min(i * 3, 15);
      }
    }
    if (opts.hasAttachments && node.webPaths.length > 0) {
      score += 12;
    }
    if (opts.kind === 'optimization' && node.defaultTrack === 'ui_review_card') {
      score += 6;
    }
    // Lightweight token overlap with title & description
    const tokens = rawText
      .split(/[\s,.;:!?/\\()[\]{}"'`，。；：！？、（）【】]+/)
      .filter((t) => t.length >= 2)
      .slice(0, 24);
    for (const tok of tokens) {
      if (hay.includes(tok)) {
        score += 4;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestNode = node;
    }
  }

  return bestNode?.nodeKey ?? candidates[0]?.nodeKey ?? null;
}

export function serializeFeedbackReport(
  row: FeedbackReportRow,
  opts?: { includeDataUrl?: boolean },
): FeedbackReportView {
  const includeDataUrl = opts?.includeDataUrl === true;
  const rawAttachments = Array.isArray(row.attachmentsJson)
    ? (row.attachmentsJson as StoredFeedbackAttachment[])
    : [];
  const attachments: StoredFeedbackAttachment[] = rawAttachments.map((att) => ({
    ...att,
    dataUrl: includeDataUrl
      ? att.dataUrl
      : `/api/learnings/feedbacks/${encodeURIComponent(row.id)}/attachments/${encodeURIComponent(att.id)}`,
  }));
  const context =
    row.contextJson && typeof row.contextJson === 'object'
      ? (row.contextJson as FeedbackClientContext)
      : {};
  const stages = Array.isArray(row.stagesJson)
    ? (row.stagesJson as OptimizationStageRecord[])
    : [];
  const touchedFiles = Array.isArray(row.touchedFilesJson)
    ? (row.touchedFilesJson as unknown[]).filter((x): x is string => typeof x === 'string')
    : [];
  const validStatuses = new Set<FeedbackStatus>([
    'queued',
    'running',
    'review_ready',
    'completed',
    'failed',
    'discarded',
  ]);
  const status: FeedbackStatus = validStatuses.has(row.status as FeedbackStatus)
    ? (row.status as FeedbackStatus)
    : 'queued';

  return {
    id: row.id,
    projectId: row.projectId ?? null,
    hostId: row.hostId ?? null,
    kind: row.kind === 'optimization' ? 'optimization' : 'bug',
    executionMode:
      row.executionMode === 'resident_session' ? 'resident_session' : 'self_optimize_pipeline',
    message: row.message,
    attachments,
    context,
    status,
    deliveryNote: row.deliveryNote ?? '',
    findingId: row.findingId ?? null,
    optimizationRunId: row.optimizationRunId ?? null,
    residentTaskId: row.residentTaskId ?? null,
    residentSessionId: row.residentSessionId ?? null,
    residentQueueItemId: row.residentQueueItemId ?? null,
    pipelineStage: row.pipelineStage ?? null,
    stages,
    resolutionSummary: row.resolutionSummary ?? '',
    touchedFiles,
    additions: Number(row.additions ?? 0) || 0,
    deletions: Number(row.deletions ?? 0) || 0,
    mergedCommitSha: row.mergedCommitSha ?? null,
    lastError: row.lastError ?? null,
    actor: row.actor ?? 'owner',
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
    completedAt: row.completedAt
      ? row.completedAt instanceof Date
        ? row.completedAt.toISOString()
        : String(row.completedAt)
      : null,
  };
}

export function decodeStoredFeedbackAttachment(
  att: StoredFeedbackAttachment,
): { mimeType: string; bytes: Buffer } | null {
  const dataUrl = typeof att.dataUrl === 'string' ? att.dataUrl : '';
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) return null;
  const b64 = dataUrl.slice(commaIdx + 1).trim();
  if (!b64) return null;
  const mimeType = ALLOWED_FEEDBACK_IMAGE_MIMES.has(att.mimeType?.toLowerCase() ?? '')
    ? att.mimeType
    : 'image/png';
  try {
    return { mimeType, bytes: Buffer.from(b64, 'base64') };
  } catch {
    return null;
  }
}

export function summarizeFeedbackReports(
  items: ReadonlyArray<FeedbackReportView>,
): FeedbackSummaryCounts {
  const counts: FeedbackSummaryCounts = {
    total: items.length,
    queued: 0,
    running: 0,
    reviewReady: 0,
    completed: 0,
    failed: 0,
    discarded: 0,
    latestUpdatedAt: null,
  };
  for (const item of items) {
    if (item.status === 'queued') counts.queued++;
    else if (item.status === 'running') counts.running++;
    else if (item.status === 'review_ready') counts.reviewReady++;
    else if (item.status === 'completed') counts.completed++;
    else if (item.status === 'failed') counts.failed++;
    else if (item.status === 'discarded') counts.discarded++;

    if (!counts.latestUpdatedAt || item.updatedAt > counts.latestUpdatedAt) {
      counts.latestUpdatedAt = item.updatedAt;
    }
  }
  return counts;
}
