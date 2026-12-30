import type { GitDiffFile, HarnessKind } from '@cc-agent/protocol';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { highlightCodeHtml } from '../../components/ui/CodeHighlight';
import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  CodeBracketsIcon,
  ColumnsIcon,
  CopyIcon,
  DiffIcon,
  FileCodeIcon,
  FileTextIcon,
  FolderIcon,
  ImageIcon,
  InfoIcon,
  LayersIcon,
  QuoteIcon,
  RefreshIcon,
  RewindIcon,
  SearchIcon,
  TerminalIcon,
} from '../../components/ui/icons';
import { MarkdownContent } from '../../components/ui/MarkdownContent';
import { Badge, Banner, Button, HarnessBadge, StatePanel, StatusDot, StudioSelect } from '../../components/ui/primitives';
import { EFFORT_LABELS } from '../../lib/modelCatalog';
import { hasActiveConfirmArm, useConfirmArm, useKeyedConfirmArm } from '../../components/ui/ConfirmArm';
import { CHILD_DISMISSIBLE_POPOVER_SELECTOR, useModalFocus } from '../../lib/useModalFocus';
import {
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isFinePointerDevice,
  useBackDismiss,
  useIsMobileTouch,
} from '../../lib/mobileTouch';
import { formatShortcutForOs, useCopyFeedback } from '../../lib/shortcuts';
import { formatUiError } from '../../lib/uiError';
import {
  externalApi,
  projectsApi,
  tasksApi,
  type ExternalSessionItem,
  type HostItem,
  type ProjectFileEntry,
  type ProjectItem,
  type TaskDetailResponse,
  type TaskItem,
  type ThreadCheckpointItem,
} from '../../lib/api';
import type { ThemePreset } from '../../lib/theme';
import type { CloudWSClient } from '../../lib/ws';
import { DesignGalleryView } from '../artifacts/DesignGalleryView';
import { clippedDiffCodeStyle, clippedDiffRowStyle, getDiffPreview } from '../review/diffPreviewBudget';
import { TerminalView } from '../terminal/TerminalView';

export type InspectorTab = 'files' | 'diff' | 'artifacts' | 'subtasks' | 'details' | 'terminal';

export type InspectorTarget =
  | { kind: 'task'; task: TaskItem; detail: TaskDetailResponse | null; project: ProjectItem | null }
  | { kind: 'external'; session: ExternalSessionItem; project: ProjectItem | null }
  | { kind: 'project'; project: ProjectItem | null };

const WIN_ABS_DRIVE_RE = /^[A-Za-z]:\//;

function normalizePreviewSlashPath(raw: string): string {
  let cleaned = raw.trim();
  if (/^file:\/\//i.test(cleaned)) {
    if (/^file:\/\/localhost(?=\/|[A-Za-z]:)/i.test(cleaned)) {
      cleaned = cleaned.replace(/^file:\/\/localhost/i, '');
    } else if (/^file:\/\/(?=\/|[A-Za-z]:)/i.test(cleaned)) {
      cleaned = cleaned.replace(/^file:\/\//i, '');
    }
  }
  cleaned = cleaned.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i, '');
  cleaned = cleaned.replace(/:\d+(?::\d+)?$/, '');
  if (/%[0-9A-Fa-f]{2}/.test(cleaned)) {
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // keep raw when URI escape is malformed
    }
  }
  return cleaned.replace(/\\/g, '/').replace(/^\/+([A-Za-z]:\/)/, '$1');
}

export function isHostPathWithinRoot(filePath: string, rootPath?: string | null): boolean {
  const normFile = normalizePreviewSlashPath(filePath).replace(/\/+$/, '');
  const normRoot = normalizePreviewSlashPath(rootPath ?? '').replace(/\/+$/, '');
  if (!normFile || !normRoot) return false;
  const caseInsensitive = WIN_ABS_DRIVE_RE.test(normFile) || WIN_ABS_DRIVE_RE.test(normRoot);
  const f = caseInsensitive ? normFile.toLowerCase() : normFile;
  const r = caseInsensitive ? normRoot.toLowerCase() : normRoot;
  return f === r || f.startsWith(`${r}/`);
}

export function joinHostFilePath(rootPath: string, relPath: string): string {
  const cleanRoot = rootPath.trim().replace(/[\\/]+$/, '');
  const cleanRel = relPath.trim().replace(/^[\\/]+/, '');
  if (!cleanRoot) return cleanRel;
  if (!cleanRel) return cleanRoot;
  const useBackslash = cleanRoot.includes('\\') || /^[A-Za-z]:/.test(cleanRoot);
  const sep = useBackslash ? '\\' : '/';
  const formattedRoot = useBackslash ? cleanRoot.replace(/\//g, '\\') : cleanRoot.replace(/\\/g, '/');
  const formattedRel = useBackslash ? cleanRel.replace(/\//g, '\\') : cleanRel.replace(/\\/g, '/');
  return `${formattedRoot}${sep}${formattedRel}`;
}

export interface PreviewFileLocation {
  isAbsolute: boolean;
  isExternal: boolean;
  parentDir: string | null;
  baseName: string;
  fullPath: string;
}

export function resolvePreviewFileLocation(
  filePath: string,
  workspaceRoot?: string | null,
): PreviewFileLocation {
  const slashPath = normalizePreviewSlashPath(filePath);
  const abs = slashPath.startsWith('/') || WIN_ABS_DRIVE_RE.test(slashPath);
  const parts = slashPath.split('/').filter(Boolean);
  const baseName = parts[parts.length - 1] ?? filePath;

  if (!abs) {
    return {
      isAbsolute: false,
      isExternal: false,
      parentDir: null,
      baseName,
      fullPath: slashPath,
    };
  }

  const useWinSep = WIN_ABS_DRIVE_RE.test(slashPath);
  const trimmedSlash = slashPath.replace(/\/+$/, '');
  const lastSlash = trimmedSlash.lastIndexOf('/');
  const parentSlash = lastSlash > 0 ? trimmedSlash.slice(0, lastSlash) : null;
  const parentDir =
    parentSlash && parentSlash !== '/' && !/^[A-Za-z]:$/.test(parentSlash)
      ? useWinSep
        ? parentSlash.replace(/\//g, '\\')
        : parentSlash
      : null;
  const fullPath = useWinSep ? trimmedSlash.replace(/\//g, '\\') : trimmedSlash;
  const inWorkspace = Boolean(workspaceRoot && isHostPathWithinRoot(trimmedSlash, workspaceRoot));

  return {
    isAbsolute: true,
    isExternal: !inWorkspace,
    parentDir,
    baseName,
    fullPath,
  };
}

export function normalizeLineRange(
  anchorLine: number,
  targetLine: number,
): { startLine: number; endLine?: number } {
  const a = Math.max(1, Math.floor(anchorLine));
  const b = Math.max(1, Math.floor(targetLine));
  const startLine = Math.min(a, b);
  const endLine = Math.max(a, b);
  return endLine > startLine ? { startLine, endLine } : { startLine };
}

export function formatQuotaCountdown(resetAt?: string | null, nowMs = Date.now()): string {
  if (!resetAt) return '';
  const targetMs = Date.parse(resetAt);
  if (!Number.isFinite(targetMs)) return '';
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return '即将重置';
  const totalMins = Math.ceil(diffMs / 60_000);
  if (totalMins < 60) return `${totalMins}m`;
  const totalHours = Math.floor(totalMins / 60);
  const remMins = totalMins % 60;
  if (totalHours < 24) {
    return remMins > 0 ? `${totalHours}h ${remMins}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

const NOISE_DIFF_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|go\.sum|Cargo\.lock|poetry\.lock|Gemfile\.lock|composer\.lock)$/i,
  /(?:^|\/)(?:__tests__|__snapshots__|__mocks__)\//i,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/i,
  /_test\.go$/i,
  /\.snap$/i,
  /\.min\.(?:js|css)$/i,
  /\.map$/i,
];

export function isNoiseDiffFile(filePath: string): boolean {
  const clean = filePath.replace(/\\/g, '/').trim();
  if (!clean) return false;
  return NOISE_DIFF_PATTERNS.some((re) => re.test(clean));
}

export function formatFileRangeChip(
  filePath: string,
  startLine: number,
  endLine?: number,
): { label: string; rangeText: string; citation: string } {
  const norm = normalizeLineRange(startLine, endLine ?? startLine);
  const rangeText =
    norm.endLine && norm.endLine > norm.startLine
      ? `L${norm.startLine}–L${norm.endLine}`
      : `L${norm.startLine}`;
  const base = filePath.replace(/\\/g, '/').split('/').pop() || filePath;
  const citation =
    norm.endLine && norm.endLine > norm.startLine
      ? `@${filePath}:${norm.startLine}-${norm.endLine}`
      : `@${filePath}:${norm.startLine}`;
  return {
    label: `${base}:${rangeText}`,
    rangeText,
    citation,
  };
}

export function normalizeRelativeAssetPath(baseDir: string, relAsset: string): string | null {
  const stack = baseDir
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean);
  const parts = relAsset.replace(/\\/g, '/').split('/');
  for (const seg of parts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return stack.length > 0 ? stack.join('/') : null;
}

export function extractRelativeHtmlImagePaths(rawHtml: string, baseDir: string): string[] {
  if (!rawHtml) return [];
  const found = new Set<string>();
  const imgRe = /<img\b[^>]*?\bsrc=(["'])([^"']+)\1/gi;
  let m: RegExpExecArray | null;
  while ((m = imgRe.exec(rawHtml)) !== null) {
    const trimmed = (m[2] ?? '').trim();
    if (
      !trimmed ||
      /^(?:https?:|data:|blob:|mailto:|javascript:|\/\/|#)/i.test(trimmed) ||
      !/\.(?:png|jpe?g|gif|webp|svg|bmp|ico)(?:[?#].*)?$/i.test(trimmed)
    ) {
      continue;
    }
    const cleanRel = trimmed.replace(/[?#].*$/, '');
    const normalized = normalizeRelativeAssetPath(baseDir, cleanRel);
    if (normalized) found.add(normalized);
  }
  return Array.from(found).slice(0, 16);
}

export function buildSandboxedHtmlPreviewDoc(
  rawHtml: string,
  resolveRelativeImageUrl?: (relPath: string) => string | null,
): string {
  if (!rawHtml || !resolveRelativeImageUrl) return rawHtml;
  return rawHtml.replace(
    /(<img\b[^>]*?\bsrc=)(["'])([^"']+)\2/gi,
    (full, prefix: string, quote: string, srcVal: string) => {
      const trimmed = srcVal.trim();
      if (
        !trimmed ||
        /^(?:https?:|data:|blob:|mailto:|javascript:|\/\/|#)/i.test(trimmed) ||
        !/\.(?:png|jpe?g|gif|webp|svg|bmp|ico)(?:[?#].*)?$/i.test(trimmed)
      ) {
        return full;
      }
      const cleanRel = trimmed.replace(/[?#].*$/, '');
      const resolved = resolveRelativeImageUrl(cleanRel);
      return resolved ? `${prefix}${quote}${resolved}${quote}` : full;
    },
  );
}

export function inferHighlightLang(filePath: string): string {
  const clean = filePath.replace(/\\/g, '/').trim();
  const base = (clean.split('/').pop() || '').toLowerCase();
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile';
  const dot = base.lastIndexOf('.');
  if (dot < 0) return '';
  const ext = base.slice(dot + 1);
  const map: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    mts: 'typescript',
    cts: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    json: 'json',
    jsonc: 'json',
    sh: 'bash',
    bash: 'bash',
    zsh: 'bash',
    py: 'python',
    go: 'go',
    rs: 'rust',
    yml: 'yaml',
    yaml: 'yaml',
    css: 'css',
    scss: 'css',
    html: 'xml',
    htm: 'xml',
    xml: 'xml',
    svg: 'xml',
    vue: 'xml',
    sql: 'sql',
    md: 'markdown',
    mdx: 'markdown',
    diff: 'diff',
    patch: 'diff',
    java: 'java',
    ps1: 'powershell',
    toml: 'ini',
    ini: 'ini',
    conf: 'ini',
    cfg: 'ini',
  };
  return map[ext] || '';
}

export function splitHighlightedHtmlLines(html: string): string[] {
  const rawLines = html.split('\n');
  const openStack: string[] = [];
  return rawLines.map((rawLine) => {
    const prefix = openStack.join('');
    const tagRe = /<span\b[^>]*>|<\/span>/g;
    let m: RegExpExecArray | null;
    while ((m = tagRe.exec(rawLine)) !== null) {
      if (m[0] === '</span>') {
        openStack.pop();
      } else {
        openStack.push(m[0]);
      }
    }
    const suffix = '</span>'.repeat(openStack.length);
    return `${prefix}${rawLine}${suffix}`;
  });
}

const DEFAULT_DIFF_VISIBLE_LINES = 300;

const DOCK_BLOCKING_OVERLAY_SELECTOR = [
  '.v3-modal-backdrop',
  '.v3-approval-sheet-backdrop',
  '.v3-confirm-modal-backdrop',
  '.v3-takeover-backdrop',
  '.v3-switch-preflight-backdrop',
  '.cc-ap-backdrop',
  '.v3-jump-backdrop',
  '.v3-shortcuts-backdrop',
  '.v3-text-modal-backdrop',
  '.cc-lightbox-backdrop',
  '.cc-feedback-lightbox',
  '.cc-feedback-backdrop',
  '.v4-quota-info-sheet-backdrop',
  '.v5-mobile-control-sheet',
  '.v3-stash-popover.is-mobile-sheet',
  '.v3-mobile-sheet-backdrop',
  '.v3-model-sheet-backdrop',
  '[role="dialog"][aria-modal="true"]',
].join(', ');

function isDockBlockedByHigherOverlay(ownTrapEl?: HTMLElement | null): boolean {
  if (typeof document === 'undefined' || typeof window === 'undefined') return false;
  const overlays = Array.from(document.querySelectorAll<HTMLElement>(DOCK_BLOCKING_OVERLAY_SELECTOR));
  for (const el of overlays) {
    if (el.getAttribute('aria-hidden') === 'true') continue;
    const style = window.getComputedStyle(el);
    if (style.display !== 'none' && style.visibility !== 'hidden') {
      return true;
    }
  }
  const active = document.activeElement;
  const activeTrap = active instanceof Element ? active.closest('[data-escape-trap="true"]') : null;
  if (activeTrap) {
    if (!ownTrapEl || (activeTrap !== ownTrapEl && !ownTrapEl.contains(activeTrap))) {
      return true;
    }
  }
  return false;
}

function normalizeSubEntries(items: ProjectFileEntry[], reqSub: string): ProjectFileEntry[] {
  const cleanSub = reqSub.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const prefix = cleanSub ? `${cleanSub}/` : '';
  return items.map((item) => {
    const norm = item.path.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!prefix) {
      return norm === item.path ? item : { ...item, path: norm };
    }
    if (norm.startsWith(prefix)) {
      return norm === item.path ? item : { ...item, path: norm };
    }
    return { ...item, path: `${prefix}${norm.replace(/^\/+/, '')}` };
  });
}

type DiffDraftRange = {
  filePath: string;
  startLine: number;
  endLine?: number;
  side: 'old' | 'new';
};

function formatDiffDraftRangeLabel(range: { startLine: number; endLine?: number }): string {
  return range.endLine && range.endLine > range.startLine
    ? `L${range.startLine}–L${range.endLine}`
    : `L${range.startLine}`;
}

function isSameDiffDraftRange(a: DiffDraftRange | null, b: DiffDraftRange | null): boolean {
  if (!a || !b) return false;
  return (
    a.filePath === b.filePath &&
    a.startLine === b.startLine &&
    (a.endLine ?? null) === (b.endLine ?? null) &&
    a.side === b.side
  );
}

export interface RightInspectorDockProps {
  activeTab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  onCollapse: () => void;
  hidden?: boolean;
  dockWidth?: number;
  dockWide?: boolean;
  onChangeDockWidth?: (nextWidth: number) => void;
  onToggleDockWide?: () => void;
  target: InspectorTarget;
  checkpoints?: ThreadCheckpointItem[];
  rewindDrawerRequestSeq?: number;
  requestedTurnSeq?: { turnSeq: number; seq: number } | null;
  requestedPreview?: { path: string; line?: number } | null;
  onClearRequestedPreview?: () => void;
  pendingTerminalCommand?: { text: string; seq: number } | null;
  onConsumePendingTerminalCommand?: () => void;
  onCiteFileRange?: (payload: {
    filePath: string;
    startLine: number;
    endLine?: number;
    snippet: string;
  }) => void;
  onQuoteTerminalOutput?: (text: string) => void;
  onAttachReviewComments?: (comments: TaskDetailResponse['comments']) => void;
  onFilesLoaded?: (paths: string[]) => void;
  onDiffStatsChange?: (stats: { files: number; add: number; del: number } | null) => void;
  onZoomImage?: (src: string, alt?: string) => void;
  hosts: HostItem[];
  selectedHostId: string | null;
  tasks: TaskItem[];
  ws: CloudWSClient | null;
  theme: 'dark' | 'light';
  themePreset?: ThemePreset;
  onSelectHost: (hostId: string) => void;
  onRefreshDetail: () => Promise<void>;
  onOpenFullDiff: () => void;
  onOpenPlanApproval?: () => void;
  onOpenTimeline?: () => void;
  onSelectTask: (taskId: string) => void;
}

const INSPECTOR_PERMISSION_LABELS: Record<string, string> = {
  read_only: '只读',
  approve_writes: '请求审查',
  auto_in_worktree: '自动',
  full_auto: '极速',
};

const INSPECTOR_MODE_LABELS: Record<string, string> = {
  worktree: '隔离 Worktree',
  main_dir: '主目录直连',
};

export function formatCliVersionShort(raw?: string | null): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  let candidate = trimmed;
  if (candidate.startsWith('{')) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      const v = parsed.version ?? parsed.cliVersion ?? parsed.tag ?? parsed.name;
      if (typeof v === 'string' && v.trim()) {
        candidate = v.trim();
      } else {
        return '';
      }
    } catch {
      const m = candidate.match(/"(?:version|cliVersion)"\s*:\s*"([^"]+)"/i);
      if (m?.[1]) candidate = m[1].trim();
      else return '';
    }
  }
  const firstLine = candidate.split(/\r?\n/)[0]?.trim() ?? '';
  const semverMatch = firstLine.match(/\bv?\d+\.\d+(?:\.\d+)?(?:[-+][0-9a-z.-]+)?\b/i);
  if (semverMatch && firstLine.length > 22) {
    return semverMatch[0].slice(0, 22);
  }
  return firstLine.length > 22 ? `${firstLine.slice(0, 21)}…` : firstLine;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatShortTime(ts?: string | null): string {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function RightInspectorDock({
  activeTab,
  onTabChange,
  onCollapse,
  hidden = false,
  dockWidth = 396,
  dockWide = false,
  onChangeDockWidth,
  onToggleDockWide,
  target,
  checkpoints: propCheckpoints,
  rewindDrawerRequestSeq = 0,
  requestedTurnSeq = null,
  requestedPreview,
  onClearRequestedPreview,
  pendingTerminalCommand = null,
  onConsumePendingTerminalCommand,
  onCiteFileRange,
  onQuoteTerminalOutput,
  onAttachReviewComments,
  onFilesLoaded,
  onDiffStatsChange,
  onZoomImage,
  hosts,
  selectedHostId,
  tasks,
  ws,
  theme,
  themePreset = 'song_zen',
  onSelectHost,
  onRefreshDetail,
  onOpenFullDiff,
  onOpenPlanApproval,
  onOpenTimeline,
  onSelectTask,
}: RightInspectorDockProps) {
  const [treeOpen, setTreeOpen] = useState(true);
  const [mobileFileView, setMobileFileView] = useState<'list' | 'detail'>('list');
  const isMobileTouch = useIsMobileTouch(920);
  const [subPath, setSubPath] = useState('');
  const [rootPathLabel, setRootPathLabel] = useState('');
  const [fileRootPathLabel, setFileRootPathLabel] = useState<string | null>(null);
  const [entries, setEntries] = useState<ProjectFileEntry[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [fileFilter, setFileFilter] = useState('');
  const [fileFilterFocused, setFileFilterFocused] = useState(false);
  const [remoteSearchEntries, setRemoteSearchEntries] = useState<ProjectFileEntry[] | null>(null);
  const [remoteSearching, setRemoteSearching] = useState(false);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<{
    attempt: number;
    path: string;
    content: string;
    size: number;
    truncated: boolean;
    isBase64?: boolean;
    mimeType?: string;
  } | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [failedImageAttempt, setFailedImageAttempt] = useState<number | null>(null);
  const [renderMd, setRenderMd] = useState(true);
  const [codeWrap, setCodeWrap] = useState(true);
  const fileCopy = useCopyFeedback(1600);
  const [pendingScrollLine, setPendingScrollLine] = useState<number | null>(null);
  const [highlightedLine, setHighlightedLine] = useState<number | null>(null);
  const [codeSelectRange, setCodeSelectRange] = useState<{
    filePath: string;
    startLine: number;
    endLine?: number;
  } | null>(null);
  const fileCodePreRef = useRef<HTMLPreElement | null>(null);
  const dirReqSeqRef = useRef(0);
  const dirLoadedScopeRef = useRef<string | null>(null);
  const inFlightDirScopeRef = useRef<string | null>(null);
  const fileReqSeqRef = useRef(0);
  const diffReqSeqRef = useRef(0);
  const diffActionSeqRef = useRef(0);
  const artActionSeqRef = useRef(0);
  const artBusyRef = useRef(false);
  const inFlightDiffScopeRef = useRef<string | null>(null);
  const diffLoadedScopeKeyRef = useRef<string | null>(null);
  const diffFilesRef = useRef<GitDiffFile[]>([]);
  const diffActionBusyRef = useRef(false);
  const pendingCommentIdsRef = useRef<Record<string, boolean>>({});
  const onDiffStatsChangeRef = useRef(onDiffStatsChange);
  onDiffStatsChangeRef.current = onDiffStatsChange;

  const targetKind = target.kind;
  const targetTaskId = target.kind === 'task' ? target.task.id : null;
  const targetWorktreePath = target.kind === 'task' ? (target.task.worktreePath ?? '') : '';
  const targetProjectId = target.project?.id ?? null;
  const targetProjectRepoPath = target.project?.repoPath ?? '';
  const targetExtId = target.kind === 'external' ? target.session.id : null;
  const targetExtCwd = target.kind === 'external' ? (target.session.cwd ?? '') : '';

  // Persistent terminal mount flag (keeps live PTY across tab switches)
  const [terminalMounted, setTerminalMounted] = useState(() => activeTab === 'terminal');

  const targetKey =
    target.kind === 'task'
      ? `task:${target.task.id}`
      : target.kind === 'external'
        ? `ext:${target.session.id}`
        : `prj:${target.project?.id ?? 'none'}`;
  const targetKeyRef = useRef(targetKey);
  targetKeyRef.current = targetKey;
  const prevTargetKeyRef = useRef(targetKey);

  // Code Review inline diff, multi-line annotation, viewed/noise filtering, Commit/PR & Rewind state
  const [diffScopeState, setDiffScopeState] = useState<{
    targetKey: string;
    scope: 'working' | 'turn';
    turnSeq: number | null;
  }>(() =>
    requestedTurnSeq && requestedTurnSeq.seq > 0
      ? { targetKey, scope: 'turn', turnSeq: requestedTurnSeq.turnSeq }
      : { targetKey, scope: 'working', turnSeq: null },
  );
  const [diffFiles, setDiffFiles] = useState<GitDiffFile[]>([]);
  const [diffStats, setDiffStats] = useState({ add: 0, del: 0 });
  const [diffLoadedScopeKey, setDiffLoadedScopeKey] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffLoadError, setDiffLoadError] = useState<{ scopeKey: string; message: string } | null>(null);
  const [diffActionError, setDiffActionError] = useState<string | null>(null);
  const [hideNoiseFiles, setHideNoiseFiles] = useState(false);
  const [diffFileQuery, setDiffFileQuery] = useState('');
  const [diffFileQueryFocused, setDiffFileQueryFocused] = useState(false);
  const [viewedFiles, setViewedFiles] = useState<Record<string, boolean>>({});
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({});
  const [expandedDiffLines, setExpandedDiffLines] = useState<Record<string, boolean>>({});
  const mergeConfirm = useConfirmArm(3500);
  const draftCancelConfirm = useConfirmArm(3000);
  const deleteNoteConfirm = useKeyedConfirmArm(3500);
  const retainedDraftDiscardConfirm = useConfirmArm(3000);
  const diffCardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const draftBoxRef = useRef<HTMLDivElement | null>(null);
  const draftGuardBackdropRef = useRef<HTMLDivElement | null>(null);
  const draftGuardCardRef = useRef<HTMLDivElement | null>(null);
  const retainedDraftBarRef = useRef<HTMLDivElement | null>(null);
  const retainedDraftTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const inlineDraftInputRef = useRef<HTMLInputElement | null>(null);
  const [draftRange, setDraftRange] = useState<DiffDraftRange | null>(null);
  const [draftCommentBody, setDraftCommentBody] = useState('');
  const [pendingDraftSwitch, setPendingDraftSwitch] = useState<{
    nextRange: DiffDraftRange;
  } | null>(null);
  const draftRangeRef = useRef<DiffDraftRange | null>(draftRange);
  draftRangeRef.current = draftRange;
  const draftCommentBodyRef = useRef(draftCommentBody);
  draftCommentBodyRef.current = draftCommentBody;
  const [diffActionBusy, setDiffActionBusy] = useState(false);
  const [draftingPr, setDraftingPr] = useState(false);
  const [pendingCommentIds, setPendingCommentIds] = useState<Record<string, boolean>>({});
  const [diffNotice, setDiffNotice] = useState<string | null>(null);
  const [prCreatedInfo, setPrCreatedInfo] = useState<{ number: number; url: string } | null>(null);
  const [remoteSearchError, setRemoteSearchError] = useState<string | null>(null);
  const [rulesSyncExpanded, setRulesSyncExpanded] = useState(false);
  const [commitDrawerOpen, setCommitDrawerOpen] = useState(false);
  const [commitMessage, setCommitMessage] = useState('');
  const [prDrawerOpen, setPrDrawerOpen] = useState(false);
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [rewindOpen, setRewindOpen] = useState(false);
  const [gitMenuOpen, setGitMenuOpen] = useState(false);
  const gitMenuRef = useRef<HTMLDivElement | null>(null);
  const gitMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const gitMenuPopoverRef = useRef<HTMLDivElement | null>(null);
  const [gitMenuFixedPos, setGitMenuFixedPos] = useState<{
    top: number;
    left: number;
    maxHeight: number;
  } | null>(null);
  const rewindConfirmRef = useRef<HTMLDivElement | null>(null);
  const [confirmRewindTarget, setConfirmRewindTarget] = useState<ThreadCheckpointItem | null>(null);
  const [rewindRestoreFiles, setRewindRestoreFiles] = useState(false);

  // Artifacts cross-review & rule-sync state
  const [crossReviewHarness, setCrossReviewHarness] = useState<HarnessKind>('droid');
  const [rulesSyncDiff, setRulesSyncDiff] = useState<{
    files: Array<{ targetFile: string; changed: boolean; unifiedDiff: string }>;
  } | null>(null);
  const [artBusy, setArtBusy] = useState(false);
  const [artNotice, setArtNotice] = useState<string | null>(null);
  const [artError, setArtError] = useState<string | null>(null);
  const [ledgerNotesOpen, setLedgerNotesOpen] = useState(false);
  const [ledgerNotesDraft, setLedgerNotesDraft] = useState('');
  const [ledgerNotesLoadedForTask, setLedgerNotesLoadedForTask] = useState<string | null>(null);
  const [ledgerGoalOpen, setLedgerGoalOpen] = useState(false);
  const [ledgerGoalDraft, setLedgerGoalDraft] = useState('');

  const activeTask = target.kind === 'task' ? target.task : null;
  const activeTaskId = activeTask?.id ?? null;
  const activeTaskIdRef = useRef(activeTaskId);
  activeTaskIdRef.current = activeTaskId;
  const activeDetail = target.kind === 'task' ? target.detail : null;
  const checkpoints = useMemo<ThreadCheckpointItem[]>(
    () => propCheckpoints ?? activeDetail?.checkpoints ?? [],
    [propCheckpoints, activeDetail?.checkpoints],
  );
  const isDiffScopeForCurrentTarget = diffScopeState.targetKey === targetKey;
  const diffScope: 'working' | 'turn' = isDiffScopeForCurrentTarget ? diffScopeState.scope : 'working';
  const selectedTurnSeq: number | null = isDiffScopeForCurrentTarget ? diffScopeState.turnSeq : null;
  const effectiveTurnSeq = diffScope === 'turn' ? selectedTurnSeq : null;
  const currentDiffScopeKey = activeTaskId
    ? effectiveTurnSeq !== null
      ? `${activeTaskId}::turn::${effectiveTurnSeq}`
      : `${activeTaskId}::working`
    : null;
  const hasLoadedCurrentScope = Boolean(currentDiffScopeKey && diffLoadedScopeKey === currentDiffScopeKey);
  const activeDiffLoadError =
    diffLoadError && diffLoadError.scopeKey === currentDiffScopeKey ? diffLoadError.message : null;
  const hasPreservedDiffFiles = hasLoadedCurrentScope && diffFiles.length > 0;
  const isBlockingLoadError = Boolean(activeDiffLoadError) && !hasPreservedDiffFiles;
  const isBlockingLoading =
    (diffLoading || (!hasLoadedCurrentScope && !activeDiffLoadError)) && !hasPreservedDiffFiles;

  const defaultRootLabel =
    target.kind === 'task'
      ? target.task.worktreePath || target.project?.repoPath || ''
      : target.kind === 'external'
        ? target.session.cwd || target.project?.repoPath || ''
        : target.project?.repoPath || '';
  const workspaceRootRef = useRef(defaultRootLabel);
  workspaceRootRef.current = rootPathLabel || defaultRootLabel;

  // Mount terminal once first opened or triggered by pending command, and keep alive across tab switches
  useEffect(() => {
    if (activeTab === 'terminal' || pendingTerminalCommand) {
      setTerminalMounted(true);
    }
  }, [activeTab, pendingTerminalCommand]);

  // Open Rewind drawer when triggered from header button
  useEffect(() => {
    if (rewindDrawerRequestSeq > 0) {
      setRewindOpen(true);
    }
  }, [rewindDrawerRequestSeq]);

  const restoreGitMenuFocusRef = useRef(false);

  useEffect(() => {
    if (hidden || activeTab !== 'files') {
      setFileFilterFocused(false);
    }
  }, [hidden, activeTab]);

  useEffect(() => {
    if (hidden || activeTab !== 'diff') {
      setGitMenuOpen(false);
      setDiffFileQueryFocused(false);
      mergeConfirm.disarm();
    }
  }, [hidden, activeTab, mergeConfirm.disarm]);

  useEffect(() => {
    if (hidden || activeTab !== 'diff' || !rewindOpen) {
      if (!diffActionBusyRef.current) {
        setConfirmRewindTarget(null);
      }
    }
  }, [hidden, activeTab, rewindOpen]);

  useEffect(() => {
    if (!gitMenuOpen) {
      mergeConfirm.disarm();
      setGitMenuFixedPos(null);
    }
  }, [gitMenuOpen, mergeConfirm.disarm]);

  useBackDismiss(
    !hidden && activeTab === 'diff' && gitMenuOpen,
    () => {
      setGitMenuOpen(false);
      mergeConfirm.disarm();
      return true;
    },
    'dock-git-menu',
  );

  useEffect(() => {
    if (!gitMenuOpen || hidden || activeTab !== 'diff') return;
    restoreGitMenuFocusRef.current = false;
    const prevFocused =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const firstEnabledItem = gitMenuPopoverRef.current?.querySelector<HTMLButtonElement>(
      '[role="menuitem"]:not(:disabled)',
    );
    firstEnabledItem?.focus();

    const onDown = (e: PointerEvent) => {
      if (gitMenuRef.current && gitMenuRef.current.contains(e.target as Node)) return;
      restoreGitMenuFocusRef.current = false;
      setGitMenuOpen(false);
    };
    const onFocusIn = (e: FocusEvent) => {
      const targetEl = e.target instanceof Element ? e.target : null;
      if (!targetEl) return;
      if (targetEl.closest(DOCK_BLOCKING_OVERLAY_SELECTOR)) {
        restoreGitMenuFocusRef.current = false;
        setGitMenuOpen(false);
        mergeConfirm.disarm();
      }
    };
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (hasActiveConfirmArm() || isDockBlockedByHigherOverlay(gitMenuRef.current)) return;
        e.preventDefault();
        e.stopPropagation();
        restoreGitMenuFocusRef.current = true;
        setGitMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    window.addEventListener('keydown', onKeyCapture, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
      window.removeEventListener('keydown', onKeyCapture, true);
      if (restoreGitMenuFocusRef.current && prevFocused && prevFocused.isConnected) {
        prevFocused.focus();
      }
    };
  }, [gitMenuOpen, hidden, activeTab, mergeConfirm.disarm]);

  useLayoutEffect(() => {
    if (hidden || activeTab !== 'diff' || !gitMenuOpen) return;
    const computePos = () => {
      const btn = gitMenuBtnRef.current;
      const pop = gitMenuPopoverRef.current;
      if (!btn || !pop) return;
      const btnRect = btn.getBoundingClientRect();
      if (btnRect.width === 0 && btnRect.height === 0) {
        setGitMenuFixedPos(null);
        return;
      }
      const vv = window.visualViewport;
      const vvLeft = vv?.offsetLeft ?? 0;
      const vvTop = vv?.offsetTop ?? 0;
      const vvWidth = vv?.width ?? window.innerWidth;
      const vvHeight = vv?.height ?? window.innerHeight;
      const popRect = pop.getBoundingClientRect();
      const popW = Math.min(Math.max(popRect.width || 184, 176), Math.max(160, vvWidth - 16));
      const popH = popRect.height || 220;
      const left = Math.max(vvLeft + 8, Math.min(btnRect.right - popW, vvLeft + vvWidth - popW - 8));
      const spaceBelow = vvTop + vvHeight - btnRect.bottom - 12;
      const spaceAbove = btnRect.top - vvTop - 12;
      if (spaceBelow < popH && spaceAbove > spaceBelow) {
        const clampedH = Math.max(120, Math.floor(spaceAbove));
        const top = Math.max(vvTop + 8, btnRect.top - Math.min(popH, clampedH) - 4);
        setGitMenuFixedPos({ top, left, maxHeight: clampedH });
      } else {
        const clampedH = Math.max(120, Math.floor(spaceBelow));
        setGitMenuFixedPos({ top: btnRect.bottom + 4, left, maxHeight: clampedH });
      }
    };
    computePos();
    const vv = window.visualViewport;
    window.addEventListener('resize', computePos);
    window.addEventListener('scroll', computePos, true);
    vv?.addEventListener('resize', computePos);
    vv?.addEventListener('scroll', computePos);
    return () => {
      window.removeEventListener('resize', computePos);
      window.removeEventListener('scroll', computePos, true);
      vv?.removeEventListener('resize', computePos);
      vv?.removeEventListener('scroll', computePos);
    };
  }, [hidden, activeTab, gitMenuOpen]);

  useEffect(() => {
    if (!rewindOpen || !confirmRewindTarget || hidden || activeTab !== 'diff') return;
    const onFocusIn = (e: FocusEvent) => {
      const targetEl = e.target instanceof Element ? e.target : null;
      if (!targetEl) return;
      if (
        targetEl.closest(DOCK_BLOCKING_OVERLAY_SELECTOR) &&
        !diffActionBusy &&
        !diffActionBusyRef.current
      ) {
        setConfirmRewindTarget(null);
      }
    };
    const onKeyCapture = (e: KeyboardEvent) => {
      if (gitMenuOpen) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (hasActiveConfirmArm() || isDockBlockedByHigherOverlay(rewindConfirmRef.current)) return;
        e.preventDefault();
        e.stopPropagation();
        if (!diffActionBusy && !diffActionBusyRef.current) {
          setConfirmRewindTarget(null);
        }
      }
    };
    document.addEventListener('focusin', onFocusIn, true);
    window.addEventListener('keydown', onKeyCapture, true);
    return () => {
      document.removeEventListener('focusin', onFocusIn, true);
      window.removeEventListener('keydown', onKeyCapture, true);
    };
  }, [hidden, activeTab, rewindOpen, confirmRewindTarget, gitMenuOpen, diffActionBusy]);

  useBackDismiss(
    pendingDraftSwitch !== null,
    () => {
      if (diffActionBusyRef.current) return false;
      cancelPendingDraftSwitch();
      return true;
    },
    'inspector-draft-guard-modal',
  );
  useModalFocus({
    open: pendingDraftSwitch !== null,
    containerRef: draftGuardCardRef,
    canClose: !diffActionBusy,
    onClose: cancelPendingDraftSwitch,
  });

  useEffect(() => {
    if (!pendingDraftSwitch) return;
    const cleanups: Array<() => void> = [];
    if (draftGuardBackdropRef.current) {
      cleanups.push(attachBackdropTouchLock(draftGuardBackdropRef.current));
    }
    if (draftGuardCardRef.current) {
      cleanups.push(
        attachTouchScrollGuard(draftGuardCardRef.current, {
          verticalScrollSelectors: ['.v3-confirm-modal-body'],
        }),
      );
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [pendingDraftSwitch !== null]);

  const loadDirectory = useCallback(
    async (nextSubPath: string, opts?: { force?: boolean }) => {
      const scopeKey = `${targetKeyRef.current}::${nextSubPath}`;
      if (!opts?.force && inFlightDirScopeRef.current === scopeKey) {
        return;
      }
      const reqSeq = ++dirReqSeqRef.current;
      inFlightDirScopeRef.current = scopeKey;
      setFilesLoading(true);
      setFilesError(null);
      try {
        if (targetKind === 'task') {
          if (targetTaskId && targetWorktreePath) {
            const res = await tasksApi.files(targetTaskId);
            if (dirReqSeqRef.current !== reqSeq) return;
            setEntries(normalizeSubEntries(Array.isArray(res.items) ? res.items : [], ''));
            setRootPathLabel(targetWorktreePath);
            dirLoadedScopeRef.current = scopeKey;
          } else if (targetProjectId) {
            const res = await projectsApi.files(targetProjectId, nextSubPath || undefined);
            if (dirReqSeqRef.current !== reqSeq) return;
            setEntries(normalizeSubEntries(Array.isArray(res.items) ? res.items : [], nextSubPath));
            setRootPathLabel(res.repoPath || targetProjectRepoPath);
            dirLoadedScopeRef.current = scopeKey;
          } else {
            if (dirReqSeqRef.current !== reqSeq) return;
            setEntries([]);
            dirLoadedScopeRef.current = scopeKey;
          }
        } else if (targetKind === 'external' && targetExtId) {
          const res = await externalApi.files(targetExtId, nextSubPath || undefined);
          if (dirReqSeqRef.current !== reqSeq) return;
          setEntries(normalizeSubEntries(Array.isArray(res.items) ? res.items : [], nextSubPath));
          setRootPathLabel(res.rootPath || targetExtCwd || targetProjectRepoPath);
          dirLoadedScopeRef.current = scopeKey;
        } else if (targetProjectId) {
          const res = await projectsApi.files(targetProjectId, nextSubPath || undefined);
          if (dirReqSeqRef.current !== reqSeq) return;
          setEntries(normalizeSubEntries(Array.isArray(res.items) ? res.items : [], nextSubPath));
          setRootPathLabel(res.repoPath || targetProjectRepoPath);
          dirLoadedScopeRef.current = scopeKey;
        } else {
          if (dirReqSeqRef.current !== reqSeq) return;
          setEntries([]);
          setRootPathLabel('');
          dirLoadedScopeRef.current = scopeKey;
        }
      } catch (err) {
        if (dirReqSeqRef.current !== reqSeq) return;
        setEntries([]);
        setFilesError(formatUiError(err, '无法读取宿主机目录'));
      } finally {
        if (dirReqSeqRef.current === reqSeq) {
          inFlightDirScopeRef.current = null;
          setFilesLoading(false);
        }
      }
    },
    [
      targetKind,
      targetTaskId,
      targetWorktreePath,
      targetProjectId,
      targetProjectRepoPath,
      targetExtId,
      targetExtCwd,
    ],
  );

  const loadFile = useCallback(
    async (relPath: string) => {
      const reqSeq = ++fileReqSeqRef.current;
      const isCurrent = () => fileReqSeqRef.current === reqSeq && targetKeyRef.current === targetKey;
      const workspaceRoot = workspaceRootRef.current;
      const immediateLoc = resolvePreviewFileLocation(relPath, workspaceRoot);
      setSelectedFile(immediateLoc.isExternal ? immediateLoc.fullPath : relPath);
      setFileRootPathLabel(immediateLoc.isExternal ? immediateLoc.parentDir : null);
      setFileContent(null);
      setFileLoading(true);
      setFileError(null);
      fileCopy.reset();

      const applyLoadedFile = (res: {
        rootPath?: string;
        path: string;
        content: string;
        size: number;
        truncated: boolean;
        isBase64?: boolean;
        mimeType?: string;
      }) => {
        const currentWorkspaceRoot = workspaceRootRef.current;
        const returnedRoot = res.rootPath?.trim() || '';
        const returnedPath = res.path || relPath;
        const fullReturnedPath = returnedRoot
          ? joinHostFilePath(returnedRoot, returnedPath)
          : returnedPath;
        const isExternalResult = returnedRoot
          ? currentWorkspaceRoot
            ? !isHostPathWithinRoot(fullReturnedPath, currentWorkspaceRoot)
            : immediateLoc.isAbsolute
          : immediateLoc.isExternal;

        if (isExternalResult) {
          setSelectedFile(fullReturnedPath);
          setFileRootPathLabel(returnedRoot || immediateLoc.parentDir || null);
        } else {
          setSelectedFile(returnedPath);
          setFileRootPathLabel(null);
        }
        setFileContent({
          attempt: reqSeq,
          path: res.path,
          content: res.content,
          size: res.size,
          truncated: res.truncated,
          isBase64: res.isBase64,
          mimeType: res.mimeType,
        });
      };

      try {
        if (targetKind === 'task' && targetTaskId) {
          const res = await tasksApi.readFile(targetTaskId, relPath);
          if (!isCurrent()) return;
          applyLoadedFile(res);
        } else if (targetKind === 'external' && targetExtId) {
          const res = await externalApi.readFile(targetExtId, relPath);
          if (!isCurrent()) return;
          applyLoadedFile(res);
        } else if (targetProjectId) {
          const res = await projectsApi.readFile(targetProjectId, relPath);
          if (!isCurrent()) return;
          applyLoadedFile(res);
        } else {
          setFileError('当前会话未绑定可读取的宿主机或项目，无法预览文件');
        }
      } catch (err) {
        if (!isCurrent()) return;
        setFileContent(null);
        const formatted = formatUiError(err, `读取文件失败：${relPath}`);
        const rawDetail = err instanceof Error ? err.message.trim() : '';
        const displayMsg =
          rawDetail && !formatted.includes(rawDetail) && !/^HTTP \d{3}$/i.test(rawDetail)
            ? `${formatted}（${rawDetail}）`
            : formatted;
        setFileError(displayMsg);
      } finally {
        if (isCurrent()) {
          setFileLoading(false);
        }
      }
    },
    [targetKind, targetTaskId, targetProjectId, targetExtId, targetKey, fileCopy.reset],
  );

  const loadDiffNow = useCallback(
    async (options?: { force?: boolean }): Promise<boolean> => {
      if (!activeTaskId || !currentDiffScopeKey) return false;
      const force = Boolean(options?.force);
      if (!force && inFlightDiffScopeRef.current === currentDiffScopeKey) {
        return false;
      }
      const scopeKey = currentDiffScopeKey;
      const isTurnScope = effectiveTurnSeq !== null;
      const preserveExistingForScope =
        diffLoadedScopeKeyRef.current === scopeKey && diffFilesRef.current.length > 0;

      const reqSeq = ++diffReqSeqRef.current;
      inFlightDiffScopeRef.current = scopeKey;
      setDiffLoading(true);
      setDiffLoadError(null);
      if (!preserveExistingForScope) {
        diffFilesRef.current = [];
        diffLoadedScopeKeyRef.current = null;
        setDiffFiles([]);
        setDiffStats({ add: 0, del: 0 });
        setDiffLoadedScopeKey(null);
      }
      try {
        const res =
          isTurnScope && effectiveTurnSeq !== null
            ? await tasksApi.checkpointDiff(activeTaskId, effectiveTurnSeq, 'turn')
            : await tasksApi.diff(activeTaskId);
        if (diffReqSeqRef.current !== reqSeq) return false;
        const nextFiles = Array.isArray(res.files) ? res.files : [];
        const nextStats = { add: res.totalAdditions ?? 0, del: res.totalDeletions ?? 0 };
        diffFilesRef.current = nextFiles;
        diffLoadedScopeKeyRef.current = scopeKey;
        setDiffFiles(nextFiles);
        setDiffStats(nextStats);
        setDiffLoadedScopeKey(scopeKey);
        setDiffLoadError(null);
        if (!isTurnScope) {
          onDiffStatsChangeRef.current?.({
            files: nextFiles.length,
            add: nextStats.add,
            del: nextStats.del,
          });
        }
        return true;
      } catch (err) {
        if (diffReqSeqRef.current !== reqSeq) return false;
        if (!preserveExistingForScope) {
          diffFilesRef.current = [];
          diffLoadedScopeKeyRef.current = null;
          setDiffFiles([]);
          setDiffStats({ add: 0, del: 0 });
          setDiffLoadedScopeKey(null);
          if (!isTurnScope) {
            onDiffStatsChangeRef.current?.(null);
          }
        }
        setDiffLoadError({
          scopeKey,
          message: formatUiError(err, isTurnScope ? '无法加载本轮回合 Diff' : '无法加载实时 Git Diff'),
        });
        return false;
      } finally {
        if (diffReqSeqRef.current === reqSeq) {
          inFlightDiffScopeRef.current = null;
          setDiffLoading(false);
        }
      }
    },
    [activeTaskId, currentDiffScopeKey, effectiveTurnSeq],
  );

  // Reset & reload directory when target changes
  useEffect(() => {
    const targetChanged = prevTargetKeyRef.current !== targetKey;
    prevTargetKeyRef.current = targetKey;
    dirReqSeqRef.current++;
    dirLoadedScopeRef.current = null;
    inFlightDirScopeRef.current = null;
    fileReqSeqRef.current++;
    diffReqSeqRef.current++;
    diffActionSeqRef.current++;
    artActionSeqRef.current++;
    inFlightDiffScopeRef.current = null;
    diffLoadedScopeKeyRef.current = null;
    diffFilesRef.current = [];
    diffActionBusyRef.current = false;
    artBusyRef.current = false;
    pendingCommentIdsRef.current = {};
    setSubPath('');
    setEntries([]);
    setSelectedFile(null);
    setMobileFileView('list');
    setFileRootPathLabel(null);
    setFileContent(null);
    setFileLoading(false);
    setFilesLoading(false);
    setFileError(null);
    setFilesError(null);
    setFileFilter('');
    setFileFilterFocused(false);
    setRemoteSearching(false);
    setRemoteSearchEntries(null);
    setRemoteSearchError(null);
    fileCopy.reset();
    setCodeSelectRange(null);
    setDraftRange(null);
    setDraftCommentBody('');
    setPendingDraftSwitch(null);
    setDiffFileQuery('');
    setDiffFileQueryFocused(false);
    setViewedFiles({});
    setCollapsedFiles({});
    setExpandedDiffLines({});
    setDiffFiles([]);
    setDiffStats({ add: 0, del: 0 });
    setDiffLoadedScopeKey(null);
    if (targetChanged) {
      setDiffScopeState({
        targetKey,
        scope: 'working',
        turnSeq: checkpoints.length > 0 ? (checkpoints[checkpoints.length - 1]?.turnSeq ?? null) : null,
      });
    }
    setDiffLoadError(null);
    setDiffActionError(null);
    setDiffNotice(null);
    setPrCreatedInfo(null);
    setDiffLoading(false);
    setDiffActionBusy(false);
    setDraftingPr(false);
    setPendingCommentIds({});
    setGitMenuOpen(false);
    mergeConfirm.disarm();
    draftCancelConfirm.disarm();
    deleteNoteConfirm.disarm();
    retainedDraftDiscardConfirm.disarm();
    setCommitDrawerOpen(false);
    setCommitMessage('');
    setPrDrawerOpen(false);
    setPrTitle('');
    setPrBody('');
    setRewindOpen(false);
    setConfirmRewindTarget(null);
    setRulesSyncDiff(null);
    setRulesSyncExpanded(false);
    setArtBusy(false);
    setArtNotice(null);
    setArtError(null);
    setLedgerGoalOpen(false);
    setLedgerGoalDraft('');
    setLedgerNotesOpen(false);
    setLedgerNotesDraft('');
    setLedgerNotesLoadedForTask(null);
    setRootPathLabel(defaultRootLabel);
    if (!hidden && activeTab === 'files') {
      void loadDirectory('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey]);

  // Switch to specific turn checkpoint diff when requested from TurnRollupCard
  useEffect(() => {
    if (!requestedTurnSeq || requestedTurnSeq.seq <= 0) return;
    const curTargetKey = targetKeyRef.current;
    const nextTurnSeq = requestedTurnSeq.turnSeq;
    setDiffScopeState((cur) =>
      cur.targetKey === curTargetKey && cur.scope === 'turn' && cur.turnSeq === nextTurnSeq
        ? cur
        : { targetKey: curTargetKey, scope: 'turn', turnSeq: nextTurnSeq },
    );
  }, [requestedTurnSeq?.seq, requestedTurnSeq?.turnSeq]);

  // Keep selectedTurnSeq aligned to latest non-zero checkpoint
  useEffect(() => {
    setDiffScopeState((cur) => {
      const curForTarget = cur.targetKey === targetKey;
      const curScope = curForTarget ? cur.scope : 'working';
      const curTurnSeq = curForTarget ? cur.turnSeq : null;
      if (checkpoints.length === 0) {
        if (curForTarget && curScope === 'working' && curTurnSeq === null) return cur;
        return { targetKey, scope: 'working', turnSeq: null };
      }
      const nextTurnSeq =
        curTurnSeq !== null && checkpoints.some((c) => c.turnSeq === curTurnSeq)
          ? curTurnSeq
          : (checkpoints[checkpoints.length - 1]?.turnSeq ?? null);
      if (curForTarget && curScope === cur.scope && nextTurnSeq === curTurnSeq) return cur;
      return { targetKey, scope: curScope, turnSeq: nextTurnSeq };
    });
  }, [checkpoints, targetKey]);

  // Notify parent workbench of loaded file paths for `@` file mention autocomplete
  useEffect(() => {
    if (!onFilesLoaded) return;
    const paths = entries
      .filter((e) => !e.isDir && e.path !== '.git' && !e.path.startsWith('.git/'))
      .map((e) => e.path);
    onFilesLoaded(paths);
  }, [entries, onFilesLoaded]);

  // Reload directory when switching into 'files' tab (or un-hiding dock) if not yet loaded for current scope
  useEffect(() => {
    const scopeKey = `${targetKey}::${subPath}`;
    if (
      !hidden &&
      activeTab === 'files' &&
      entries.length === 0 &&
      dirLoadedScopeRef.current !== scopeKey &&
      !filesLoading &&
      !filesError
    ) {
      void loadDirectory(subPath);
    }
  }, [hidden, activeTab, entries.length, filesLoading, filesError, loadDirectory, subPath, targetKey]);

  // Open file (and optional target line) requested by clicking a file chip inside chat Markdown
  useEffect(() => {
    if (!requestedPreview?.path) return;
    onTabChange('files');
    setMobileFileView('detail');
    if (!isMobileTouch) {
      setTreeOpen(false);
    }
    if (requestedPreview.line && requestedPreview.line > 0) {
      setRenderMd(false);
      setPendingScrollLine(requestedPreview.line);
    } else {
      setPendingScrollLine(null);
    }
    void loadFile(requestedPreview.path);
    onClearRequestedPreview?.();
  }, [requestedPreview, loadFile, onTabChange, onClearRequestedPreview, isMobileTouch]);

  // Scroll & highlight target line once file content finishes loading
  useEffect(() => {
    if (!pendingScrollLine || fileLoading || !fileContent || fileContent.isBase64) return;
    const targetLn = pendingScrollLine;
    setPendingScrollLine(null);
    setHighlightedLine(targetLn);
    const frame = window.requestAnimationFrame(() => {
      const row = fileCodePreRef.current?.querySelector<HTMLElement>(`[data-line="${targetLn}"]`);
      row?.scrollIntoView({ block: 'center' });
    });
    const clearTimer = window.setTimeout(() => {
      setHighlightedLine((cur) => (cur === targetLn ? null : cur));
    }, 2500);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(clearTimer);
    };
  }, [pendingScrollLine, fileLoading, fileContent]);

  // Debounced repo-wide search via tasksApi.searchFiles / projectsApi.searchFiles when typing in file filter
  useEffect(() => {
    const q = fileFilter.trim();
    if (q.length < 2) {
      setRemoteSearchEntries(null);
      setRemoteSearching(false);
      return;
    }
    let cancelled = false;
    setRemoteSearchError(null);
    const timer = window.setTimeout(async () => {
      setRemoteSearching(true);
      try {
        let items: Array<{ path: string }> = [];
        if (targetKind === 'task' && targetTaskId) {
          const res = await tasksApi.searchFiles(targetTaskId, q, 60);
          items = res.items ?? [];
        } else if (targetProjectId) {
          const res = await projectsApi.searchFiles(targetProjectId, q, 60);
          items = res.items ?? [];
        }
        if (!cancelled && items.length > 0) {
          setRemoteSearchEntries(items.map((m) => ({ path: m.path, isDir: false, size: 0 })));
        } else if (!cancelled) {
          setRemoteSearchEntries(null);
        }
        if (!cancelled) setRemoteSearchError(null);
      } catch (err) {
        if (!cancelled) {
          setRemoteSearchEntries(null);
          setRemoteSearchError(formatUiError(err, '全仓搜索失败'));
        }
      } finally {
        if (!cancelled) setRemoteSearching(false);
      }
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [fileFilter, targetKind, targetTaskId, targetProjectId]);

  // Load inline git diff when Diff tab is visible and active on a Task
  useEffect(() => {
    if (hidden || activeTab !== 'diff' || !activeTaskId) return;
    void loadDiffNow();
  }, [hidden, activeTab, activeTaskId, loadDiffNow]);

  const visibleEntries = useMemo(() => {
    const q = fileFilter.trim().toLowerCase();
    if (q) {
      if (remoteSearchEntries && remoteSearchEntries.length > 0) {
        return remoteSearchEntries.slice(0, 200);
      }
      const cleanEntries = entries.filter(
        (f) => f.path !== '.git' && !f.path.endsWith('/.git') && !f.path.startsWith('.git/'),
      );
      return cleanEntries.filter((f) => f.path.toLowerCase().includes(q)).slice(0, 200);
    }
    const cleanEntries = entries.filter(
      (f) => f.path !== '.git' && !f.path.endsWith('/.git') && !f.path.startsWith('.git/'),
    );
    const prefix = subPath ? `${subPath.replace(/\/+$/, '')}/` : '';
    const immediate: ProjectFileEntry[] = [];
    const seen = new Set<string>();
    for (const f of cleanEntries) {
      if (prefix && !f.path.startsWith(prefix)) continue;
      const rest = prefix ? f.path.slice(prefix.length) : f.path;
      if (!rest) continue;
      const slashIdx = rest.indexOf('/');
      if (slashIdx === -1) {
        if (!seen.has(f.path)) {
          seen.add(f.path);
          immediate.push(f);
        }
      } else {
        const dirPath = prefix + rest.slice(0, slashIdx);
        if (!seen.has(dirPath)) {
          seen.add(dirPath);
          immediate.push({ path: dirPath, isDir: true, size: 0 });
        }
      }
    }
    immediate.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.path.localeCompare(b.path);
    });
    return immediate;
  }, [entries, subPath, fileFilter, remoteSearchEntries]);

  const breadcrumbs = subPath ? subPath.split('/').filter(Boolean) : [];
  const childTasks = useMemo(
    () => (activeTask ? tasks.filter((t) => t.parentTaskId === activeTask.id) : []),
    [activeTask, tasks],
  );
  const parentTask = useMemo(
    () => (activeTask?.parentTaskId ? tasks.find((t) => t.id === activeTask.parentTaskId) ?? null : null),
    [activeTask, tasks],
  );
  const unsentComments = activeDetail
    ? activeDetail.comments.filter((c) => !c.sentToAgent && !c.resolvedAt).length
    : 0;
  const artifactCount = activeDetail?.artifacts.length ?? 0;

  const targetHostId =
    target.kind === 'task'
      ? target.task.hostId
      : target.kind === 'external'
        ? target.session.hostId
        : target.project?.hostId ?? selectedHostId;
  const targetHost = hosts.find((h) => h.id === targetHostId) ?? hosts.find((h) => !h.revokedAt) ?? null;

  function navigateFolder(next: string) {
    setSubPath(next);
    setFileFilter('');
    if (targetKind !== 'task' || !targetWorktreePath) {
      void loadDirectory(next);
    }
  }

  function clearInspectorDraftState() {
    draftCancelConfirm.disarm();
    retainedDraftDiscardConfirm.disarm();
    setDraftRange(null);
    setDraftCommentBody('');
  }

  function requestDiscardDraft(afterDiscard?: () => void): boolean {
    if (diffActionBusyRef.current || diffActionBusy) return false;
    if (draftCommentBody.trim().length > 0) {
      if (!draftCancelConfirm.armed) {
        draftCancelConfirm.arm();
        return false;
      }
      clearInspectorDraftState();
      afterDiscard?.();
      return true;
    }
    clearInspectorDraftState();
    afterDiscard?.();
    return true;
  }

  function handleDiffLineClick(
    filePath: string,
    lineNum: number,
    side: 'old' | 'new',
    shiftKey: boolean,
  ) {
    if (lineNum <= 0 || diffActionBusyRef.current || pendingDraftSwitch) return;
    if (!shiftKey && typeof window !== 'undefined' && window.getSelection()?.toString().trim()) {
      return;
    }
    const touchRangeExtend =
      !isFinePointerDevice() &&
      draftRange &&
      draftRange.filePath === filePath &&
      draftRange.side === side &&
      !draftRange.endLine &&
      draftRange.startLine !== lineNum;
    if (
      (shiftKey || touchRangeExtend) &&
      draftRange &&
      draftRange.filePath === filePath &&
      draftRange.side === side
    ) {
      if (shiftKey && typeof window !== 'undefined') {
        window.getSelection()?.removeAllRanges();
      }
      const norm = normalizeLineRange(draftRange.startLine, lineNum);
      setDraftRange({ filePath, startLine: norm.startLine, endLine: norm.endLine, side });
      return;
    }
    if (
      draftRange &&
      draftRange.filePath === filePath &&
      draftRange.startLine === lineNum &&
      !draftRange.endLine &&
      draftRange.side === side
    ) {
      return;
    }
    const nextRange: DiffDraftRange = { filePath, startLine: lineNum, side };
    if (draftRange && draftCommentBody.trim()) {
      if (draftRange.filePath === filePath && !draftAnchorHidden) {
        requestDiscardDraft(() => {
          setDraftRange(nextRange);
        });
      } else {
        draftCancelConfirm.disarm();
        setPendingDraftSwitch({ nextRange });
      }
      return;
    }
    draftCancelConfirm.disarm();
    retainedDraftDiscardConfirm.disarm();
    setDraftRange(nextRange);
    setDraftCommentBody('');
  }

  function cancelPendingDraftSwitch() {
    if (diffActionBusyRef.current) return;
    setPendingDraftSwitch(null);
    window.requestAnimationFrame(() => {
      if (inlineDraftInputRef.current) {
        inlineDraftInputRef.current.focus();
      } else {
        retainedDraftTextareaRef.current?.focus();
      }
    });
  }

  function discardDraftAndSwitchPending() {
    if (!pendingDraftSwitch || diffActionBusyRef.current) return;
    const nextRange = pendingDraftSwitch.nextRange;
    setPendingDraftSwitch(null);
    setDraftCommentBody('');
    draftCancelConfirm.disarm();
    retainedDraftDiscardConfirm.disarm();
    const targetExists = diffFilesRef.current.some((f) => f.path === nextRange.filePath);
    setDraftRange(targetExists ? nextRange : null);
  }

  async function saveDraftAndSwitchPending() {
    if (!pendingDraftSwitch || diffActionBusyRef.current) return;
    const target = pendingDraftSwitch;
    const result = await saveDraftComment();
    setPendingDraftSwitch(null);
    if (!result.ok || !result.cleared) return;
    if (!diffFilesRef.current.some((f) => f.path === target.nextRange.filePath)) return;
    setDraftRange(target.nextRange);
    setDraftCommentBody('');
  }

  function jumpToDockDraftLine() {
    if (!draftRange || diffActionBusyRef.current) return;
    const targetPath = draftRange.filePath;
    const anchorLine = draftRange.endLine ?? draftRange.startLine;
    const existsInDiff = diffFilesRef.current.some((f) => f.path === targetPath);
    if (!existsInDiff) {
      window.requestAnimationFrame(() => {
        retainedDraftBarRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
        retainedDraftTextareaRef.current?.focus();
      });
      return;
    }
    const q = diffFileQuery.trim().toLowerCase();
    if (q && !targetPath.toLowerCase().includes(q)) setDiffFileQuery('');
    if (hideNoiseFiles && isNoiseDiffFile(targetPath)) setHideNoiseFiles(false);
    setCollapsedFiles((prev) => ({ ...prev, [targetPath]: false }));
    const file = diffFilesRef.current.find((f) => f.path === targetPath);
    const safeLines = Array.isArray(file?.lines) ? file!.lines : [];
    const preview = getDiffPreview(safeLines, DEFAULT_DIFF_VISIBLE_LINES);
    const anchorInFirstWindow = preview.lines.some((ln) =>
      (ln.newLine || ln.oldLine) === anchorLine && (ln.kind === 'del' ? 'old' : 'new') === draftRange.side,
    );
    if (!anchorInFirstWindow && preview.hiddenLineCount > 0) {
      setExpandedDiffLines((prev) => ({ ...prev, [targetPath]: true }));
    }
    window.requestAnimationFrame(() => {
      const card = diffCardRefs.current[targetPath];
      card?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      if (inlineDraftInputRef.current) {
        inlineDraftInputRef.current.focus();
      } else {
        retainedDraftTextareaRef.current?.focus();
      }
    });
  }

  async function refreshAfterDiffWrite(
    successMsg: string,
    partialRefreshMsg: string,
    reqTaskId: string,
  ) {
    let detailOk = true;
    try {
      await onRefreshDetail();
    } catch {
      detailOk = false;
    }
    if (activeTaskIdRef.current !== reqTaskId) return;
    const diffOk = await loadDiffNow({ force: true });
    if (activeTaskIdRef.current !== reqTaskId) return;
    setDiffNotice(!detailOk || !diffOk ? partialRefreshMsg : successMsg);
  }

  async function saveDraftComment(): Promise<{ ok: boolean; cleared: boolean }> {
    if (!activeTask || !draftRange || !draftCommentBody.trim() || diffActionBusyRef.current) {
      return { ok: false, cleared: false };
    }
    const submittedRange: DiffDraftRange = { ...draftRange };
    const submittedRaw = draftCommentBody;
    const submittedBody = submittedRaw.trim();
    const reqTaskId = activeTask.id;
    const actionSeq = ++diffActionSeqRef.current;
    diffActionBusyRef.current = true;
    setDiffActionBusy(true);
    setDiffActionError(null);
    setDiffNotice(null);
    try {
      await tasksApi.addComment(reqTaskId, {
        filePath: submittedRange.filePath,
        lineNumber: submittedRange.startLine,
        ...(submittedRange.endLine ? { endLine: submittedRange.endLine } : {}),
        side: submittedRange.side,
        body: submittedBody,
      });
      if (activeTaskIdRef.current !== reqTaskId) return { ok: false, cleared: false };
      draftCancelConfirm.disarm();
      let cleared = false;
      let keptNewerDraft = false;
      const currentRange = draftRangeRef.current;
      const currentRaw = draftCommentBodyRef.current;
      if (currentRange && isSameDiffDraftRange(currentRange, submittedRange)) {
        if (currentRaw.trim() === submittedBody) {
          clearInspectorDraftState();
          cleared = true;
        } else if (submittedRaw && currentRaw.startsWith(submittedRaw)) {
          const remainder = currentRaw.slice(submittedRaw.length);
          if (remainder.trim()) {
            setDraftCommentBody(remainder);
            keptNewerDraft = true;
          } else {
            clearInspectorDraftState();
            cleared = true;
          }
        } else {
          keptNewerDraft = true;
        }
      } else if (!currentRange) {
        cleared = true;
      } else {
        keptNewerDraft = true;
      }
      if (keptNewerDraft) {
        setDiffNotice('已保存提交时的批注内容，保存期间补写的文本已保留在草稿中');
      }
      try {
        await onRefreshDetail();
      } catch {
        if (activeTaskIdRef.current === reqTaskId) {
          setDiffNotice(
            keptNewerDraft
              ? '已保存提交时的批注内容，但刷新详情失败，请稍后手动刷新'
              : '批注已保存，但刷新详情失败，请稍后手动刷新',
          );
        }
      }
      return { ok: true, cleared };
    } catch (err) {
      if (activeTaskIdRef.current === reqTaskId) {
        setDiffActionError(formatUiError(err, '保存批注失败'));
      }
      return { ok: false, cleared: false };
    } finally {
      if (diffActionSeqRef.current === actionSeq) {
        diffActionBusyRef.current = false;
        setDiffActionBusy(false);
      }
    }
  }

  async function handleSendCommentsInline() {
    if (!activeTask || diffActionBusyRef.current) return;
    const reqTaskId = activeTask.id;
    const harness = activeTask.harness;
    const actionSeq = ++diffActionSeqRef.current;
    diffActionBusyRef.current = true;
    setDiffActionBusy(true);
    setDiffActionError(null);
    setDiffNotice(null);
    try {
      const res = await tasksApi.sendComments(reqTaskId);
      if (activeTaskIdRef.current !== reqTaskId) return;
      setDiffNotice(`已打包 ${res.sentCount} 条行级/多行批注发回 ${harness} 修订`);
      try {
        await onRefreshDetail();
      } catch {
        if (activeTaskIdRef.current === reqTaskId) {
          setDiffNotice(`已发送 ${res.sentCount} 条批注，但刷新详情失败，请稍后刷新`);
        }
      }
    } catch (err) {
      if (activeTaskIdRef.current === reqTaskId) {
        setDiffActionError(formatUiError(err, '发送批注失败'));
      }
    } finally {
      if (diffActionSeqRef.current === actionSeq) {
        diffActionBusyRef.current = false;
        setDiffActionBusy(false);
      }
    }
  }

  async function handleCommitInline() {
    if (!activeTask || diffActionBusyRef.current) return;
    const reqTaskId = activeTask.id;
    const actionSeq = ++diffActionSeqRef.current;
    diffActionBusyRef.current = true;
    setDiffActionBusy(true);
    setDiffActionError(null);
    setDiffNotice(null);
    setPrCreatedInfo(null);
    try {
      await tasksApi.finish(reqTaskId, 'commit', commitMessage.trim() || undefined);
      if (activeTaskIdRef.current !== reqTaskId) return;
      setCommitDrawerOpen(false);
      setCommitMessage('');
      setDiffNotice('已提交当前工作区变更');
      await refreshAfterDiffWrite(
        '已提交当前工作区变更',
        '已提交当前工作区变更，但刷新最新 Diff 失败，请稍后手动刷新',
        reqTaskId,
      );
    } catch (err) {
      if (activeTaskIdRef.current === reqTaskId) {
        setDiffActionError(formatUiError(err, '提交失败'));
      }
    } finally {
      if (diffActionSeqRef.current === actionSeq) {
        diffActionBusyRef.current = false;
        setDiffActionBusy(false);
      }
    }
  }

  async function handleMergeInline() {
    if (!activeTask || diffActionBusyRef.current) return;
    const reqTaskId = activeTask.id;
    const branchName = activeTask.branchName || '分支';
    const baseBranch = activeTask.baseBranch;
    const actionSeq = ++diffActionSeqRef.current;
    diffActionBusyRef.current = true;
    setDiffActionBusy(true);
    setDiffActionError(null);
    setDiffNotice(null);
    setPrCreatedInfo(null);
    try {
      await tasksApi.finish(reqTaskId, 'merge');
      if (activeTaskIdRef.current !== reqTaskId) return;
      const successMsg = `已将 ${branchName} 合并回 ${baseBranch}`;
      setDiffNotice(successMsg);
      await refreshAfterDiffWrite(
        successMsg,
        `已合并回 ${baseBranch}，但刷新最新状态失败，请稍后手动刷新`,
        reqTaskId,
      );
    } catch (err) {
      if (activeTaskIdRef.current === reqTaskId) {
        setDiffActionError(formatUiError(err, '合并收尾失败'));
      }
    } finally {
      if (diffActionSeqRef.current === actionSeq) {
        diffActionBusyRef.current = false;
        setDiffActionBusy(false);
      }
    }
  }

  async function handleOpenPrInline() {
    if (!activeTask || diffActionBusyRef.current) return;
    const reqTaskId = activeTask.id;
    const actionSeq = ++diffActionSeqRef.current;
    diffActionBusyRef.current = true;
    setDiffActionBusy(true);
    setDraftingPr(true);
    setDiffActionError(null);
    try {
      const draft = await tasksApi.draftPr(reqTaskId);
      if (activeTaskIdRef.current !== reqTaskId) return;
      setPrTitle(draft.title);
      setPrBody(draft.body);
      setPrDrawerOpen(true);
    } catch (err) {
      if (activeTaskIdRef.current === reqTaskId) {
        setDiffActionError(formatUiError(err, '自动草拟 PR 失败'));
      }
    } finally {
      if (diffActionSeqRef.current === actionSeq) {
        setDraftingPr(false);
        diffActionBusyRef.current = false;
        setDiffActionBusy(false);
      }
    }
  }

  async function handleCreatePrInline() {
    if (!activeTask || !prTitle.trim() || diffActionBusyRef.current) return;
    const reqTaskId = activeTask.id;
    const actionSeq = ++diffActionSeqRef.current;
    diffActionBusyRef.current = true;
    setDiffActionBusy(true);
    setDiffActionError(null);
    setDiffNotice(null);
    setPrCreatedInfo(null);
    try {
      const res = await tasksApi.createPr(reqTaskId, {
        title: prTitle.trim(),
        body: prBody,
      });
      if (activeTaskIdRef.current !== reqTaskId) return;
      setPrDrawerOpen(false);
      setPrCreatedInfo({ number: res.number, url: res.url });
      setDiffNotice(`已推送分支并创建 PR #${res.number}`);
      try {
        await onRefreshDetail();
      } catch {
        if (activeTaskIdRef.current === reqTaskId) {
          setDiffNotice(`已创建 PR #${res.number}，但刷新详情失败，请稍后手动刷新`);
        }
      }
    } catch (err) {
      if (activeTaskIdRef.current === reqTaskId) {
        setDiffActionError(formatUiError(err, '创建 PR 失败'));
      }
    } finally {
      if (diffActionSeqRef.current === actionSeq) {
        diffActionBusyRef.current = false;
        setDiffActionBusy(false);
      }
    }
  }

  async function handleCaptureManualCheckpoint() {
    if (!activeTask || diffActionBusyRef.current) return;
    const reqTaskId = activeTask.id;
    const actionSeq = ++diffActionSeqRef.current;
    diffActionBusyRef.current = true;
    setDiffActionBusy(true);
    setDiffActionError(null);
    setDiffNotice(null);
    try {
      const ck = await tasksApi.captureCheckpoint(reqTaskId, '手动快照');
      if (activeTaskIdRef.current !== reqTaskId) return;
      setDiffNotice(`已写入隐藏 Ref 检查点 #${ck.turnSeq}（${ck.refName}）`);
      try {
        await onRefreshDetail();
      } catch {
        if (activeTaskIdRef.current === reqTaskId) {
          setDiffNotice(`已写入检查点 #${ck.turnSeq}，但刷新列表失败，请稍后重试`);
        }
      }
    } catch (err) {
      if (activeTaskIdRef.current === reqTaskId) {
        setDiffActionError(formatUiError(err, '捕获检查点失败'));
      }
    } finally {
      if (diffActionSeqRef.current === actionSeq) {
        diffActionBusyRef.current = false;
        setDiffActionBusy(false);
      }
    }
  }

  async function handleExecuteRewind() {
    if (!activeTask || !confirmRewindTarget || diffActionBusyRef.current) return;
    const reqTaskId = activeTask.id;
    const targetTurnSeq = confirmRewindTarget.turnSeq;
    const restoreFiles = rewindRestoreFiles;
    const actionSeq = ++diffActionSeqRef.current;
    diffActionBusyRef.current = true;
    setDiffActionBusy(true);
    setDiffActionError(null);
    setDiffNotice(null);
    try {
      const res = await tasksApi.rewind(reqTaskId, {
        turnSeq: targetTurnSeq,
        restoreFiles,
      });
      if (activeTaskIdRef.current !== reqTaskId) return;
      setConfirmRewindTarget(null);
      const successMsg = res.restoreFiles
        ? `已原子回退至检查点 #${res.turnSeq}（已恢复 ${res.restoredFiles} 个工作区文件）`
        : `已回退对话上下文至检查点 #${res.turnSeq}（工作区文件保持不变）`;
      setDiffNotice(successMsg);
      await refreshAfterDiffWrite(
        successMsg,
        `已回退至检查点 #${res.turnSeq}，但刷新状态失败，请稍后手动刷新`,
        reqTaskId,
      );
    } catch (err) {
      if (activeTaskIdRef.current === reqTaskId) {
        setDiffActionError(formatUiError(err, '回退检查点失败'));
      }
    } finally {
      if (diffActionSeqRef.current === actionSeq) {
        diffActionBusyRef.current = false;
        setDiffActionBusy(false);
      }
    }
  }

  const isMarkdownFile = Boolean(selectedFile && /\.md$/i.test(selectedFile));
  const isSvgFile = Boolean(selectedFile && /\.svg$/i.test(selectedFile));
  const isHtmlFile = Boolean(selectedFile && /\.html?$/i.test(selectedFile));
  const isBinaryImageFile = Boolean(
    fileContent?.isBase64 &&
      (fileContent.mimeType?.startsWith('image/') ||
        /\.(?:png|jpg|jpeg|gif|webp|bmp|ico)$/i.test(selectedFile ?? '')),
  );
  const previewImageDataUrl = isBinaryImageFile && fileContent
    ? `data:${fileContent.mimeType || 'image/png'};base64,${fileContent.content}`
    : isSvgFile && fileContent && !fileContent.isBase64
      ? `data:image/svg+xml;utf8,${encodeURIComponent(fileContent.content)}`
      : null;

  const [htmlInlineImgMap, setHtmlInlineImgMap] = useState<Record<string, string>>({});

  const selectedHtmlBaseDir = useMemo(() => {
    const curSlash = (selectedFile ?? '').replace(/\\/g, '/');
    const lastSlash = curSlash.lastIndexOf('/');
    return lastSlash >= 0 ? curSlash.slice(0, lastSlash) : '';
  }, [selectedFile]);

  // Preload relative `<img src="...">` assets via authenticated parent `readFile` into inline `data:` URLs
  // so `<iframe sandbox="allow-scripts">` keeps a strict opaque origin without hitting SameSite=Lax 401s.
  useEffect(() => {
    if (!isHtmlFile || !renderMd || !fileContent || fileContent.isBase64) {
      setHtmlInlineImgMap({});
      return;
    }
    const relPaths = extractRelativeHtmlImagePaths(fileContent.content, selectedHtmlBaseDir);
    if (relPaths.length === 0) {
      setHtmlInlineImgMap({});
      return;
    }
    let cancelled = false;
    void Promise.all(
      relPaths.map(async (relPath) => {
        try {
          const fileRes =
            target.kind === 'task'
              ? await tasksApi.readFile(target.task.id, relPath)
              : target.kind === 'external'
                ? await externalApi.readFile(target.session.id, relPath)
                : target.project
                  ? await projectsApi.readFile(target.project.id, relPath)
                  : null;
          if (!fileRes) return null;
          if (fileRes.isBase64) {
            return [relPath, `data:${fileRes.mimeType || 'image/png'};base64,${fileRes.content}`] as const;
          }
          if (/\.svg$/i.test(relPath)) {
            return [relPath, `data:image/svg+xml;utf8,${encodeURIComponent(fileRes.content)}`] as const;
          }
          return null;
        } catch {
          return null;
        }
      }),
    ).then((pairs) => {
      if (cancelled) return;
      const next: Record<string, string> = {};
      for (const p of pairs) {
        if (p) next[p[0]] = p[1];
      }
      setHtmlInlineImgMap(next);
    });
    return () => {
      cancelled = true;
    };
  }, [isHtmlFile, renderMd, fileContent, selectedHtmlBaseDir, target]);

  const htmlPreviewSrcDoc = useMemo(() => {
    if (!isHtmlFile || !renderMd || !fileContent || fileContent.isBase64) return '';
    return buildSandboxedHtmlPreviewDoc(fileContent.content, (relImg) => {
      const normalized = normalizeRelativeAssetPath(selectedHtmlBaseDir, relImg);
      return (normalized && htmlInlineImgMap[normalized]) || null;
    });
  }, [isHtmlFile, renderMd, fileContent, selectedHtmlBaseDir, htmlInlineImgMap]);

  const highlightedFileLines = useMemo<string[] | null>(() => {
    if (!fileContent || fileContent.isBase64 || isBinaryImageFile) return null;
    if ((isMarkdownFile || isSvgFile || isHtmlFile) && renderMd) return null;
    const lang = inferHighlightLang(fileContent.path);
    if (!lang) return null;
    const html = highlightCodeHtml(fileContent.content, lang);
    return html ? splitHighlightedHtmlLines(html) : null;
  }, [fileContent, isBinaryImageFile, isMarkdownFile, isSvgFile, isHtmlFile, renderMd]);

  const rawFileLines = useMemo(
    () => (fileContent && !fileContent.isBase64 ? (fileContent.content || '（空文件）').split('\n') : []),
    [fileContent],
  );

  const terminalCwd =
    target.kind === 'task'
      ? target.task.worktreePath || target.project?.repoPath || null
      : target.kind === 'external'
        ? target.session.cwd || target.project?.repoPath || null
        : target.project?.repoPath || null;

  const terminalCwdLabel =
    target.kind === 'task'
      ? target.project?.name || (target.task.branchName ? `branch:${target.task.branchName}` : null)
      : target.kind === 'external'
        ? target.project?.name || null
        : target.project?.name || null;

  const noiseDiffCount = useMemo(
    () => diffFiles.filter((f) => isNoiseDiffFile(f.path)).length,
    [diffFiles],
  );

  const visibleDiffFiles = useMemo(() => {
    const q = diffFileQuery.trim().toLowerCase();
    return diffFiles.filter((f) => {
      if (hideNoiseFiles && isNoiseDiffFile(f.path)) return false;
      if (q && !f.path.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [diffFiles, hideNoiseFiles, diffFileQuery]);

  const isDraftFileMounted = Boolean(
    draftRange &&
      !collapsedFiles[draftRange.filePath] &&
      visibleDiffFiles.some((f) => f.path === draftRange.filePath),
  );

  useEffect(() => {
    if (
      hidden ||
      activeTab !== 'diff' ||
      !draftRange ||
      !isDraftFileMounted ||
      pendingDraftSwitch !== null ||
      gitMenuOpen ||
      (rewindOpen && confirmRewindTarget) ||
      deleteNoteConfirm.armedKey !== null
    ) {
      return;
    }
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (
          hasActiveConfirmArm() ||
          isDockBlockedByHigherOverlay(draftBoxRef.current) ||
          document.querySelector(CHILD_DISMISSIBLE_POPOVER_SELECTOR)
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (!diffActionBusy && !diffActionBusyRef.current) {
          clearInspectorDraftState();
        }
      }
    };
    window.addEventListener('keydown', onKeyCapture, true);
    return () => window.removeEventListener('keydown', onKeyCapture, true);
  }, [
    hidden,
    activeTab,
    draftRange,
    isDraftFileMounted,
    pendingDraftSwitch,
    gitMenuOpen,
    rewindOpen,
    confirmRewindTarget,
    deleteNoteConfirm.armedKey,
    diffActionBusy,
    draftCancelConfirm.disarm,
    retainedDraftDiscardConfirm.disarm,
  ]);

  // Busy-aware, IME-safe capture Escape dismissal for Diff inline drawers (lower priority than ConfirmArm, gitMenu, confirmRewindTarget, draftRange)
  useEffect(() => {
    if (
      hidden ||
      activeTab !== 'diff' ||
      !(commitDrawerOpen || prDrawerOpen || (rewindOpen && !confirmRewindTarget)) ||
      pendingDraftSwitch !== null ||
      gitMenuOpen ||
      (draftRange && isDraftFileMounted) ||
      deleteNoteConfirm.armedKey !== null
    ) {
      return;
    }
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (e.key !== 'Escape') return;
      if (
        hasActiveConfirmArm() ||
        isDockBlockedByHigherOverlay(null) ||
        document.querySelector(CHILD_DISMISSIBLE_POPOVER_SELECTOR)
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (diffActionBusy || diffActionBusyRef.current) return;
      if (commitDrawerOpen) {
        setCommitDrawerOpen(false);
      } else if (prDrawerOpen) {
        setPrDrawerOpen(false);
      } else if (rewindOpen) {
        setRewindOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyCapture, true);
    return () => window.removeEventListener('keydown', onKeyCapture, true);
  }, [
    hidden,
    activeTab,
    commitDrawerOpen,
    prDrawerOpen,
    rewindOpen,
    confirmRewindTarget,
    gitMenuOpen,
    draftRange,
    isDraftFileMounted,
    deleteNoteConfirm.armedKey,
    diffActionBusy,
  ]);

  // Busy-aware, IME-safe capture Escape dismissal for Artifacts inline drawers (ledger notes -> goal objective)
  useEffect(() => {
    if (hidden || activeTab !== 'artifacts' || !(ledgerGoalOpen || ledgerNotesOpen)) {
      return;
    }
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (e.key !== 'Escape') return;
      if (
        hasActiveConfirmArm() ||
        isDockBlockedByHigherOverlay(null) ||
        document.querySelector(CHILD_DISMISSIBLE_POPOVER_SELECTOR)
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (artBusy || artBusyRef.current) return;
      if (ledgerNotesOpen) {
        setLedgerNotesOpen(false);
      } else if (ledgerGoalOpen) {
        setLedgerGoalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyCapture, true);
    return () => window.removeEventListener('keydown', onKeyCapture, true);
  }, [hidden, activeTab, ledgerGoalOpen, ledgerNotesOpen, artBusy]);

  const viewedDiffCount = useMemo(
    () => diffFiles.filter((f) => Boolean(viewedFiles[f.path])).length,
    [diffFiles, viewedFiles],
  );

  const draftAnchorHidden = Boolean(
    draftRange &&
      draftCommentBody.trim() &&
      (() => {
        const visibleFile = visibleDiffFiles.find((f) => f.path === draftRange.filePath);
        if (!visibleFile) return true;
        if (collapsedFiles[visibleFile.path]) return true;
        const anchorLine = draftRange.endLine ?? draftRange.startLine;
        const safeLines = Array.isArray(visibleFile.lines) ? visibleFile.lines : [];
        const shown = getDiffPreview(safeLines, DEFAULT_DIFF_VISIBLE_LINES, {
          expanded: expandedDiffLines[visibleFile.path],
        }).lines;
        return !shown.some((ln) =>
          (ln.newLine || ln.oldLine) === anchorLine && (ln.kind === 'del' ? 'old' : 'new') === draftRange.side,
        );
      })(),
  );
  const draftFileStillInDiff = Boolean(
    draftRange && diffFiles.some((f) => f.path === draftRange.filePath),
  );

  const handleCodeLineClick = (lineNum: number, shiftKey: boolean) => {
    if (!onCiteFileRange || !selectedFile || lineNum <= 0) return;
    if (!shiftKey && typeof window !== 'undefined' && window.getSelection()?.toString().trim()) {
      return;
    }
    const touchRangeExtend =
      !isFinePointerDevice() &&
      codeSelectRange &&
      codeSelectRange.filePath === selectedFile &&
      !codeSelectRange.endLine &&
      codeSelectRange.startLine !== lineNum;
    if ((shiftKey || touchRangeExtend) && codeSelectRange && codeSelectRange.filePath === selectedFile) {
      if (shiftKey && typeof window !== 'undefined') {
        window.getSelection()?.removeAllRanges();
      }
      const norm = normalizeLineRange(codeSelectRange.startLine, lineNum);
      setCodeSelectRange({
        filePath: selectedFile,
        startLine: norm.startLine,
        endLine: norm.endLine,
      });
    } else {
      setCodeSelectRange({ filePath: selectedFile, startLine: lineNum });
    }
  };

  const handleCiteSelectedCode = () => {
    if (!codeSelectRange || !fileContent || !onCiteFileRange) return;
    const lines = fileContent.content.split('\n');
    const startIdx = Math.max(0, codeSelectRange.startLine - 1);
    const endIdx = Math.min(lines.length, codeSelectRange.endLine ?? codeSelectRange.startLine);
    const snippet = lines.slice(startIdx, endIdx).join('\n').slice(0, 3500);
    onCiteFileRange({
      filePath: codeSelectRange.filePath,
      startLine: codeSelectRange.startLine,
      endLine: codeSelectRange.endLine,
      snippet,
    });
    setCodeSelectRange(null);
  };

  const dockResizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      dockResizeCleanupRef.current?.();
      dockResizeCleanupRef.current = null;
    };
  }, []);

  const startResizeDock = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!onChangeDockWidth) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    dockResizeCleanupRef.current?.();
    const handleEl = e.currentTarget;
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startW = dockWidth;
    const workspaceEl = handleEl.closest('.cc-ide-workspace');
    const maxAllowed = workspaceEl
      ? Math.max(300, Math.min(780, workspaceEl.clientWidth - 420))
      : 780;
    try {
      handleEl.setPointerCapture(pointerId);
    } catch {
      // ignore
    }
    const onMove = (mv: PointerEvent) => {
      if (mv.pointerId !== pointerId) return;
      const delta = startX - mv.clientX;
      const next = Math.max(300, Math.min(maxAllowed, Math.round(startW + delta)));
      onChangeDockWidth(next);
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      try {
        if (handleEl.hasPointerCapture(pointerId)) handleEl.releasePointerCapture(pointerId);
      } catch {
        // ignore
      }
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      dockResizeCleanupRef.current = null;
    };
    const onUp = (up: PointerEvent) => {
      if (up.pointerId !== pointerId) return;
      cleanup();
    };
    dockResizeCleanupRef.current = cleanup;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const workspaceRootDisplay = rootPathLabel || defaultRootLabel;
  const selectedFileLoc = useMemo(
    () => (selectedFile ? resolvePreviewFileLocation(selectedFile, workspaceRootDisplay) : null),
    [selectedFile, workspaceRootDisplay],
  );
  const isExternalPreviewFile = Boolean(
    selectedFile &&
      (Boolean(fileRootPathLabel) || Boolean(selectedFileLoc?.isExternal)),
  );
  const showingFocusedFilePath = !treeOpen && Boolean(selectedFile) && Boolean(fileRootPathLabel || selectedFileLoc?.isExternal);
  const topFilesBarPath = showingFocusedFilePath
    ? fileRootPathLabel || selectedFileLoc?.parentDir || workspaceRootDisplay || '未绑定项目目录'
    : workspaceRootDisplay || '未绑定项目目录';
  const selectedFileBaseName = selectedFile
    ? selectedFileLoc?.baseName || selectedFile.replace(/\\/g, '/').split('/').pop() || selectedFile
    : '';

  const isMobileDrillDetail = isMobileTouch && activeTab === 'files' && mobileFileView === 'detail' && Boolean(selectedFile);
  useBackDismiss(
    !hidden && isMobileDrillDetail,
    () => setMobileFileView('list'),
    'mobile-inspector-file-detail',
  );

  useEffect(() => {
    if (selectedFile && requestedPreview?.path) {
      setMobileFileView('detail');
    }
  }, [selectedFile, requestedPreview]);

  const siblingFiles = useMemo(
    () => visibleEntries.filter((e) => !e.isDir),
    [visibleEntries],
  );
  const currentSiblingIdx = useMemo(
    () => (selectedFile ? siblingFiles.findIndex((f) => f.path === selectedFile) : -1),
    [siblingFiles, selectedFile],
  );

  const isNarrowTreeOnly = !isMobileTouch && !dockWide && treeOpen && Boolean(selectedFile);
  const dockTabOrder: InspectorTab[] = [
    'diff',
    'files',
    'terminal',
    'artifacts',
    ...(childTasks.length > 0 ? (['subtasks'] as const) : []),
    'details',
  ];

  const handleDockTabListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') {
      return;
    }
    const idx = dockTabOrder.indexOf(activeTab);
    if (idx < 0) return;
    e.preventDefault();
    const nextIdx =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? dockTabOrder.length - 1
          : e.key === 'ArrowRight'
            ? (idx + 1) % dockTabOrder.length
            : (idx - 1 + dockTabOrder.length) % dockTabOrder.length;
    const nextTab = dockTabOrder[nextIdx]!;
    onTabChange(nextTab);
    const tabs = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabs[nextIdx]?.focus();
  };

  const handleGitMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') {
      return;
    }
    const items = Array.from(
      e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
    );
    if (items.length === 0) return;
    e.preventDefault();
    const currentIdx = items.findIndex((el) => el === document.activeElement);
    const nextIdx =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? items.length - 1
          : e.key === 'ArrowDown'
            ? (currentIdx + 1) % items.length
            : currentIdx <= 0
              ? items.length - 1
              : currentIdx - 1;
    items[nextIdx]?.focus();
  };

  return (
    <aside
      className={`cc-dock v5-icon-dock ${hidden ? 'is-hidden' : ''} ${isMobileDrillDetail ? 'is-mobile-detail' : ''}`}
      data-workspace-area="inspector"
      aria-label="右侧详情、Diff 审查与检查点面板"
      aria-hidden={hidden || undefined}
    >
      {onChangeDockWidth && !dockWide && (
        <div
          className="v3-dock-resizer"
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="拖拽或使用方向键调整右侧检查器宽度"
          aria-valuenow={dockWidth}
          aria-valuemin={300}
          aria-valuemax={780}
          data-tip="拖拽或方向键调整宽度"
          onPointerDown={startResizeDock}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'ArrowLeft') {
              e.preventDefault();
              onChangeDockWidth(Math.min(780, dockWidth + 24));
            } else if (e.key === 'ArrowRight') {
              e.preventDefault();
              onChangeDockWidth(Math.max(300, dockWidth - 24));
            } else if (e.key === 'Home') {
              e.preventDefault();
              onChangeDockWidth(300);
            } else if (e.key === 'End') {
              e.preventDefault();
              onChangeDockWidth(780);
            }
          }}
        />
      )}
      <div className="cc-dock-header v5-dock-header">
        {isMobileTouch && (
          <button
            type="button"
            className="cc-dock-close v5-dock-back-btn"
            onClick={() => {
              if (isMobileDrillDetail) {
                setMobileFileView('list');
              } else {
                onCollapse();
              }
            }}
            aria-label={isMobileDrillDetail ? '返回文件列表' : '返回对话'}
          >
            <ArrowLeftIcon size={17} />
          </button>
        )}
        <div
          className="cc-dock-tabs v5-dock-icon-tabs"
          role="tablist"
          aria-label="检视面板视图"
          onKeyDown={handleDockTabListKeyDown}
        >
          <button
            type="button"
            role="tab"
            tabIndex={activeTab === 'diff' ? 0 : -1}
            aria-selected={activeTab === 'diff'}
            aria-label={`代码 Diff${diffFiles.length > 0 ? ` (${diffFiles.length})` : ''}`}
            data-tip={`代码 Diff${unsentComments > 0 ? ` · ${unsentComments} 条批注` : ''}`}
            className={`cc-dock-tab v5-dock-icon-tab ${activeTab === 'diff' ? 'active' : ''}`}
            onClick={() => onTabChange('diff')}
          >
            <DiffIcon size={14} />
            {(isMobileTouch || activeTab === 'diff') && <span className="v5-dock-tab-micro">Diff</span>}
            {(diffFiles.length > 0 || unsentComments > 0) && (
              <span className="v5-dock-tab-badge mono">{unsentComments > 0 ? unsentComments : diffFiles.length}</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            tabIndex={activeTab === 'files' ? 0 : -1}
            aria-selected={activeTab === 'files'}
            aria-label="文件目录"
            data-tip="文件目录"
            className={`cc-dock-tab v5-dock-icon-tab ${activeTab === 'files' ? 'active' : ''}`}
            onClick={() => onTabChange('files')}
          >
            <FolderIcon size={14} />
            {(isMobileTouch || activeTab === 'files') && <span className="v5-dock-tab-micro">文件</span>}
          </button>
          <button
            type="button"
            role="tab"
            tabIndex={activeTab === 'terminal' ? 0 : -1}
            aria-selected={activeTab === 'terminal'}
            aria-label="宿主机终端"
            data-tip="宿主机终端"
            className={`cc-dock-tab v5-dock-icon-tab ${activeTab === 'terminal' ? 'active' : ''}`}
            onClick={() => onTabChange('terminal')}
          >
            <TerminalIcon size={14} />
            {(isMobileTouch || activeTab === 'terminal') && <span className="v5-dock-tab-micro">终端</span>}
          </button>
          <button
            type="button"
            role="tab"
            tabIndex={activeTab === 'artifacts' ? 0 : -1}
            aria-selected={activeTab === 'artifacts'}
            aria-label={`产物画廊${artifactCount > 0 ? ` (${artifactCount})` : ''}`}
            data-tip="产物与工具"
            className={`cc-dock-tab v5-dock-icon-tab ${activeTab === 'artifacts' ? 'active' : ''}`}
            onClick={() => onTabChange('artifacts')}
          >
            <ImageIcon size={14} />
            {(isMobileTouch || activeTab === 'artifacts') && <span className="v5-dock-tab-micro">产物</span>}
            {artifactCount > 0 && <span className="v5-dock-tab-badge mono">{artifactCount}</span>}
          </button>
          {childTasks.length > 0 && (
            <button
              type="button"
              role="tab"
              tabIndex={activeTab === 'subtasks' ? 0 : -1}
              aria-selected={activeTab === 'subtasks'}
              aria-label={`协同子任务 (${childTasks.length})`}
              data-tip={`协同子任务 (${childTasks.length})`}
              className={`cc-dock-tab v5-dock-icon-tab ${activeTab === 'subtasks' ? 'active' : ''}`}
              onClick={() => onTabChange('subtasks')}
            >
              <LayersIcon size={14} />
              {(isMobileTouch || activeTab === 'subtasks') && <span className="v5-dock-tab-micro">子任务</span>}
              <span className="v5-dock-tab-badge mono">{childTasks.length}</span>
            </button>
          )}
          <button
            type="button"
            role="tab"
            tabIndex={activeTab === 'details' ? 0 : -1}
            aria-selected={activeTab === 'details'}
            aria-label="会话详情"
            data-tip="会话详情"
            className={`cc-dock-tab v5-dock-icon-tab ${activeTab === 'details' ? 'active' : ''}`}
            onClick={() => onTabChange('details')}
          >
            <InfoIcon size={14} />
            {(isMobileTouch || activeTab === 'details') && <span className="v5-dock-tab-micro">详情</span>}
          </button>
        </div>
        <div className="cc-dock-header-actions">
          {isMobileTouch ? (
            <button
              type="button"
              className="cc-dock-close"
              disabled={
                activeTab === 'diff'
                  ? diffLoading
                  : activeTab === 'files'
                    ? isMobileDrillDetail
                      ? fileLoading
                      : filesLoading
                    : false
              }
              onClick={() => {
                if (activeTab === 'diff') {
                  void loadDiffNow();
                } else if (activeTab === 'files' && isMobileDrillDetail && selectedFile) {
                  void loadFile(selectedFile);
                } else if (activeTab === 'files') {
                  void loadDirectory(subPath, { force: true });
                } else {
                  onRefreshDetail?.();
                }
              }}
              aria-label="刷新"
            >
              <RefreshIcon size={15} className={filesLoading || diffLoading || fileLoading ? 'v5-spin' : undefined} />
            </button>
          ) : (
            <>
              {onToggleDockWide && (
                <button
                  type="button"
                  className={`cc-dock-close cc-dock-wide-btn ${dockWide ? 'active' : ''}`}
                  onClick={onToggleDockWide}
                  data-tip={dockWide ? '退出宽屏审查' : '宽屏审查 (50%)'}
                  aria-label={dockWide ? '退出宽屏审查模式' : '切换宽屏审查模式'}
                >
                  <ColumnsIcon size={13} />
                </button>
              )}
              <button
                type="button"
                className="cc-dock-close"
                onClick={onCollapse}
                data-tip="收起右侧面板"
                data-kbd={formatShortcutForOs('⌘\\')}
                aria-label="收起右侧面板"
              >
                <CloseIcon size={14} />
              </button>
            </>
          )}
        </div>
      </div>

      {activeTab === 'files' ? (
        <div className="cc-dock-files-wrap">
          {!isMobileDrillDetail && (
            <div className="cc-dock-files-bar">
              {!isMobileTouch && (
                <button
                  type="button"
                  className="cc-mini-btn v5-icon-pill-btn"
                  aria-label={treeOpen ? '收起目录树' : '展开目录树'}
                  data-tip={treeOpen ? '收起目录树' : '展开目录树'}
                  onClick={() => setTreeOpen((v) => !v)}
                >
                  <ChevronRightIcon size={12} className={`v3-chev-svg ${treeOpen ? 'open' : ''}`} />
                </button>
              )}
              <span className="mono cc-dock-path" data-tip={topFilesBarPath}>
                {(() => {
                  const full = topFilesBarPath;
                  if (!isMobileTouch) return full;
                  const clean = full.replace(/[\\/]+$/, '');
                  const parts = clean.split(/[\\/]/).filter(Boolean);
                  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : full;
                })()}
              </span>
              {showingFocusedFilePath && isExternalPreviewFile && (
                <Badge tone="default">外部路径</Badge>
              )}
              {!isMobileTouch && (
                <button
                  type="button"
                  className="cc-mini-btn v5-icon-pill-btn"
                  disabled={showingFocusedFilePath ? fileLoading : filesLoading}
                  onClick={() => {
                    if (showingFocusedFilePath && selectedFile) {
                      void loadFile(selectedFile);
                    } else {
                      void loadDirectory(subPath);
                    }
                  }}
                  aria-label={showingFocusedFilePath ? '重新读取文件' : '刷新目录'}
                  data-tip={showingFocusedFilePath ? '重新读取文件' : '刷新目录'}
                >
                  <RefreshIcon
                    size={12}
                    className={(showingFocusedFilePath ? fileLoading : filesLoading) ? 'v5-spin' : undefined}
                  />
                </button>
              )}
            </div>
          )}

          <div
            className={`cc-dock-files-split ${treeOpen ? '' : 'tree-collapsed'} ${isNarrowTreeOnly ? 'tree-only' : ''} ${isMobileTouch ? (isMobileDrillDetail ? 'v5-mob-view-detail' : 'v5-mob-view-list') : ''}`}
          >
            {treeOpen && (!isMobileTouch || !isMobileDrillDetail) && (
              <div className="cc-dock-tree">
                <div className="cc-dock-filter-wrap">
                  <input
                    className="cc-input cc-dock-filter"
                    aria-label="搜索仓库文件"
                    value={fileFilter}
                    data-escape-trap={fileFilterFocused && fileFilter ? 'true' : undefined}
                    onFocus={() => setFileFilterFocused(true)}
                    onBlur={() => setFileFilterFocused(false)}
                    onChange={(e) => setFileFilter(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Escape' && fileFilter) {
                        e.preventDefault();
                        e.stopPropagation();
                        setFileFilter('');
                      }
                    }}
                    placeholder="全仓模糊搜索文件..."
                  />
                  {fileFilter && (
                    <button
                      type="button"
                      className="v4-search-clear-btn cc-dock-filter-clear"
                      aria-label="清空文件搜索"
                      onClick={() => setFileFilter('')}
                    >
                      <CloseIcon size={10} />
                    </button>
                  )}
                </div>
                {fileFilter.trim().length >= 2 && (
                  <div className="v3-dock-search-hint" style={remoteSearchError ? { color: 'var(--amber)' } : undefined}>
                    {remoteSearching
                      ? '全仓检索中…'
                      : remoteSearchError
                        ? `${remoteSearchError} · 当前仅筛选已加载目录 (${visibleEntries.length} 项)`
                        : remoteSearchEntries
                          ? `全仓命中 ${remoteSearchEntries.length} 个文件`
                          : `本地目录匹配 ${visibleEntries.length} 项`}
                  </div>
                )}
                {subPath && !fileFilter && (
                  <div className="cc-dock-crumbs">
                    <button type="button" onClick={() => navigateFolder('')}>
                      根目录
                    </button>
                    {breadcrumbs.map((seg, i) => {
                      const targetSub = breadcrumbs.slice(0, i + 1).join('/');
                      return (
                        <span key={targetSub}>
                          <span style={{ opacity: 0.45 }}>/</span>
                          <button type="button" onClick={() => navigateFolder(targetSub)}>
                            {seg}
                          </button>
                        </span>
                      );
                    })}
                  </div>
                )}

                <div className="cc-dock-tree-list">
                  {subPath && !fileFilter && (
                    <button
                      type="button"
                      className="cc-tree-row"
                      onClick={() => navigateFolder(breadcrumbs.slice(0, -1).join('/'))}
                    >
                      <span className="mono">..</span>
                      <span style={{ fontSize: 10.5, color: 'var(--quiet)' }}>上级</span>
                    </button>
                  )}

                  {filesError ? (
                    <div style={{ padding: 8, fontSize: 11.5, color: 'var(--red)', display: 'grid', gap: 6 }} role="alert">
                      <span>{filesError}</span>
                      <div>
                        <button
                          type="button"
                          className="cc-mini-btn"
                          onClick={() => void loadDirectory(subPath)}
                        >
                          重试加载目录
                        </button>
                      </div>
                    </div>
                  ) : filesLoading ? (
                    <div style={{ padding: 10, fontSize: 11.5, color: 'var(--dim)' }}>读取目录中…</div>
                  ) : visibleEntries.length === 0 ? (
                    <div style={{ padding: 10, fontSize: 11.5, color: 'var(--quiet)' }}>
                      {rootPathLabel || defaultRootLabel ? '目录为空或无匹配项' : '请选择项目或会话'}
                    </div>
                  ) : (
                    visibleEntries.map((entry) => {
                      const name = fileFilter
                        ? entry.path
                        : entry.path.slice(subPath ? subPath.length + 1 : 0);
                      const isSel = !entry.isDir && selectedFile === entry.path;
                      return (
                        <button
                          key={entry.path}
                          type="button"
                          className={`cc-tree-row ${isSel ? 'active' : ''}`}
                          aria-current={isSel ? 'true' : undefined}
                          title={entry.path}
                          onClick={() => {
                            if (entry.isDir) {
                              navigateFolder(entry.path);
                            } else {
                              if (isMobileTouch) {
                                setMobileFileView('detail');
                              } else if (!dockWide) {
                                // Narrow desktop dock: drill into full-width code viewer instead of 170px/205px crush
                                setTreeOpen(false);
                              }
                              void loadFile(entry.path);
                            }
                          }}
                        >
                          <span className="cc-tree-name mono">
                            <span className="v3-tree-icon" style={{ color: entry.isDir ? 'var(--amber)' : 'var(--dim)' }}>
                              {entry.isDir ? (
                                <FolderIcon size={12} />
                              ) : /\.(?:png|jpg|jpeg|gif|webp|svg|bmp|ico)$/i.test(entry.path) ? (
                                <ImageIcon size={12} />
                              ) : (
                                <FileCodeIcon size={12} />
                              )}
                            </span>
                            <span className="v3-tree-label">{name}</span>
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}

            {(!isMobileTouch || isMobileDrillDetail) && (isMobileTouch || dockWide || !treeOpen || !selectedFile) && (
            <div className="cc-dock-viewer">
              {selectedFile ? (
                <>
                  <div className="cc-dock-viewer-head">
                    {isMobileDrillDetail ? (
                      <button
                        type="button"
                        className="v5-mob-crumb-back mono"
                        title={selectedFile}
                        onClick={() => setMobileFileView('list')}
                      >
                        <ChevronLeftIcon size={14} />
                        <span>{isExternalPreviewFile ? `外部 · ${selectedFileBaseName}` : selectedFileBaseName}</span>
                      </button>
                    ) : (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: 1 }}>
                        {!treeOpen && (
                          <button
                            type="button"
                            className="cc-mini-btn v3-file-back-btn"
                            title="返回文件目录树"
                            onClick={() => setTreeOpen(true)}
                          >
                            <ChevronLeftIcon size={12} />
                            <span>目录</span>
                          </button>
                        )}
                        <span className="mono cc-dock-viewer-path" data-tip={selectedFile}>
                          {selectedFileBaseName}
                        </span>
                        {treeOpen && isExternalPreviewFile && (
                          <Badge tone="default">外部路径</Badge>
                        )}
                      </div>
                    )}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                      {fileContent && !(codeSelectRange && codeSelectRange.filePath === selectedFile) && (
                        <span className="mono" style={{ fontSize: 10.5, color: 'var(--quiet)' }}>
                          {formatBytes(fileContent.size)}
                        </span>
                      )}
                      {(isMarkdownFile || isSvgFile || isHtmlFile) && (
                        <button
                          type="button"
                          className={`cc-mini-btn v5-icon-pill-btn ${!renderMd ? 'active' : ''}`}
                          aria-label={renderMd ? '查看源码' : '查看渲染预览'}
                          data-tip={renderMd ? '切换源码视图' : '切换渲染视图'}
                          onClick={() => setRenderMd((v) => !v)}
                        >
                          <CodeBracketsIcon size={13} />
                        </button>
                      )}
                      {codeSelectRange && codeSelectRange.filePath === selectedFile && onCiteFileRange && !isMobileDrillDetail && (
                        <>
                          <button
                            type="button"
                            className="cc-mini-btn v3-cite-range-btn mono"
                            onClick={handleCiteSelectedCode}
                            data-tip="将选中代码行引用到对话"
                            aria-label="引用选中代码行到对话"
                          >
                            <QuoteIcon size={12} />
                            <span>{formatFileRangeChip(selectedFile, codeSelectRange.startLine, codeSelectRange.endLine).rangeText}</span>
                          </button>
                          <button
                            type="button"
                            className="cc-mini-btn v5-icon-pill-btn"
                            aria-label="清除行选中"
                            data-tip="清除选中"
                            onClick={() => setCodeSelectRange(null)}
                          >
                            <CloseIcon size={12} />
                          </button>
                        </>
                      )}
                      {fileContent && !isBinaryImageFile && !((isMarkdownFile || isSvgFile || isHtmlFile) && renderMd) && (
                        <button
                          type="button"
                          className={`cc-mini-btn ${codeWrap ? 'active' : ''}`}
                          aria-pressed={codeWrap}
                          aria-label={codeWrap ? '切换为横向滚动（不折行）' : '切换为自动换行'}
                          data-tip={codeWrap ? '当前：自动换行 · 点击切换横向滚动' : '当前：横向滚动 · 点击切换自动换行'}
                          onClick={() => setCodeWrap((v) => !v)}
                        >
                          {codeWrap ? '折行' : '横向'}
                        </button>
                      )}
                      {fileContent && !isBinaryImageFile && (
                        <button
                          type="button"
                          className={`cc-mini-btn v5-icon-pill-btn ${fileCopy.state === 'ok' ? 'is-ok' : fileCopy.state === 'fail' ? 'is-fail' : ''}`}
                          aria-label={
                            fileCopy.state === 'ok'
                              ? '已复制文件内容'
                              : fileCopy.state === 'fail'
                                ? '复制失败'
                                : '复制文件内容'
                          }
                          data-tip={
                            fileCopy.state === 'ok'
                              ? '已复制'
                              : fileCopy.state === 'fail'
                                ? '复制失败'
                                : '复制文件内容'
                          }
                          onClick={() => void fileCopy.copy(fileContent.content)}
                        >
                          {fileCopy.state === 'ok' ? (
                            <CheckIcon size={13} />
                          ) : fileCopy.state === 'fail' ? (
                            <span>复制失败</span>
                          ) : (
                            <CopyIcon size={13} />
                          )}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="cc-dock-viewer-body">
                    {fileLoading ? (
                      <div style={{ padding: 16, fontSize: 12, color: 'var(--dim)' }}>正在从宿主机读取文件…</div>
                    ) : fileError ? (
                      <div style={{ padding: 12, display: 'grid', gap: 8 }}>
                        <Banner tone="error">{fileError}</Banner>
                        {selectedFile && (
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                            <button
                              type="button"
                              className="cc-mini-btn"
                              onClick={() => void loadFile(selectedFile)}
                            >
                              重试读取文件
                            </button>
                            {!isExternalPreviewFile && (
                              <button
                                type="button"
                                className="cc-mini-btn"
                                style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}
                                onClick={() => {
                                  const clean = selectedFile.replace(/\\/g, '/');
                                  const base = clean.slice(clean.lastIndexOf('/') + 1);
                                  setTreeOpen(true);
                                  setMobileFileView('list');
                                  setFileFilter(base);
                                }}
                              >
                                展开目录树搜索「{selectedFileBaseName}」
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    ) : fileContent ? (
                      <>
                        {fileContent.truncated && (
                          <div style={{ padding: '6px 10px' }}>
                            <Badge tone="amber">大文件已截断，仅展示前 1MB</Badge>
                          </div>
                        )}
                        {previewImageDataUrl && (isBinaryImageFile || renderMd) ? (
                          fileContent.attempt === failedImageAttempt ? (
                            <div style={{ padding: 12, display: 'grid', gap: 8 }}>
                              <Banner tone="error">图片数据损坏或格式不支持预览</Banner>
                              <button type="button" className="cc-mini-btn" onClick={() => void loadFile(selectedFile)}>
                                重新读取图片
                              </button>
                            </div>
                          ) : (
                            <div className="cc-img-preview-stage">
                              <button
                                type="button"
                                className="cc-img-preview-btn"
                                onClick={() => onZoomImage?.(previewImageDataUrl, selectedFile ?? undefined)}
                                title="点击全屏放大查看"
                              >
                                <img
                                  key={fileContent.attempt}
                                  src={previewImageDataUrl}
                                  alt={selectedFile ?? 'image'}
                                  className="cc-img-preview-el"
                                  onError={() => {
                                    if (fileReqSeqRef.current === fileContent.attempt && targetKeyRef.current === targetKey) {
                                      setFailedImageAttempt(fileContent.attempt);
                                    }
                                  }}
                                />
                              </button>
                              <div className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>
                                {fileContent.mimeType || (isSvgFile ? 'image/svg+xml' : 'image')} · {formatBytes(fileContent.size)}（点击放大）
                              </div>
                            </div>
                          )
                        ) : isHtmlFile && renderMd && !fileContent.isBase64 ? (
                          <iframe
                            className="cc-html-preview-frame"
                            sandbox="allow-scripts"
                            referrerPolicy="no-referrer"
                            srcDoc={htmlPreviewSrcDoc}
                            title={selectedFile ?? 'HTML 设计稿预览'}
                          />
                        ) : isMarkdownFile && renderMd ? (
                          <div style={{ padding: '12px 14px' }}>
                            <MarkdownContent
                              text={fileContent.content}
                              onOpenFilePath={(p, ln) => {
                                if (ln && ln > 0) {
                                  setRenderMd(false);
                                  setPendingScrollLine(ln);
                                }
                                const nextLoc = resolvePreviewFileLocation(p, workspaceRootDisplay);
                                const nextTarget =
                                  !nextLoc.isAbsolute && fileRootPathLabel
                                    ? joinHostFilePath(fileRootPathLabel, p)
                                    : p;
                                void loadFile(nextTarget);
                              }}
                              onZoomImage={onZoomImage}
                            />
                          </div>
                        ) : (
                          <>
                            {onCiteFileRange && !codeSelectRange && (
                              <div className="v3-file-cite-hint">
                                {isMobileTouch ? (
                                  <>依次点选起止两行即可框选多行，一键引用代码片段到对话</>
                                ) : (
                                  <>点击行号或 <strong>Shift + 点击</strong> 框选多行，一键引用代码片段到对话</>
                                )}
                              </div>
                            )}
                            <pre ref={fileCodePreRef} className={`cc-file-code mono hljs ${codeWrap ? 'is-wrap' : 'is-nowrap'}`}>
                              {rawFileLines.map((line, i) => {
                                const ln = i + 1;
                                const isRangeSelected = Boolean(
                                  codeSelectRange &&
                                    codeSelectRange.filePath === selectedFile &&
                                    ln >= codeSelectRange.startLine &&
                                    ln <= (codeSelectRange.endLine ?? codeSelectRange.startLine),
                                );
                                const htmlLine = highlightedFileLines?.[i];
                                return (
                                  <div
                                    key={i}
                                    data-line={ln}
                                    className={`cc-file-line ${highlightedLine === ln ? 'v3-line-target' : ''} ${isRangeSelected ? 'v3-code-line-selected' : ''}`}
                                    onClick={(e) => handleCodeLineClick(ln, e.shiftKey)}
                                  >
                                    <span
                                      className="cc-file-ln"
                                      title={`点击选中 L${ln}，Shift+点击框选多行`}
                                    >
                                      {ln}
                                    </span>
                                    {htmlLine !== undefined ? (
                                      <span
                                        className="cc-file-txt"
                                        dangerouslySetInnerHTML={{ __html: htmlLine || ' ' }}
                                      />
                                    ) : (
                                      <span className="cc-file-txt">{line || ' '}</span>
                                    )}
                                  </div>
                                );
                              })}
                            </pre>
                          </>
                        )}
                      </>
                    ) : null}
                  </div>
                  {isMobileDrillDetail && (
                    <div className="v5-mob-insp-foot">
                      <button
                        type="button"
                        className="v5-mob-icon-btn"
                        disabled={currentSiblingIdx <= 0}
                        aria-label="上一个文件"
                        onClick={() => {
                          const prev = siblingFiles[currentSiblingIdx - 1];
                          if (prev) void loadFile(prev.path);
                        }}
                      >
                        <ChevronLeftIcon size={17} />
                      </button>
                      {codeSelectRange && codeSelectRange.filePath === selectedFile && onCiteFileRange ? (
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <button
                            type="button"
                            className="v5-mob-cite-pill mono"
                            onClick={handleCiteSelectedCode}
                          >
                            <QuoteIcon size={13} />
                            <span>{formatFileRangeChip(selectedFile, codeSelectRange.startLine, codeSelectRange.endLine).rangeText}</span>
                          </button>
                          <button
                            type="button"
                            className="v5-mob-icon-btn"
                            aria-label="清除行选区"
                            onClick={() => setCodeSelectRange(null)}
                          >
                            <CloseIcon size={14} />
                          </button>
                        </div>
                      ) : (
                        <span className="mono" style={{ fontSize: 11, color: 'var(--quiet)' }}>
                          {currentSiblingIdx >= 0 ? `${currentSiblingIdx + 1} / ${siblingFiles.length}` : ''}
                        </span>
                      )}
                      <button
                        type="button"
                        className="v5-mob-icon-btn"
                        disabled={currentSiblingIdx < 0 || currentSiblingIdx >= siblingFiles.length - 1}
                        aria-label="下一个文件"
                        onClick={() => {
                          const next = siblingFiles[currentSiblingIdx + 1];
                          if (next) void loadFile(next.path);
                        }}
                      >
                        <ChevronRightIcon size={17} />
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <div className="cc-dock-viewer-empty">
                  从左侧目录选择文件，或点击对话流中的文件路径直接在此预览。
                </div>
              )}
            </div>
            )}
          </div>
        </div>
      ) : activeTab === 'diff' ? (
        <div className="cc-dock-scroll">
          {activeTask ? (
            <div className="v3-diff-dock-wrap">
              {/* Top Diff Scope + Stats + Actions */}
              <div className="v3-diff-toolbar">
                <div className="v3-diff-toolbar-left">
                  <div className="v3-segmented" role="group" aria-label="Diff 范围">
                    <button
                      type="button"
                      className={diffScope === 'working' ? 'active' : ''}
                      onClick={() =>
                        setDiffScopeState((cur) => ({
                          targetKey,
                          scope: 'working',
                          turnSeq: cur.targetKey === targetKey ? cur.turnSeq : null,
                        }))
                      }
                    >
                      未提交 / 分支
                    </button>
                    <button
                      type="button"
                      className={diffScope === 'turn' ? 'active' : ''}
                      disabled={checkpoints.length === 0}
                      title={checkpoints.length === 0 ? '暂无回合检查点（需 cc-host v0.3.0+）' : '按隐藏 Ref 仅查看单轮作者改动'}
                      onClick={() => {
                        const nextTurnSeq =
                          selectedTurnSeq !== null && checkpoints.some((c) => c.turnSeq === selectedTurnSeq)
                            ? selectedTurnSeq
                            : (checkpoints[checkpoints.length - 1]?.turnSeq ?? null);
                        if (nextTurnSeq === null) return;
                        setDiffScopeState({ targetKey, scope: 'turn', turnSeq: nextTurnSeq });
                      }}
                    >
                      本轮 Turn
                    </button>
                  </div>

                  {diffScope === 'turn' && checkpoints.length > 0 && (
                    <StudioSelect
                      variant="inline"
                      value={String(selectedTurnSeq ?? '')}
                      onChange={(val) => {
                        const nextTurn = Number(val);
                        if (!Number.isFinite(nextTurn)) return;
                        setDiffScopeState((cur) => ({
                          targetKey,
                          scope: cur.targetKey === targetKey ? cur.scope : 'turn',
                          turnSeq: nextTurn,
                        }));
                      }}
                      ariaLabel="选择回合检查点"
                      options={checkpoints.map((ck) => ({
                        value: String(ck.turnSeq),
                        label: `#${ck.turnSeq} ${ck.label || '快照'} (+${ck.additions}/-${ck.deletions})`,
                      }))}
                    />
                  )}

                  {isBlockingLoadError ? (
                    <Badge tone="red">加载失败</Badge>
                  ) : hasLoadedCurrentScope ? (
                    <>
                      <Badge tone="green">+{diffStats.add}</Badge>
                      <Badge tone="red">-{diffStats.del}</Badge>
                    </>
                  ) : null}
                </div>

                <div className="v3-diff-toolbar-right">
                  {noiseDiffCount > 0 && (
                    <button
                      type="button"
                      className={`cc-mini-btn ${hideNoiseFiles ? 'active' : ''}`}
                      aria-pressed={hideNoiseFiles}
                      title="隐藏测试文件、锁文件与生成产物以专注核心逻辑"
                      onClick={() => setHideNoiseFiles((v) => !v)}
                    >
                      {hideNoiseFiles ? `已滤噪 (${noiseDiffCount})` : `滤噪 (${noiseDiffCount})`}
                    </button>
                  )}
                  <button
                    type="button"
                    className="cc-mini-btn"
                    title="打开全屏分栏 Diff 审查与 PR 工作台"
                    onClick={onOpenFullDiff}
                  >
                    全屏
                  </button>
                  <div className="v3-diff-git-menu-wrap" ref={gitMenuRef}>
                    <button
                      ref={gitMenuBtnRef}
                      type="button"
                      className={`cc-mini-btn ${gitMenuOpen || commitDrawerOpen || prDrawerOpen || rewindOpen ? 'active' : ''}`}
                      aria-expanded={!hidden && activeTab === 'diff' && gitMenuOpen}
                      aria-haspopup="menu"
                      title="Git 提交、PR、合并、检查点与刷新"
                      onClick={() => setGitMenuOpen((v) => !v)}
                    >
                      <span>Git</span>
                      <ChevronDownIcon size={11} />
                    </button>
                    {!hidden && activeTab === 'diff' && gitMenuOpen && (
                      <div
                        ref={gitMenuPopoverRef}
                        className={`v3-diff-git-popover ${gitMenuFixedPos ? 'is-fixed-clamped' : ''}`}
                        style={
                          gitMenuFixedPos
                            ? {
                                top: gitMenuFixedPos.top,
                                left: gitMenuFixedPos.left,
                                maxHeight: gitMenuFixedPos.maxHeight,
                              }
                            : undefined
                        }
                        role="menu"
                        onKeyDown={handleGitMenuKeyDown}
                      >
                        <button
                          type="button"
                          className="v3-session-more-item"
                          role="menuitem"
                          disabled={diffActionBusy}
                          onClick={() => {
                            setGitMenuOpen(false);
                            setCommitDrawerOpen((v) => !v);
                            setPrDrawerOpen(false);
                            setRewindOpen(false);
                          }}
                        >
                          <span>提交 Commit</span>
                        </button>
                        <button
                          type="button"
                          className="v3-session-more-item"
                          role="menuitem"
                          disabled={diffActionBusy}
                          onClick={() => {
                            setGitMenuOpen(false);
                            void handleOpenPrInline();
                          }}
                        >
                          <span>生成 PR</span>
                        </button>
                        {activeTask.mode === 'worktree' && (
                          <button
                            type="button"
                            className={`v3-session-more-item ${mergeConfirm.armed ? 'danger' : ''}`}
                            role="menuitem"
                            disabled={diffActionBusy}
                            onClick={() =>
                              mergeConfirm.trigger(() => {
                                setGitMenuOpen(false);
                                void handleMergeInline();
                              })
                            }
                          >
                            <span>
                              {mergeConfirm.armed
                                ? `再次点击确认合并回 ${activeTask.baseBranch}`
                                : `合并回 ${activeTask.baseBranch}`}
                            </span>
                          </button>
                        )}
                        <div className="v3-session-more-sep" />
                        <button
                          type="button"
                          className="v3-session-more-item"
                          role="menuitem"
                          onClick={() => {
                            setGitMenuOpen(false);
                            setRewindOpen((v) => !v);
                          }}
                        >
                          <RewindIcon size={12} />
                          <span>检查点与回退 ({checkpoints.length})</span>
                        </button>
                        <button
                          type="button"
                          className="v3-session-more-item"
                          role="menuitem"
                          disabled={diffLoading}
                          onClick={() => {
                            setGitMenuOpen(false);
                            void loadDiffNow();
                          }}
                        >
                          <RefreshIcon size={12} className={diffLoading ? 'v3-spin-icon' : ''} />
                          <span>刷新实时 Diff</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Delivery Action Strip (only rendered when unsent inline review annotations exist) */}
              {unsentComments > 0 && (
                <div className="v3-diff-delivery-bar">
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    loading={diffActionBusy}
                    loadingLabel="发送中…"
                    disabled={diffActionBusy}
                    onClick={() => void handleSendCommentsInline()}
                  >
                    {`发回 ${unsentComments} 条批注`}
                  </Button>
                  {onAttachReviewComments && activeDetail && (
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      disabled={diffActionBusy}
                      title="将未发送的批注作为 Chip 挂入底部输入框，可补充说明后一并发送"
                      onClick={() => {
                        const pending = activeDetail.comments.filter(
                          (c) => !c.sentToAgent && !c.resolvedAt,
                        );
                        if (pending.length > 0) {
                          onAttachReviewComments(pending);
                        }
                      }}
                    >
                      挂入输入框
                    </Button>
                  )}
                </div>
              )}

              {/* Inline Commit Drawer */}
              {commitDrawerOpen && (
                <div className="v3-diff-subcard">
                  <div className="v3-diff-subcard-head">
                    <strong>提交当前工作区变更</strong>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      disabled={diffActionBusy}
                      onClick={() => setCommitDrawerOpen(false)}
                    >
                      取消
                    </button>
                  </div>
                  <input
                    className="cc-input v3-dock-compact-input"
                    aria-label="Commit 提交说明"
                    value={commitMessage}
                    onChange={(e) => setCommitMessage(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter' && !diffActionBusyRef.current && !diffActionBusy) {
                        e.preventDefault();
                        void handleCommitInline();
                      }
                    }}
                    placeholder={`feat: ${activeTask.title}（留空则自动生成提交说明）`}
                  />
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      loading={diffActionBusy}
                      loadingLabel="提交中…"
                      disabled={diffActionBusy}
                      onClick={() => void handleCommitInline()}
                    >
                      确认 Commit
                    </Button>
                  </div>
                </div>
              )}

              {draftingPr && (
                <div className="v3-diff-subcard" role="status" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--dim)' }}>
                  <span className="cc-btn-spinner" aria-hidden="true" />
                  <span>正在分析本分支改动并草拟 PR 标题与说明…</span>
                </div>
              )}

              {/* Inline PR Draft & Create Drawer */}
              {prDrawerOpen && (
                <div className="v3-diff-subcard">
                  <div className="v3-diff-subcard-head">
                    <strong>推送分支并创建 GitHub PR</strong>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      disabled={diffActionBusy}
                      onClick={() => setPrDrawerOpen(false)}
                    >
                      取消
                    </button>
                  </div>
                  <input
                    className="cc-input v3-dock-compact-input"
                    aria-label="PR 标题"
                    value={prTitle}
                    onChange={(e) => setPrTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.nativeEvent.isComposing || e.keyCode === 229) && e.key === 'Enter') {
                        e.preventDefault();
                      }
                    }}
                    placeholder="PR 标题"
                  />
                  <textarea
                    className="cc-input v3-dock-textarea"
                    aria-label="PR 描述"
                    rows={4}
                    value={prBody}
                    onChange={(e) => setPrBody(e.target.value)}
                    placeholder="PR 描述"
                  />
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      loading={diffActionBusy}
                      loadingLabel="创建中…"
                      disabled={diffActionBusy || !prTitle.trim()}
                      onClick={() => void handleCreatePrInline()}
                    >
                      确认创建 PR
                    </Button>
                  </div>
                </div>
              )}

              {/* Hidden-Ref Checkpoints & Atomic Rewind Drawer */}
              {rewindOpen && (
                <div className="v3-diff-subcard v3-rewind-panel">
                  <div className="v3-diff-subcard-head">
                    <strong>隐藏 Ref 回合检查点（零污染 git log）</strong>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="cc-mini-btn"
                        disabled={diffActionBusy}
                        onClick={() => void handleCaptureManualCheckpoint()}
                      >
                        + 手动打点
                      </button>
                      <button
                        type="button"
                        className="cc-mini-btn"
                        disabled={diffActionBusy}
                        onClick={() => setRewindOpen(false)}
                      >
                        收起
                      </button>
                    </div>
                  </div>
                  {checkpoints.length === 0 ? (
                    <div style={{ fontSize: 11.5, color: 'var(--quiet)' }}>
                      暂无检查点。每轮对话完成会自动写入 <code>refs/cc-agent/checkpoints/*</code>，或点击上方「+ 手动打点」（需宿主机运行 cc-host v0.3.0+）。
                    </div>
                  ) : (
                    <div className="v3-rewind-list">
                      {[...checkpoints].reverse().map((ck) => {
                        const isConfirmTarget = confirmRewindTarget?.id === ck.id;
                        return (
                          <div key={ck.id} style={{ display: 'grid', gap: 6 }}>
                            <div className="v3-rewind-row">
                              <div className="v3-rewind-meta">
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                  <span className="mono" style={{ fontWeight: 600, color: 'var(--ink)' }}>
                                    #{ck.turnSeq}
                                  </span>
                                  <span style={{ fontSize: 12, color: 'var(--text)' }}>
                                    {ck.label || '回合快照'}
                                  </span>
                                  <span className="mono" style={{ fontSize: 10.5, color: 'var(--quiet)' }}>
                                    {formatShortTime(ck.createdAt)}
                                  </span>
                                </div>
                                <div className="mono" style={{ fontSize: 10.5, color: 'var(--dim)' }}>
                                  {ck.authoredFiles.length} 文件 ·{' '}
                                  <span style={{ color: 'var(--green)' }}>+{ck.additions}</span>{' '}
                                  <span style={{ color: 'var(--red)' }}>-{ck.deletions}</span>
                                </div>
                              </div>
                              <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                                <button
                                  type="button"
                                  className="cc-mini-btn"
                                  onClick={() => {
                                    setDiffScopeState({
                                      targetKey,
                                      scope: 'turn',
                                      turnSeq: ck.turnSeq,
                                    });
                                  }}
                                >
                                  看本轮
                                </button>
                                <button
                                  type="button"
                                  className="cc-mini-btn v3-rewind-trigger-btn"
                                  onClick={() => {
                                    setConfirmRewindTarget(isConfirmTarget ? null : ck);
                                    setRewindRestoreFiles(false);
                                  }}
                                >
                                  <RewindIcon size={11} /> {isConfirmTarget ? '收起' : '回退'}
                                </button>
                              </div>
                            </div>

                            {!hidden && activeTab === 'diff' && isConfirmTarget && confirmRewindTarget && (
                              <div
                                ref={rewindConfirmRef}
                                className="v3-rewind-confirm v3-security-surface"
                                data-security-surface="true"
                              >
                                <div style={{ fontWeight: 600, fontSize: 12.5, color: 'var(--ink)' }}>
                                  确认原子回退至检查点 #{confirmRewindTarget.turnSeq}（{confirmRewindTarget.label || '快照'}）
                                </div>
                                <div className="v3-rewind-modes">
                                  <label className="v3-rewind-radio">
                                    <input
                                      type="radio"
                                      name="rewindMode"
                                      checked={!rewindRestoreFiles}
                                      onChange={() => setRewindRestoreFiles(false)}
                                    />
                                    <span>仅回退对话上下文（保留当前代码文件不变）</span>
                                  </label>
                                  <label
                                    className={`v3-rewind-radio ${activeTask.mode !== 'worktree' ? 'disabled' : ''}`}
                                    title={
                                      activeTask.mode !== 'worktree'
                                        ? '当前为主目录直写模式（main_dir），为防误删本地文件已锁定不可回滚文件'
                                        : '先清理后续对话状态，再将隔离 Worktree 恢复到该检查点快照'
                                    }
                                  >
                                    <input
                                      type="radio"
                                      name="rewindMode"
                                      disabled={activeTask.mode !== 'worktree'}
                                      checked={rewindRestoreFiles}
                                      onChange={() => setRewindRestoreFiles(true)}
                                    />
                                    <span>
                                      连同工作区文件一起回滚至该检查点
                                      {activeTask.mode !== 'worktree' ? '（仅独立 Worktree 可用）' : ''}
                                    </span>
                                  </label>
                                </div>
                                {rewindRestoreFiles && (
                                  <div style={{ fontSize: 11.5, color: 'var(--amber)' }}>
                                    警告：当前工作区中 {diffFiles.length > 0 ? `${diffFiles.length} 个未提交改动文件` : '该检查点之后的全部文件改动'} 将被覆盖还原，不可撤销。
                                  </div>
                                )}
                                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    disabled={diffActionBusy}
                                    onClick={() => setConfirmRewindTarget(null)}
                                  >
                                    取消
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="danger"
                                    loading={diffActionBusy}
                                    loadingLabel="回退中…"
                                    disabled={diffActionBusy}
                                    onClick={() => void handleExecuteRewind()}
                                  >
                                    确认回退
                                  </Button>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {diffNotice && (
                <Banner
                  tone="green"
                  onDismiss={() => {
                    setDiffNotice(null);
                    setPrCreatedInfo(null);
                  }}
                  action={
                    prCreatedInfo ? (
                      <a
                        href={prCreatedInfo.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="cc-mini-btn"
                        style={{ textDecoration: 'none' }}
                      >
                        打开 PR #{prCreatedInfo.number} ↗
                      </a>
                    ) : undefined
                  }
                >
                  {diffNotice}
                </Banner>
              )}
              {diffActionError && (
                <Banner tone="error" onDismiss={() => setDiffActionError(null)}>
                  {diffActionError}
                </Banner>
              )}
              {activeDiffLoadError && hasPreservedDiffFiles && (
                <Banner
                  tone="error"
                  onDismiss={() => setDiffLoadError(null)}
                  action={
                    <Button
                      type="button"
                      size="sm"
                      disabled={diffLoading}
                      onClick={() => void loadDiffNow()}
                    >
                      重试
                    </Button>
                  }
                >
                  {activeDiffLoadError}
                </Banner>
              )}
              {diffLoading && hasPreservedDiffFiles && (
                <div
                  style={{ fontSize: 12, color: 'var(--dim)', display: 'inline-flex', alignItems: 'center', gap: 6 }}
                  role="status"
                  aria-live="polite"
                >
                  <span className="cc-btn-spinner" aria-hidden="true" />
                  <span>{diffScope === 'turn' ? '正在刷新本轮回合 Diff…' : '正在刷新实时 Git Diff…'}</span>
                </div>
              )}
              {hasPreservedDiffFiles && (
                <div className="v3-diff-filter-row" role="search" aria-label="筛选变更文件">
                  <div className="v3-diff-filter-input-wrap">
                    <SearchIcon size={12} style={{ color: 'var(--quiet)', flexShrink: 0 }} />
                    <input
                      value={diffFileQuery}
                      data-escape-trap={diffFileQueryFocused && diffFileQuery ? 'true' : undefined}
                      onFocus={() => setDiffFileQueryFocused(true)}
                      onBlur={() => setDiffFileQueryFocused(false)}
                      onChange={(e) => setDiffFileQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === 'Escape' && diffFileQuery) {
                          e.preventDefault();
                          e.stopPropagation();
                          setDiffFileQuery('');
                        }
                      }}
                      placeholder="筛选变更文件…"
                      aria-label="筛选变更文件"
                    />
                    {diffFileQuery && (
                      <button
                        type="button"
                        className="v4-search-clear-btn"
                        aria-label="清空文件筛选"
                        onClick={() => setDiffFileQuery('')}
                      >
                        <CloseIcon size={10} />
                      </button>
                    )}
                  </div>
                  <span className="v3-diff-viewed-progress mono">
                    已阅 {viewedDiffCount}/{diffFiles.length}
                  </span>
                  {viewedDiffCount < visibleDiffFiles.length && (
                    <button
                      type="button"
                      className="cc-mini-btn"
                      title="跳转到下一份未阅文件"
                      onClick={() => {
                        const targetFile = visibleDiffFiles.find((f) => !viewedFiles[f.path]);
                        if (!targetFile) return;
                        setCollapsedFiles((prev) => ({ ...prev, [targetFile.path]: false }));
                        window.requestAnimationFrame(() => {
                          diffCardRefs.current[targetFile.path]?.scrollIntoView({
                            behavior: 'smooth',
                            block: 'nearest',
                          });
                        });
                      }}
                    >
                      下一未阅
                    </button>
                  )}
                </div>
              )}
              {draftAnchorHidden && draftRange && (
                <div ref={retainedDraftBarRef} className="cc-diff-retained-draft-bar" role="status">
                  <div className="cc-diff-retained-draft-info">
                    <span className="cc-diff-retained-draft-title mono">
                      已保留未保存批注草稿 · {draftRange.filePath}:{formatDiffDraftRangeLabel(draftRange)} (
                      {draftRange.side === 'old' ? '旧' : '新'})
                    </span>
                    {!draftFileStillInDiff && (
                      <span style={{ fontSize: 11.5, color: 'var(--amber)' }}>
                        原文件已不在当前 Diff 中，仍可在此继续编辑并直接保存。
                      </span>
                    )}
                    <textarea
                      ref={retainedDraftTextareaRef}
                      className="cc-input"
                      aria-label="编辑保留的批注草稿"
                      style={{ minHeight: 52, fontSize: 12, padding: 6, resize: 'vertical', marginTop: 4 }}
                      value={draftCommentBody}
                      disabled={diffActionBusy}
                      aria-busy={diffActionBusy || undefined}
                      onChange={(e) => {
                        setDraftCommentBody(e.target.value);
                        if (draftCancelConfirm.armed) draftCancelConfirm.disarm();
                        if (retainedDraftDiscardConfirm.armed) retainedDraftDiscardConfirm.disarm();
                      }}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === 'Escape' && retainedDraftDiscardConfirm.armed) {
                          e.preventDefault();
                          e.stopPropagation();
                          retainedDraftDiscardConfirm.disarm();
                        } else if (
                          e.key === 'Enter' &&
                          (isFinePointerDevice() || e.metaKey || e.ctrlKey) &&
                          !diffActionBusyRef.current &&
                          !diffActionBusy &&
                          draftCommentBody.trim()
                        ) {
                          e.preventDefault();
                          void saveDraftComment();
                        }
                      }}
                      placeholder="继续编辑草稿（Enter 保存）…"
                    />
                  </div>
                  <div className="cc-diff-retained-draft-actions">
                    <Button type="button" size="sm" disabled={diffActionBusy} onClick={jumpToDockDraftLine}>
                      定位到草稿
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      loading={diffActionBusy}
                      loadingLabel="保存中…"
                      disabled={diffActionBusy || !draftCommentBody.trim()}
                      onClick={() => void saveDraftComment()}
                    >
                      直接保存
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={retainedDraftDiscardConfirm.armed ? 'danger' : 'ghost'}
                      disabled={diffActionBusy}
                      onClick={() => retainedDraftDiscardConfirm.trigger(clearInspectorDraftState)}
                    >
                      {retainedDraftDiscardConfirm.armed ? '确认丢弃？' : '丢弃'}
                    </Button>
                  </div>
                </div>
              )}
              {isBlockingLoading ? (
                <div style={{ fontSize: 12, color: 'var(--dim)', display: 'inline-flex', alignItems: 'center', gap: 6 }} role="status">
                  <span className="cc-btn-spinner" aria-hidden="true" />
                  <span>{diffScope === 'turn' ? '正在计算本轮回合 Diff…' : '正在计算实时 Git Diff…'}</span>
                </div>
              ) : isBlockingLoadError ? (
                <StatePanel
                  variant="error"
                  compact
                  title={diffScope === 'turn' ? '无法加载本轮回合 Diff' : '无法加载实时 Git Diff'}
                  description={activeDiffLoadError || '宿主机离线、请求超时或工作区暂不可访问，请稍后重试。'}
                  actionLabel="重试加载"
                  onAction={() => void loadDiffNow()}
                />
              ) : visibleDiffFiles.length === 0 ? (
                <div className="v3-diff-empty-state">
                  <div>
                    {diffFiles.length > 0 && diffFileQuery.trim()
                      ? `未找到匹配「${diffFileQuery.trim()}」的变更文件。`
                      : diffFiles.length > 0 && hideNoiseFiles
                        ? `当前 ${diffFiles.length} 个改动均为测试/锁文件，可点击下方按钮显示全部文件。`
                        : diffScope === 'turn'
                          ? '该检查点本轮无新增文件改动。'
                          : '当前 worktree 暂无未提交改动。'}
                  </div>
                  {diffFiles.length > 0 && (diffFileQuery.trim() || hideNoiseFiles) && (
                    <div className="v3-diff-empty-actions">
                      {diffFileQuery.trim() && (
                        <button
                          type="button"
                          className="cc-mini-btn"
                          onClick={() => setDiffFileQuery('')}
                        >
                          清除筛选
                        </button>
                      )}
                      {hideNoiseFiles && (
                        <button
                          type="button"
                          className="cc-mini-btn"
                          onClick={() => setHideNoiseFiles(false)}
                        >
                          显示全部文件
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {/* Changed File Jump Strip */}
                  {visibleDiffFiles.length > 1 && (
                    <div className="v3-diff-jump-strip" aria-label="变更文件快跳条">
                      {visibleDiffFiles.map((f) => {
                        const base = f.path.split('/').pop() || f.path;
                        const isViewed = Boolean(viewedFiles[f.path]);
                        return (
                          <button
                            key={f.path}
                            type="button"
                            className={`v3-diff-jump-chip mono ${isViewed ? 'viewed' : ''}`}
                            title={f.path}
                            onClick={() => {
                              setCollapsedFiles((prev) => ({ ...prev, [f.path]: false }));
                              window.requestAnimationFrame(() => {
                                diffCardRefs.current[f.path]?.scrollIntoView({
                                  behavior: 'smooth',
                                  block: 'nearest',
                                });
                              });
                            }}
                          >
                            {isViewed && <CheckIcon size={10} />}
                            <span>{base}</span>
                            <span style={{ color: 'var(--green)' }}>+{f.additions}</span>
                            {f.deletions > 0 && <span style={{ color: 'var(--red)' }}>-{f.deletions}</span>}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {visibleDiffFiles.map((f) => {
                    const fileComments = (activeDetail?.comments ?? []).filter(
                      (c) => c.filePath === f.path,
                    );
                    const isViewed = Boolean(viewedFiles[f.path]);
                    const isCollapsed = Boolean(collapsedFiles[f.path]);
                    const isExpandedAll = Boolean(expandedDiffLines[f.path]);
                    const safeLines = Array.isArray(f.lines) ? f.lines : [];
                    const { lines: shownLines, clippedLine, hiddenLineCount } = getDiffPreview(safeLines, DEFAULT_DIFF_VISIBLE_LINES, {
                      expanded: isExpandedAll,
                    });
                    return (
                      <div
                        key={f.path}
                        ref={(el) => {
                          diffCardRefs.current[f.path] = el;
                        }}
                        className={`cc-card v3-diff-file-card ${isViewed ? 'is-viewed' : ''}`}
                      >
                        <div className="v3-diff-file-head">
                          <button
                            type="button"
                            className="v3-diff-file-toggle mono"
                            aria-expanded={!isCollapsed}
                            onClick={() => {
                              if (!isCollapsed && draftRange?.filePath === f.path) {
                                requestDiscardDraft(() => {
                                  setCollapsedFiles((prev) => ({ ...prev, [f.path]: true }));
                                });
                                return;
                              }
                              setCollapsedFiles((prev) => ({ ...prev, [f.path]: !prev[f.path] }));
                            }}
                            title={f.path}
                          >
                            <ChevronRightIcon size={12} className={`v3-chev-svg ${!isCollapsed ? 'open' : ''}`} />
                            <span className="v3-diff-file-path">
                              <strong className="v3-diff-file-base">
                                {f.path.split('/').pop() || f.path}
                              </strong>
                              {f.path.includes('/') && (
                                <span className="v3-diff-file-dir">
                                  {f.path.slice(0, f.path.lastIndexOf('/'))}
                                </span>
                              )}
                            </span>
                          </button>
                          <div className="v3-diff-file-meta">
                            <span className="mono" style={{ fontSize: 11 }}>
                              <span style={{ color: 'var(--green)' }}>+{f.additions}</span>{' '}
                              <span style={{ color: 'var(--red)' }}>-{f.deletions}</span>
                            </span>
                            <button
                              type="button"
                              className={`v3-diff-viewed-btn ${isViewed ? 'active' : ''}`}
                              aria-pressed={isViewed}
                              title={isViewed ? '取消已阅标记' : '标记已阅并自动折叠此文件'}
                              onClick={() => {
                                const nextViewed = !isViewed;
                                if (nextViewed && draftRange?.filePath === f.path) {
                                  requestDiscardDraft(() => {
                                    setViewedFiles((prev) => ({ ...prev, [f.path]: true }));
                                    setCollapsedFiles((prev) => ({ ...prev, [f.path]: true }));
                                  });
                                  return;
                                }
                                setViewedFiles((prev) => ({ ...prev, [f.path]: nextViewed }));
                                setCollapsedFiles((prev) => ({ ...prev, [f.path]: nextViewed }));
                              }}
                            >
                              <CheckIcon size={11} />
                              <span>{isViewed ? '已阅' : '标为已阅'}</span>
                            </button>
                          </div>
                        </div>
                        {!isCollapsed && (hiddenLineCount > 0 || clippedLine) && (
                          <button
                            type="button"
                            className="v3-diff-expand-btn"
                            onClick={() => setExpandedDiffLines((prev) => ({ ...prev, [f.path]: true }))}
                          >
                            {clippedLine ? '末行正文已截断，展开完整 Diff' : `展开剩余 ${hiddenLineCount} 行 Diff（共 ${safeLines.length} 行）`}
                          </button>
                        )}
                        {!isCollapsed && (
                          <div className={`cc-diff-table cc-dock-diff-table ${isExpandedAll ? 'is-expanded' : ''}`}>
                            {shownLines.map((ln, idx) => {
                              const lineNum = ln.newLine || ln.oldLine || 0;
                              const side: 'old' | 'new' = ln.kind === 'del' ? 'old' : 'new';
                              const lineNotes = lineNum
                                ? fileComments.filter(
                                    (c) =>
                                      (c.side === 'old' ? 'old' : 'new') === side &&
                                      (c.endLine ?? c.lineNumber) === lineNum,
                                  )
                                : [];
                              const inSelectedRange = Boolean(
                                draftRange &&
                                  draftRange.filePath === f.path &&
                                  draftRange.side === side &&
                                  lineNum >= draftRange.startLine &&
                                  lineNum <= (draftRange.endLine ?? draftRange.startLine),
                              );
                              const isDraftAnchorEnd = Boolean(
                                draftRange &&
                                  draftRange.filePath === f.path &&
                                  draftRange.side === side &&
                                  lineNum === (draftRange.endLine ?? draftRange.startLine) &&
                                  lineNum > 0,
                              );
                              return (
                                <Fragment key={idx}>
                                  <div
                                    className={`cc-diff-row ${ln.kind} ${inSelectedRange ? 'v3-diff-row-selected' : ''}`}
                                    style={{ cursor: lineNum > 0 ? 'pointer' : 'default', ...(ln === clippedLine ? clippedDiffRowStyle : undefined) }}
                                    title={
                                      lineNum > 0
                                        ? `点击标注 L${lineNum}（按住 Shift 点击可框选多行范围）`
                                        : undefined
                                    }
                                    onClick={(e) => handleDiffLineClick(f.path, lineNum, side, e.shiftKey)}
                                  >
                                    <span className="cc-diff-ln">{lineNum || ''}</span>
                                    <span className="cc-diff-sig">
                                      {ln.kind === 'add' ? '+' : ln.kind === 'del' ? '-' : ' '}
                                    </span>
                                    <span className="cc-diff-code" style={ln === clippedLine ? clippedDiffCodeStyle : undefined}>{ln.text}</span>
                                    {lineNum > 0 && (
                                      <button
                                        type="button"
                                        className="cc-diff-cmt-btn v3-dock-diff-cmt-btn"
                                        aria-label={`在 ${f.path} 第 ${lineNum} 行添加批注`}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleDiffLineClick(f.path, lineNum, side, e.shiftKey);
                                        }}
                                      >
                                        +
                                      </button>
                                    )}
                                  </div>
                                  {lineNotes.map((note) => {
                                    const rangeTag =
                                      note.endLine && note.endLine > note.lineNumber
                                        ? `L${note.lineNumber}–L${note.endLine}`
                                        : `L${note.lineNumber}`;
                                    const isResolved = Boolean(note.resolvedAt);
                                    return (
                                      <div
                                        key={note.id}
                                        className={`v3-diff-note ${isResolved ? 'resolved' : note.sentToAgent ? 'sent' : 'pending'}`}
                                      >
                                        <div className="v3-diff-note-head">
                                          <span className="mono">
                                            {rangeTag} ·{' '}
                                            {isResolved ? '已解决' : note.sentToAgent ? '已发回 Agent' : '待发批注'}
                                          </span>
                                          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                                            <button
                                              type="button"
                                              className="cc-mini-btn"
                                              disabled={Boolean(pendingCommentIds[note.id])}
                                              onClick={async () => {
                                                if (pendingCommentIdsRef.current[note.id]) return;
                                                const reqTaskId = activeTask.id;
                                                pendingCommentIdsRef.current[note.id] = true;
                                                setPendingCommentIds((prev) => ({ ...prev, [note.id]: true }));
                                                setDiffActionError(null);
                                                try {
                                                  await tasksApi.resolveComment(reqTaskId, note.id, !isResolved);
                                                  if (activeTaskIdRef.current !== reqTaskId) return;
                                                  try {
                                                    await onRefreshDetail();
                                                  } catch {
                                                    if (activeTaskIdRef.current === reqTaskId) {
                                                      setDiffNotice('批注状态已更新，但刷新列表失败，请稍后手动刷新');
                                                    }
                                                  }
                                                } catch (err) {
                                                  if (activeTaskIdRef.current === reqTaskId) {
                                                    setDiffActionError(formatUiError(err, isResolved ? '重开批注失败' : '标记已解决失败'));
                                                  }
                                                } finally {
                                                  delete pendingCommentIdsRef.current[note.id];
                                                  setPendingCommentIds((prev) => {
                                                    const next = { ...prev };
                                                    delete next[note.id];
                                                    return next;
                                                  });
                                                }
                                              }}
                                            >
                                              {pendingCommentIds[note.id]
                                                ? '处理中…'
                                                : isResolved
                                                  ? '重开'
                                                  : '解决'}
                                            </button>
                                            <button
                                              type="button"
                                              className={`cc-mini-btn ${deleteNoteConfirm.armedKey === note.id ? 'v3-inline-confirm-danger' : ''}`}
                                              aria-label={`删除批注 ${rangeTag}`}
                                              disabled={Boolean(pendingCommentIds[note.id])}
                                              onClick={() =>
                                                deleteNoteConfirm.trigger(note.id, async () => {
                                                  if (pendingCommentIdsRef.current[note.id]) return;
                                                  const reqTaskId = activeTask.id;
                                                  pendingCommentIdsRef.current[note.id] = true;
                                                  setPendingCommentIds((prev) => ({ ...prev, [note.id]: true }));
                                                  setDiffActionError(null);
                                                  try {
                                                    await tasksApi.deleteComment(reqTaskId, note.id);
                                                    if (activeTaskIdRef.current !== reqTaskId) return;
                                                    try {
                                                      await onRefreshDetail();
                                                    } catch {
                                                      if (activeTaskIdRef.current === reqTaskId) {
                                                        setDiffNotice('批注已删除，但刷新列表失败，请稍后手动刷新');
                                                      }
                                                    }
                                                  } catch (err) {
                                                    if (activeTaskIdRef.current === reqTaskId) {
                                                      setDiffActionError(formatUiError(err, '删除批注失败'));
                                                    }
                                                  } finally {
                                                    delete pendingCommentIdsRef.current[note.id];
                                                    setPendingCommentIds((prev) => {
                                                      const next = { ...prev };
                                                      delete next[note.id];
                                                      return next;
                                                    });
                                                  }
                                                })
                                              }
                                            >
                                              {deleteNoteConfirm.armedKey === note.id ? '确认删除？' : '×'}
                                            </button>
                                          </div>
                                        </div>
                                        <div style={{ color: 'var(--ink)' }}>{note.body}</div>
                                      </div>
                                    );
                                  })}
                                  {isDraftAnchorEnd && draftRange && (
                                    <div
                                      ref={draftBoxRef}
                                      className="v3-diff-draft-box"
                                      data-escape-trap="true"
                                    >
                                      <div className="mono" style={{ fontSize: 10.5, color: 'var(--amber)' }}>
                                        {draftRange.endLine && draftRange.endLine > draftRange.startLine
                                          ? `多行批注范围 L${draftRange.startLine}–L${draftRange.endLine}`
                                          : isMobileTouch
                                            ? `起点 L${draftRange.startLine} · 再点另一行设为终点`
                                            : `单行批注 L${draftRange.startLine}（Shift+点击其他行可扩展范围）`}
                                      </div>
                                      <input
                                        ref={inlineDraftInputRef}
                                        autoFocus={isFinePointerDevice()}
                                        disabled={diffActionBusy}
                                        aria-busy={diffActionBusy || undefined}
                                        className="cc-input v3-dock-compact-input"
                                        aria-label="行内批注内容"
                                        value={draftCommentBody}
                                        onChange={(e) => {
                                          setDraftCommentBody(e.target.value);
                                          if (draftCancelConfirm.armed) draftCancelConfirm.disarm();
                                          if (retainedDraftDiscardConfirm.armed) {
                                            retainedDraftDiscardConfirm.disarm();
                                          }
                                        }}
                                        placeholder={isMobileTouch ? '输入审查意见，点击保存批注…' : '输入审查意见（Enter 保存）…'}
                                        onKeyDown={(e) => {
                                          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                          if (e.key === 'Escape') {
                                            if (
                                              deleteNoteConfirm.armedKey !== null ||
                                              hasActiveConfirmArm() ||
                                              isDockBlockedByHigherOverlay(draftBoxRef.current)
                                            ) {
                                              return;
                                            }
                                            e.preventDefault();
                                            e.stopPropagation();
                                            if (!diffActionBusyRef.current && !diffActionBusy) {
                                              clearInspectorDraftState();
                                            }
                                          } else if (
                                            e.key === 'Enter' &&
                                            (isFinePointerDevice() || e.metaKey || e.ctrlKey)
                                          ) {
                                            e.preventDefault();
                                            if (!diffActionBusyRef.current && !diffActionBusy && draftCommentBody.trim()) {
                                              void saveDraftComment();
                                            }
                                          }
                                        }}
                                      />
                                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant={draftCancelConfirm.armed ? 'danger' : 'ghost'}
                                          disabled={diffActionBusy}
                                          onClick={() => requestDiscardDraft()}
                                        >
                                          {draftCancelConfirm.armed ? '确认放弃草稿？' : '取消'}
                                        </Button>
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="primary"
                                          loading={diffActionBusy}
                                          loadingLabel="保存中…"
                                          disabled={diffActionBusy || !draftCommentBody.trim()}
                                          onClick={() => void saveDraftComment()}
                                        >
                                          保存批注
                                        </Button>
                                      </div>
                                    </div>
                                  )}
                                </Fragment>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </>
              )}
            </div>
          ) : (
            <div style={{ fontSize: 12.5, color: 'var(--dim)', padding: 12 }}>
              发送首条消息唤醒当前会话或新建 Worktree 任务后，即可在此实时查看 Diff、添加单/多行批注、提交 Commit/PR 或回退检查点。
            </div>
          )}
        </div>
      ) : activeTab === 'artifacts' ? (
        <div className="cc-dock-scroll">
          {activeTask && activeDetail ? (
            <div style={{ display: 'grid', gap: 10 }}>
              {artNotice && (
                <Banner tone="green" onDismiss={() => setArtNotice(null)}>
                  {artNotice}
                </Banner>
              )}
              {artError && (
                <Banner tone="error" onDismiss={() => setArtError(null)}>
                  {artError}
                </Banner>
              )}
              {(() => {
                const ledgerArt = activeDetail.artifacts.find((a) => a.kind === 'ledger');
                const meta = (ledgerArt?.metaJson ?? {}) as Record<string, unknown>;
                const completedCount = typeof meta.completedCount === 'number' ? meta.completedCount : null;
                const pendingCount = typeof meta.pendingCount === 'number' ? meta.pendingCount : null;
                const changedFileCount = typeof meta.changedFileCount === 'number' ? meta.changedFileCount : null;
                const estTokens = typeof meta.estimatedTokens === 'number' ? meta.estimatedTokens : null;
                return (
                  <div style={{ padding: 10, borderRadius: 8, background: 'var(--well)', border: '1px solid var(--hair)', display: 'grid', gap: 8 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                      <strong style={{ fontSize: 12, color: 'var(--ink)' }}>结构化进度账本 (.agents/task/ledger.md)</strong>
                      <Badge>{ledgerArt ? '自动维护' : '待生成'}</Badge>
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--dim)', lineHeight: 1.5 }}>
                      每回合完成或中断后自动刷新目标、进度清单、实时改动文件与验证结果；跨引擎切换时优先以账本接力，降低长对话截断损耗。
                    </div>
                    <div
                      style={{
                        fontSize: 11.5,
                        color: activeTask.description?.trim() ? 'var(--text)' : 'var(--quiet)',
                        background: 'var(--surface)',
                        border: '1px solid var(--hair)',
                        borderRadius: 6,
                        padding: '6px 8px',
                        lineHeight: 1.5,
                      }}
                    >
                      <strong style={{ color: 'var(--ink)' }}>当前任务目标：</strong>
                      {activeTask.description?.trim() || '尚未设置明确目标，点击下方「设置目标」补充。'}
                    </div>
                    {ledgerArt && (
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 11, color: 'var(--dim)' }} className="mono">
                        {completedCount !== null && pendingCount !== null && (
                          <span>进度 {completedCount}/{completedCount + pendingCount}</span>
                        )}
                        {changedFileCount !== null && <span>改动 {changedFileCount} 文件</span>}
                        {estTokens !== null && <span>~{estTokens} tok</span>}
                      </div>
                    )}
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        disabled={artBusy}
                        onClick={async () => {
                          if (artBusyRef.current) return;
                          const reqTaskId = activeTask.id;
                          const seq = ++artActionSeqRef.current;
                          artBusyRef.current = true;
                          setArtBusy(true);
                          setArtError(null);
                          setArtNotice(null);
                          try {
                            const res = await tasksApi.refreshLedger(reqTaskId);
                            if (activeTaskIdRef.current !== reqTaskId) return;
                            const msg = `已刷新 .agents/task/ledger.md（进度 ${res.completedCount}/${res.completedCount + res.pendingCount}，~${res.estimatedTokens} tokens）`;
                            setArtNotice(msg);
                            try {
                              await onRefreshDetail();
                            } catch {
                              if (activeTaskIdRef.current === reqTaskId) {
                                setArtNotice(`${msg}，但刷新详情失败，请稍后刷新`);
                              }
                            }
                          } catch (err) {
                            if (activeTaskIdRef.current === reqTaskId) {
                              setArtError(formatUiError(err, '刷新任务账本失败'));
                            }
                          } finally {
                            if (artActionSeqRef.current === seq) {
                              artBusyRef.current = false;
                              setArtBusy(false);
                            }
                          }
                        }}
                      >
                        {ledgerArt ? '刷新账本' : '生成账本'}
                      </Button>
                      {ledgerArt && (
                        <Button
                          type="button"
                          size="sm"
                          disabled={artBusy}
                          onClick={() => {
                            onTabChange('files');
                            if (isMobileTouch) {
                              setMobileFileView('detail');
                            } else if (!dockWide) {
                              setTreeOpen(false);
                            }
                            void loadFile(ledgerArt.filePath || '.agents/task/ledger.md');
                          }}
                        >
                          查看 ledger.md
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={artBusy}
                        onClick={() => {
                          const nextOpen = !ledgerGoalOpen;
                          setLedgerGoalOpen(nextOpen);
                          if (nextOpen) {
                            setLedgerGoalDraft(activeTask.description ?? '');
                          }
                        }}
                      >
                        {ledgerGoalOpen ? '收起目标' : activeTask.description?.trim() ? '编辑目标' : '设置目标'}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={artBusy}
                        onClick={async () => {
                          const nextOpen = !ledgerNotesOpen;
                          setLedgerNotesOpen(nextOpen);
                          if (nextOpen && ledgerNotesLoadedForTask !== activeTask.id) {
                            if (artBusyRef.current) return;
                            const reqTaskId = activeTask.id;
                            const seq = ++artActionSeqRef.current;
                            artBusyRef.current = true;
                            setArtBusy(true);
                            setArtError(null);
                            try {
                              const res = await tasksApi.getLedger(reqTaskId);
                              if (activeTaskIdRef.current !== reqTaskId) return;
                              setLedgerNotesDraft(res.preservedNotes ?? '');
                              setLedgerNotesLoadedForTask(reqTaskId);
                            } catch (err) {
                              if (activeTaskIdRef.current === reqTaskId) {
                                setArtError(formatUiError(err, '读取账本备忘失败'));
                              }
                            } finally {
                              if (artActionSeqRef.current === seq) {
                                artBusyRef.current = false;
                                setArtBusy(false);
                              }
                            }
                          }
                        }}
                      >
                        {ledgerNotesOpen ? '收起备忘' : '固定决策/备忘'}
                      </Button>
                    </div>
                    {activeTask.goal && (
                      <div
                        className="v3-inspector-goal-summary"
                        style={{
                          padding: '6px 8px',
                          borderRadius: 6,
                          border: '1px solid var(--hair)',
                          background: 'var(--well)',
                          fontSize: 11.5,
                          display: 'grid',
                          gap: 4,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                          <strong>
                            🎯 目标模式 ({activeTask.goal.status} · 第 {activeTask.goal.currentIteration}/
                            {activeTask.goal.maxIterations} 轮 · 验收{' '}
                            {activeTask.goal.acceptanceCriteria.filter((c) => c.passes).length}/
                            {activeTask.goal.acceptanceCriteria.length})
                          </strong>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={artBusy}
                            onClick={async () => {
                              if (artBusyRef.current) return;
                              const reqTaskId = activeTask.id;
                              const nextAction = activeTask.goal?.status === 'active' ? 'pause' : 'resume';
                              const seq = ++artActionSeqRef.current;
                              artBusyRef.current = true;
                              setArtBusy(true);
                              setArtError(null);
                              setArtNotice(null);
                              try {
                                await tasksApi.updateGoal(reqTaskId, {
                                  action: nextAction,
                                  reviveNow: nextAction === 'resume',
                                });
                                if (activeTaskIdRef.current !== reqTaskId) return;
                                const msg = nextAction === 'pause' ? '已暂停目标自动推进' : '已恢复目标自动推进';
                                setArtNotice(msg);
                                try {
                                  await onRefreshDetail();
                                } catch {
                                  if (activeTaskIdRef.current === reqTaskId) {
                                    setArtNotice(`${msg}，但刷新详情失败，请稍后刷新`);
                                  }
                                }
                              } catch (err) {
                                if (activeTaskIdRef.current === reqTaskId) {
                                  setArtError(formatUiError(err, '更新目标状态失败'));
                                }
                              } finally {
                                if (artActionSeqRef.current === seq) {
                                  artBusyRef.current = false;
                                  setArtBusy(false);
                                }
                              }
                            }}
                          >
                            {activeTask.goal.status === 'active' ? '暂停' : '恢复推进'}
                          </Button>
                        </div>
                        <div style={{ color: 'var(--dim)' }}>{activeTask.goal.objective}</div>
                        {activeTask.goal.verifyCommand && (
                          <div className="mono" style={{ fontSize: 11, color: 'var(--quiet)' }}>
                            验证门禁: {activeTask.goal.verifyCommand}
                          </div>
                        )}
                      </div>
                    )}
                    {ledgerGoalOpen && (
                      <div style={{ display: 'grid', gap: 6 }}>
                        <textarea
                          className="cc-input v3-dock-textarea"
                          aria-label="任务目标与验收标准"
                          rows={3}
                          value={ledgerGoalDraft}
                          placeholder="输入任务目标与验收完成标准（保存后自动同步至 ledger.md 与防停守护）…"
                          onChange={(e) => setLedgerGoalDraft(e.target.value)}
                        />
                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={artBusy}
                            onClick={() => setLedgerGoalOpen(false)}
                          >
                            取消
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="primary"
                            disabled={artBusy}
                            onClick={async () => {
                              if (artBusyRef.current) return;
                              const reqTaskId = activeTask.id;
                              const seq = ++artActionSeqRef.current;
                              artBusyRef.current = true;
                              setArtBusy(true);
                              setArtError(null);
                              setArtNotice(null);
                              try {
                                await tasksApi.updateSettings(reqTaskId, {
                                  description: ledgerGoalDraft.trim(),
                                });
                                if (activeTaskIdRef.current !== reqTaskId) return;
                                setLedgerGoalOpen(false);
                                const msg = '已更新任务目标并同步刷新 .agents/task/ledger.md';
                                setArtNotice(msg);
                                try {
                                  await onRefreshDetail();
                                } catch {
                                  if (activeTaskIdRef.current === reqTaskId) {
                                    setArtNotice(`${msg}，但刷新详情失败，请稍后刷新`);
                                  }
                                }
                              } catch (err) {
                                if (activeTaskIdRef.current === reqTaskId) {
                                  setArtError(formatUiError(err, '更新任务目标失败'));
                                }
                              } finally {
                                if (artActionSeqRef.current === seq) {
                                  artBusyRef.current = false;
                                  setArtBusy(false);
                                }
                              }
                            }}
                          >
                            保存目标
                          </Button>
                        </div>
                      </div>
                    )}
                    {ledgerNotesOpen && (
                      <div style={{ display: 'grid', gap: 6 }}>
                        <textarea
                          className="cc-input v3-dock-textarea is-tall"
                          aria-label="账本固定决策与备忘"
                          rows={4}
                          value={ledgerNotesDraft}
                          placeholder="输入需要跨引擎长期保留的架构决策、约束或避坑点（自动刷新账本时不会被覆盖）…"
                          onChange={(e) => setLedgerNotesDraft(e.target.value)}
                        />
                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={artBusy}
                            onClick={() => setLedgerNotesOpen(false)}
                          >
                            取消
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="primary"
                            disabled={artBusy}
                            onClick={async () => {
                              if (artBusyRef.current) return;
                              const reqTaskId = activeTask.id;
                              const seq = ++artActionSeqRef.current;
                              artBusyRef.current = true;
                              setArtBusy(true);
                              setArtError(null);
                              setArtNotice(null);
                              try {
                                await tasksApi.updateLedgerNotes(reqTaskId, ledgerNotesDraft);
                                if (activeTaskIdRef.current !== reqTaskId) return;
                                setLedgerNotesLoadedForTask(reqTaskId);
                                setLedgerNotesOpen(false);
                                const msg = '已写入 .agents/task/ledger.md 保留区（跨引擎切换持续保留）';
                                setArtNotice(msg);
                                try {
                                  await onRefreshDetail();
                                } catch {
                                  if (activeTaskIdRef.current === reqTaskId) {
                                    setArtNotice(`${msg}，但刷新详情失败，请稍后刷新`);
                                  }
                                }
                              } catch (err) {
                                if (activeTaskIdRef.current === reqTaskId) {
                                  setArtError(formatUiError(err, '保存账本备忘失败'));
                                }
                              } finally {
                                if (artActionSeqRef.current === seq) {
                                  artBusyRef.current = false;
                                  setArtBusy(false);
                                }
                              }
                            }}
                          >
                            保存到账本
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}
              <DesignGalleryView taskId={activeTask.id} artifacts={activeDetail.artifacts} onRefresh={onRefreshDetail} />
              <div style={{ padding: 10, borderRadius: 8, background: 'var(--well)', border: '1px solid var(--hair)', display: 'grid', gap: 8 }}>
                <strong style={{ fontSize: 12, color: 'var(--ink)' }}>交叉审查与规范同步</strong>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  <StudioSelect
                    ariaLabel="选择交叉审查执行器"
                    className="v3-dock-compact-select"
                    value={crossReviewHarness}
                    onChange={(val) => setCrossReviewHarness(val as HarnessKind)}
                    options={[
                      { value: 'droid', label: 'Droid 审查' },
                      { value: 'claude', label: 'Claude 审查' },
                      { value: 'codex', label: 'Codex 审查' },
                      { value: 'antigravity', label: 'Antigravity 审查' },
                      { value: 'dsh', label: 'DSH 审查' },
                    ]}
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    disabled={artBusy}
                    onClick={async () => {
                      if (artBusyRef.current) return;
                      const reqTaskId = activeTask.id;
                      const reviewer = crossReviewHarness;
                      const seq = ++artActionSeqRef.current;
                      artBusyRef.current = true;
                      setArtBusy(true);
                      setArtError(null);
                      setArtNotice(null);
                      try {
                        await tasksApi.startCrossReview(reqTaskId, { reviewerHarness: reviewer });
                        if (activeTaskIdRef.current !== reqTaskId) return;
                        const msg = `已启动 ${reviewer} 只读交叉审查，结果将写入 .agents/task/review.md`;
                        setArtNotice(msg);
                        try {
                          await onRefreshDetail();
                        } catch {
                          if (activeTaskIdRef.current === reqTaskId) {
                            setArtNotice(`${msg}，但刷新详情失败，请稍后刷新`);
                          }
                        }
                      } catch (err) {
                        if (activeTaskIdRef.current === reqTaskId) {
                          setArtError(formatUiError(err, '启动交叉审查失败'));
                        }
                      } finally {
                        if (artActionSeqRef.current === seq) {
                          artBusyRef.current = false;
                          setArtBusy(false);
                        }
                      }
                    }}
                  >
                    交叉审查
                  </Button>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {activeDetail.artifacts.some((a) => a.kind === 'review') && (
                    <Button
                      type="button"
                      size="sm"
                      disabled={artBusy}
                      onClick={async () => {
                        if (artBusyRef.current) return;
                        const reqTaskId = activeTask.id;
                        const seq = ++artActionSeqRef.current;
                        artBusyRef.current = true;
                        setArtBusy(true);
                        setArtError(null);
                        setArtNotice(null);
                        try {
                          await tasksApi.applyCrossReview(reqTaskId);
                          if (activeTaskIdRef.current !== reqTaskId) return;
                          const msg = '已将 .agents/task/review.md 一键发回原执行器修复';
                          setArtNotice(msg);
                          try {
                            await onRefreshDetail();
                          } catch {
                            if (activeTaskIdRef.current === reqTaskId) {
                              setArtNotice(`${msg}，但刷新详情失败，请稍后刷新`);
                            }
                          }
                        } catch (err) {
                          if (activeTaskIdRef.current === reqTaskId) {
                            setArtError(formatUiError(err, '回传审查意见失败'));
                          }
                        } finally {
                          if (artActionSeqRef.current === seq) {
                            artBusyRef.current = false;
                            setArtBusy(false);
                          }
                        }
                      }}
                    >
                      回传 review.md 修复
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    disabled={artBusy}
                    onClick={async () => {
                      if (artBusyRef.current) return;
                      const reqTaskId = activeTask.id;
                      const reqProjectId = activeTask.projectId;
                      const seq = ++artActionSeqRef.current;
                      artBusyRef.current = true;
                      setArtBusy(true);
                      setArtError(null);
                      try {
                        const preview = await projectsApi.previewSyncRules(reqProjectId);
                        if (activeTaskIdRef.current !== reqTaskId) return;
                        setRulesSyncDiff({ files: preview.files });
                      } catch (err) {
                        if (activeTaskIdRef.current === reqTaskId) {
                          setArtError(formatUiError(err, '无法读取 AGENTS.md 预览同步'));
                        }
                      } finally {
                        if (artActionSeqRef.current === seq) {
                          artBusyRef.current = false;
                          setArtBusy(false);
                        }
                      }
                    }}
                  >
                    同步 AGENTS.md
                  </Button>
                </div>
              </div>

              {rulesSyncDiff && (
                <div className="cc-card" style={{ padding: 10, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 6, borderColor: 'var(--blueborder)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                    <strong style={{ fontSize: 12, color: 'var(--ink)' }}>AGENTS.md → CLAUDE.md Diff 预览</strong>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      onClick={() => setRulesSyncExpanded((v) => !v)}
                    >
                      {rulesSyncExpanded ? '收起预览' : '展开全文'}
                    </button>
                  </div>
                  {rulesSyncDiff.files.map((f) => (
                    <div key={f.targetFile} style={{ minWidth: 0 }}>
                      <div className="mono" style={{ fontSize: 11, color: 'var(--blue)' }}>
                        {f.targetFile} ({f.changed ? '有变更' : '已一致'})
                      </div>
                      {f.unifiedDiff && (
                        <pre
                          className="cc-code-block"
                          style={{
                            maxHeight: rulesSyncExpanded ? 460 : 120,
                            overflow: 'auto',
                            margin: '4px 0 0',
                            fontSize: 10.5,
                          }}
                        >
                          {f.unifiedDiff}
                        </pre>
                      )}
                    </div>
                  ))}
                  {(() => {
                    const hasAnyChange = rulesSyncDiff.files.some((f) => f.changed);
                    return (
                      <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end', alignItems: 'center' }}>
                        <Button type="button" size="sm" onClick={() => setRulesSyncDiff(null)}>
                          取消
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="primary"
                          loading={artBusy}
                          loadingLabel="写入中…"
                          disabled={artBusy || !hasAnyChange}
                          onClick={async () => {
                            if (artBusyRef.current) return;
                            const reqTaskId = activeTask.id;
                            const reqProjectId = activeTask.projectId;
                            const seq = ++artActionSeqRef.current;
                            artBusyRef.current = true;
                            setArtBusy(true);
                            setArtError(null);
                            setArtNotice(null);
                            try {
                              await projectsApi.applySyncRules(reqProjectId);
                              if (activeTaskIdRef.current !== reqTaskId) return;
                              setRulesSyncDiff(null);
                              setArtNotice('已确认并同步 AGENTS.md → CLAUDE.md');
                            } catch (err) {
                              if (activeTaskIdRef.current === reqTaskId) {
                                setArtError(formatUiError(err, '应用同步失败'));
                              }
                            } finally {
                              if (artActionSeqRef.current === seq) {
                                artBusyRef.current = false;
                                setArtBusy(false);
                              }
                            }
                          }}
                        >
                          {hasAnyChange ? '确认写入' : '已一致，无需写入'}
                        </Button>
                      </div>
                    );
                  })()}
                </div>
              )}

              {(() => {
                const otherArtifacts = activeDetail.artifacts.filter(
                  (a) => a.kind !== 'image' && a.kind !== 'ledger',
                );
                if (otherArtifacts.length === 0) {
                  return <div style={{ fontSize: 12, color: 'var(--dim)' }}>暂无其他文件产物。</div>;
                }
                return otherArtifacts.map((art) => (
                  <div key={art.id} className="cc-card" style={{ padding: '8px 10px', display: 'grid', gap: 4 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                      <strong style={{ fontSize: 12.5, color: 'var(--ink)' }}>{art.title}</strong>
                      <Badge>{art.kind}</Badge>
                    </div>
                    {art.filePath && (
                      <button
                        type="button"
                        className="cc-md-file-chip mono"
                        onClick={() => {
                          onTabChange('files');
                          if (isMobileTouch) {
                            setMobileFileView('detail');
                          } else if (!dockWide) {
                            setTreeOpen(false);
                          }
                          void loadFile(art.filePath!);
                        }}
                      >
                        <FileTextIcon size={11} /> {art.filePath}
                      </button>
                    )}
                  </div>
                ));
              })()}
            </div>
          ) : (
            <div style={{ fontSize: 12.5, color: 'var(--dim)', padding: 12 }}>
              选择或创建云端任务后，此处将展示设计图产物、交叉审查报告（review.md）与规范同步工具。
            </div>
          )}
        </div>
      ) : activeTab === 'subtasks' ? (
        <div className="cc-dock-scroll">
          {activeTask ? (
            <div style={{ display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {onOpenPlanApproval && (
                  <Button type="button" size="sm" variant="primary" onClick={onOpenPlanApproval}>
                    {activeTask.status === 'plan_review' ? '确认经理计划' : '查看执行计划'}
                  </Button>
                )}
                {onOpenTimeline && (
                  <Button type="button" size="sm" onClick={onOpenTimeline}>
                    时间线 / 监督者
                  </Button>
                )}
              </div>

              {parentTask && (
                <div className="cc-card" style={{ padding: 10, display: 'grid', gap: 4 }}>
                  <span style={{ fontSize: 11, color: 'var(--dim)' }}>父编排任务</span>
                  <button
                    type="button"
                    className="cc-nav-item"
                    onClick={() => onSelectTask(parentTask.id)}
                  >
                    <HarnessBadge kind={parentTask.harness} />
                    <span style={{ flex: 1 }}>{parentTask.title}</span>
                  </button>
                </div>
              )}

              <div style={{ display: 'grid', gap: 6 }}>
                <strong style={{ fontSize: 12.5, color: 'var(--ink)' }}>
                  协同子任务 ({childTasks.length})
                </strong>
                {childTasks.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--dim)' }}>
                    当前任务为单执行器会话，无派生子任务。可通过「+ 新建任务 → 团队模板」启动 5 角色协同编排。
                  </div>
                ) : (
                  childTasks.map((sub) => (
                    <button
                      key={sub.id}
                      type="button"
                      className="cc-card v3-subtask-card-btn"
                      style={{
                        padding: '8px 10px',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        textAlign: 'left',
                      }}
                      onClick={() => onSelectTask(sub.id)}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0 }}>
                          <HarnessBadge kind={sub.harness} />
                          {sub.role && <Badge tone="purple">{sub.role}</Badge>}
                          <span style={{ fontSize: 12.5, color: 'var(--ink)', overflowWrap: 'anywhere' }}>{sub.title}</span>
                        </div>
                        <span className="mono" style={{ fontSize: 11, color: 'var(--quiet)', overflowWrap: 'anywhere' }}>
                          {sub.status} · {sub.model}
                        </span>
                      </div>
                      <span style={{ color: 'var(--blue)', fontSize: 12, flexShrink: 0, whiteSpace: 'nowrap' }}>进入 →</span>
                    </button>
                  ))
                )}
              </div>
            </div>
          ) : (
            <div style={{ fontSize: 12.5, color: 'var(--dim)', padding: 12 }}>
              仅云端协同任务包含子任务与执行计划。
            </div>
          )}
        </div>
      ) : activeTab === 'details' ? (
        <div className="cc-dock-scroll">
          <div style={{ display: 'grid', gap: 12 }}>
            <div className="cc-card" style={{ padding: 12, display: 'grid', gap: 6 }}>
              <strong style={{ fontSize: 12.5, color: 'var(--ink)' }}>会话上下文</strong>
              {target.kind === 'task' ? (
                <div style={{ display: 'grid', gap: 4, fontSize: 12 }}>
                  <div><span style={{ color: 'var(--dim)' }}>任务 ID：</span><span className="mono">{target.task.id}</span></div>
                  <div>
                    <span style={{ color: 'var(--dim)' }}>执行器：</span>
                    <span className="mono">{target.task.harness} / {target.task.model}</span>
                    {target.task.effort ? (
                      <span style={{ color: 'var(--dim)' }}>
                        {' · '}{EFFORT_LABELS[target.task.effort] ?? target.task.effort}
                      </span>
                    ) : null}
                  </div>
                  <div><span style={{ color: 'var(--dim)' }}>分支：</span><span className="mono">{target.task.branchName || '(排队中)'} → {target.task.baseBranch}</span></div>
                  <div><span style={{ color: 'var(--dim)' }}>模式：</span><span>{INSPECTOR_MODE_LABELS[target.task.mode] ?? target.task.mode}</span></div>
                  <div><span style={{ color: 'var(--dim)' }}>权限档位：</span><span>{INSPECTOR_PERMISSION_LABELS[target.task.permissionLevel] ?? target.task.permissionLevel}</span></div>
                  <div><span style={{ color: 'var(--dim)' }}>工作目录：</span><span className="mono" style={{ wordBreak: 'break-all' }}>{target.task.worktreePath || target.project?.repoPath || '-'}</span></div>
                  <div style={{ marginTop: 6 }}>
                    <a
                      className="cc-btn cc-btn-sm"
                      download={`task-${target.task.id}.md`}
                      href={`/api/tasks/${encodeURIComponent(target.task.id)}/export.md`}
                      style={{ textDecoration: 'none' }}
                    >
                      导出会话 Markdown
                    </a>
                  </div>
                </div>
              ) : target.kind === 'external' ? (
                <div style={{ display: 'grid', gap: 4, fontSize: 12 }}>
                  <div><span style={{ color: 'var(--dim)' }}>来源平台：</span><HarnessBadge kind={target.session.harness} /></div>
                  <div><span style={{ color: 'var(--dim)' }}>外部会话 ID：</span><span className="mono" style={{ wordBreak: 'break-all' }}>{target.session.externalId}</span></div>
                  <div><span style={{ color: 'var(--dim)' }}>本地目录：</span><span className="mono" style={{ wordBreak: 'break-all' }}>{target.session.cwd || '-'}</span></div>
                  <div><span style={{ color: 'var(--dim)' }}>关联项目：</span><span className="mono">{target.project?.name || '未绑定'}</span></div>
                </div>
              ) : (
                <div style={{ display: 'grid', gap: 4, fontSize: 12 }}>
                  <div><span style={{ color: 'var(--dim)' }}>当前项目：</span><strong>{target.project?.name || '未选择'}</strong></div>
                  <div><span style={{ color: 'var(--dim)' }}>仓库路径：</span><span className="mono" style={{ wordBreak: 'break-all' }}>{target.project?.repoPath || '-'}</span></div>
                </div>
              )}
            </div>

            {targetHost && (
              <div className="cc-card" style={{ padding: 12, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '4px 8px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                    <StatusDot status={targetHost.online ? 'online' : 'offline'} />
                    <strong style={{ fontSize: 12.5, color: 'var(--ink)', overflowWrap: 'anywhere' }}>{targetHost.name}</strong>
                  </div>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>
                    {targetHost.os}/{targetHost.arch} · v{targetHost.version}
                  </span>
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                  <span style={{ whiteSpace: 'nowrap' }}>根目录：</span>
                  <span className="mono">{targetHost.cloneRoot || '未设置'}</span>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                  {(targetHost.clis ?? [])
                    .filter((c) => c.installed)
                    .map((cli) => {
                      const shortVer = formatCliVersionShort(cli.version);
                      return (
                      <span
                        key={cli.kind}
                        title={cli.version || undefined}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                          padding: '2px 6px',
                          borderRadius: 6,
                          background: 'var(--well)',
                          border: '1px solid var(--hair)',
                          fontSize: 11,
                          maxWidth: '100%',
                        }}
                      >
                        <HarnessBadge kind={cli.kind} />
                        {shortVer && (
                          <span className="mono" style={{ color: 'var(--dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {shortVer}
                          </span>
                        )}
                      </span>
                      );
                    })}
                </div>
              </div>
            )}

            {target.kind === 'task' && (
              <div className="cc-card" style={{ padding: 12, display: 'grid', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <strong style={{ fontSize: 12.5, color: 'var(--ink)' }}>
                    检查点与回退 ({checkpoints.length})
                  </strong>
                  <button
                    type="button"
                    className="cc-mini-btn"
                    onClick={() => {
                      onTabChange('diff');
                      setRewindOpen(true);
                    }}
                  >
                    <RewindIcon size={11} /> 管理回退
                  </button>
                </div>
                {checkpoints.length === 0 ? (
                  <div style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                    暂无回合快照，可在 Diff 面板「Git → 检查点」中手动打点。
                  </div>
                ) : (
                  <div style={{ display: 'grid', gap: 5 }}>
                    {[...checkpoints]
                      .reverse()
                      .slice(0, 3)
                      .map((ck) => (
                        <div
                          key={ck.id}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            fontSize: 11.5,
                          }}
                        >
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
                            <span className="mono" style={{ fontWeight: 600, marginRight: 6 }}>
                              #{ck.turnSeq}
                            </span>
                            {ck.label || '回合快照'}
                          </span>
                          <span className="mono" style={{ flexShrink: 0, fontSize: 11 }}>
                            <span style={{ color: 'var(--green)' }}>+{ck.additions}</span>{' '}
                            <span style={{ color: 'var(--red)' }}>-{ck.deletions}</span>
                          </span>
                        </div>
                      ))}
                  </div>
                )}
              </div>
            )}

            {activeDetail && activeDetail.switches.length > 0 && (
              <div className="cc-card" style={{ padding: 12, display: 'grid', gap: 6 }}>
                <strong style={{ fontSize: 12.5, color: 'var(--ink)' }}>执行器切换记录</strong>
                {activeDetail.switches.map((sw) => (
                  <div key={sw.id} style={{ fontSize: 12, color: 'var(--text)' }}>
                    {sw.fromHarness} → <strong>{sw.toHarness}</strong>（{sw.reason}）
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : null}

      {/* Persistent Terminal Pane: stays mounted across tab switches once opened */}
      {terminalMounted && (
        <div
          className="cc-dock-terminal-pane"
          style={{ display: activeTab === 'terminal' ? 'flex' : 'none' }}
        >
          <TerminalView
            ws={ws}
            hosts={hosts}
            selectedHostId={targetHost?.id ?? selectedHostId}
            theme={theme}
            themePreset={themePreset}
            onSelectHost={onSelectHost}
            cwd={terminalCwd}
            cwdLabel={terminalCwdLabel}
            pendingCommand={pendingTerminalCommand}
            onConsumePendingCommand={onConsumePendingTerminalCommand}
            onQuoteSelection={onQuoteTerminalOutput}
            compact
          />
        </div>
      )}

      {pendingDraftSwitch && draftRange && draftCommentBody.trim() && (() => {
        const modalNode = (
          <div
            ref={draftGuardBackdropRef}
            role="dialog"
            aria-modal="true"
            aria-label="未保存的行内批注草稿"
            className="v3-modal-backdrop v3-confirm-modal-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget && !diffActionBusy) cancelPendingDraftSwitch();
            }}
          >
            <div
              ref={draftGuardCardRef}
              tabIndex={-1}
              className="v3-modal-card v3-confirm-modal-card v3-diff-draft-guard-card"
            >
              <div className="v3-modal-head">
                <strong style={{ fontSize: 14, color: 'var(--ink)' }}>未保存的行内批注草稿</strong>
                <button
                  type="button"
                  className="v3-modal-close-btn"
                  aria-label="关闭草稿提示框"
                  title="继续编辑 (Esc)"
                  disabled={diffActionBusy}
                  onClick={cancelPendingDraftSwitch}
                >
                  <CloseIcon size={15} />
                </button>
              </div>
              <div className="v3-confirm-modal-body">
                <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.55, color: 'var(--ink)' }}>
                  当前在 <code className="mono">{draftRange.filePath}:{formatDiffDraftRangeLabel(draftRange)}</code> 输入的行内批注尚未保存，即将切换至{' '}
                  <code className="mono">{pendingDraftSwitch.nextRange.filePath}:{formatDiffDraftRangeLabel(pendingDraftSwitch.nextRange)}</code>
                  。请选择保存批注或丢弃草稿后切换：
                </p>
                <div className="cc-diff-draft-preview mono">{draftCommentBody.trim()}</div>
              </div>
              <div className="v3-confirm-modal-foot cc-diff-draft-guard-foot">
                <Button type="button" size="sm" variant="ghost" disabled={diffActionBusy} onClick={cancelPendingDraftSwitch}>
                  继续编辑
                </Button>
                <div className="cc-diff-draft-guard-foot-right">
                  <Button type="button" size="sm" variant="danger" disabled={diffActionBusy} onClick={discardDraftAndSwitchPending}>
                    丢弃草稿并切换
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    loading={diffActionBusy}
                    loadingLabel="保存中…"
                    disabled={diffActionBusy}
                    onClick={() => void saveDraftAndSwitchPending()}
                  >
                    保存批注并切换
                  </Button>
                </div>
              </div>
            </div>
          </div>
        );
        return typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode;
      })()}
    </aside>
  );
}
