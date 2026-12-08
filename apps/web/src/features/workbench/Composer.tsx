import {
  PERMISSION_LEVELS,
  type ApprovalDecisionKind,
  type HarnessKind,
  type PermissionLevel,
  type WorktreeMode,
} from '@cc-agent/protocol';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import { Button } from '../../components/ui/primitives';
import {
  projectsApi,
  skillsApi,
  tasksApi,
  type ComposerChipItem,
  type FileSearchMatch,
  type HostItem,
  type SkillCatalogItem,
  type StoredHarnessCatalogItem,
  type TaskDetailResponse,
  type TaskItem,
  type ThreadQueueItem,
} from '../../lib/api';
import {
  EFFORT_LABELS,
  formatModelOptionLabel,
  resolveHarnessModels,
} from '../../lib/modelCatalog';

export const PASTE_ATTACHMENT_BYTE_THRESHOLD = 32 * 1024;
const STASH_PREFIX = 'cc_stash_v3:';

export interface ComposerAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  dataBase64: string;
  previewUrl?: string;
}

export interface ThreadStashPayload {
  prompt: string;
  chips: ComposerChipItem[];
  savedAt: number;
}

const HARNESS_DISPLAY: Record<HarnessKind, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  droid: 'Factory Droid',
  antigravity: 'Antigravity',
  pty: 'Terminal',
};

const PERM_LABELS: Record<PermissionLevel, string> = {
  auto_in_worktree: '● worktree 自动',
  approve_writes: '● 写操作需审批',
  read_only: '● 只读模式',
  full_auto: '● 完全放开',
};

const BUILTIN_PROMPT_TEMPLATES: Record<string, string> = {
  '/review': '请审查当前工作区的全部改动，按 P0/P1/P2 严重级别列出潜在缺陷、边界情况与修改建议：',
  '/test': '请运行当前项目的完整测试与类型检查，定位并修复所有失败项，最后汇报测试结果：',
  '/plan': '请先调研相关代码并给出分步实施计划（含修改文件清单与验收步骤），确认后再动手修改：',
};

interface WorkbenchSlashAction {
  trigger: string;
  name: string;
  description: string;
  source: 'workbench';
  action: 'diff' | 'handoff' | 'clear';
}

const WORKBENCH_SLASH_ACTIONS: ReadonlyArray<WorkbenchSlashAction> = [
  {
    trigger: '/diff',
    name: 'diff',
    description: '打开右侧/全屏 Code Review Diff',
    source: 'workbench',
    action: 'diff',
  },
  {
    trigger: '/handoff',
    name: 'handoff',
    description: '打开同 worktree 执行器切换与交接面板',
    source: 'workbench',
    action: 'handoff',
  },
  {
    trigger: '/clear',
    name: 'clear',
    description: '清空当前输入框、引用 Chips 与待发附件',
    source: 'workbench',
    action: 'clear',
  },
];

type CombinedSlashEntry =
  | (SkillCatalogItem & { action?: undefined })
  | WorkbenchSlashAction;

interface AtMentionItem {
  id: string;
  kind: 'file' | 'thread';
  label: string;
  value: string;
  sublabel?: string;
}

export function getUtf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function shouldConvertPasteToAttachment(text: string): boolean {
  return getUtf8ByteLength(text) >= PASTE_ATTACHMENT_BYTE_THRESHOLD;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function textToAttachment(text: string): ComposerAttachment {
  const bytes = new TextEncoder().encode(text);
  const kb = (bytes.byteLength / 1024).toFixed(1);
  return {
    id: `paste-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: `pasted-text-${kb}KB.txt`,
    mimeType: 'text/plain',
    size: bytes.byteLength,
    dataBase64: bytesToBase64(bytes),
  };
}

export function saveThreadStash(
  threadKey: string,
  payload: { prompt: string; chips: ComposerChipItem[] },
): void {
  if (!threadKey) return;
  try {
    const clean: ThreadStashPayload = {
      prompt: payload.prompt,
      chips: payload.chips,
      savedAt: Date.now(),
    };
    localStorage.setItem(`${STASH_PREFIX}${threadKey}`, JSON.stringify(clean));
  } catch {
    // ignore storage quota errors
  }
}

export function loadThreadStash(threadKey: string): ThreadStashPayload | null {
  if (!threadKey) return null;
  try {
    const raw = localStorage.getItem(`${STASH_PREFIX}${threadKey}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ThreadStashPayload>;
    if (typeof parsed.prompt !== 'string' && !Array.isArray(parsed.chips)) return null;
    return {
      prompt: typeof parsed.prompt === 'string' ? parsed.prompt : '',
      chips: Array.isArray(parsed.chips) ? parsed.chips : [],
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function clearThreadStash(threadKey: string): void {
  if (!threadKey) return;
  try {
    localStorage.removeItem(`${STASH_PREFIX}${threadKey}`);
  } catch {
    // ignore
  }
}

export function resolveSubmitDispatchMode(params: {
  composerMode: 'task' | 'external' | 'new';
  isRunning: boolean;
  isModEnter: boolean;
  pendingCrossHarness: boolean;
}): 'auto' | 'queue' | 'steer' {
  if (params.composerMode !== 'task' || params.pendingCrossHarness || !params.isRunning) {
    return 'auto';
  }
  return params.isModEnter ? 'steer' : 'queue';
}

function formatShortBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function fileToAttachment(file: File): Promise<ComposerAttachment> {
  const buf = await file.arrayBuffer();
  const dataBase64 = bytesToBase64(new Uint8Array(buf));
  const mimeType = file.type || 'application/octet-stream';
  const isImg = mimeType.toLowerCase().startsWith('image/');
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: file.name || (isImg ? `pasted-${Date.now()}.png` : 'attachment'),
    mimeType,
    size: file.size,
    dataBase64,
    previewUrl: isImg ? `data:${mimeType};base64,${dataBase64}` : undefined,
  };
}

function skillSourceLabel(source: string): string {
  if (source === 'project_skill') return '项目';
  if (source === 'global_skill') return '全局';
  if (source === 'workbench') return '工作台';
  return '内置';
}

export interface ComposerProps {
  composerMode: 'task' | 'external' | 'new';
  threadKey: string;
  activeTask: TaskItem | null;
  activeTaskPriorHarnesses: HarnessKind[];
  activeHost: HostItem | null;
  activeProjectId: string | null;
  modelCatalogs: StoredHarnessCatalogItem[];
  modelsRefreshing?: boolean;
  onRefreshModels?: (hostId?: string | null, harness?: HarnessKind) => Promise<void>;
  currentHarness: HarnessKind;
  currentModel: string;
  currentEffort: string;
  currentPerm: PermissionLevel;
  draftMode: WorktreeMode;
  onChangeDraftHarness: (next: HarnessKind, defaultModel: string, defaultEffort: string) => void;
  onChangeModel: (nextModel: string, nextEffort?: string) => void;
  onChangeEffort: (nextEffort: string) => void;
  onChangePerm: (nextPerm: PermissionLevel) => void;
  onChangeDraftMode: (nextMode: WorktreeMode) => void;
  prompt: string;
  onChangePrompt: (next: string | ((prev: string) => string)) => void;
  chips: ComposerChipItem[];
  onChangeChips: (next: ComposerChipItem[] | ((prev: ComposerChipItem[]) => ComposerChipItem[])) => void;
  attachments: ComposerAttachment[];
  onChangeAttachments: (
    next: ComposerAttachment[] | ((prev: ComposerAttachment[]) => ComposerAttachment[]),
  ) => void;
  queueItems: ThreadQueueItem[];
  onDeleteQueueItem: (itemId: string) => Promise<void>;
  onPromoteQueueItem: (itemId: string) => Promise<void>;
  onResumeQueue: () => Promise<void>;
  pendingApprovals?: TaskDetailResponse['approvals'];
  onDecideApproval?: (id: string, decision: ApprovalDecisionKind, note?: string) => Promise<void>;
  onJumpToBlock?: (blockId: string) => void;
  workspaceFiles: string[];
  recentTasks: TaskItem[];
  busy: boolean;
  canCreateNew: boolean;
  onSubmit: (opts: {
    dispatchMode: 'auto' | 'queue' | 'steer';
    targetHarness?: HarnessKind;
    targetModel?: string;
    targetEffort?: string;
  }) => Promise<void>;
  onImmediateSwitchHarness: (
    targetHarness: HarnessKind,
    targetModel: string,
    targetEffort: string,
  ) => Promise<void>;
  onInterrupt: () => Promise<void>;
  onOpenDiff: () => void;
  onOpenSwitchStrip: () => void;
  onZoomImage: (src: string, alt?: string) => void;
  onError: (msg: string | null) => void;
  onNotice: (msg: string | null) => void;
}

export function Composer({
  composerMode,
  threadKey,
  activeTask,
  activeTaskPriorHarnesses,
  activeHost,
  activeProjectId,
  modelCatalogs,
  modelsRefreshing = false,
  onRefreshModels,
  currentHarness,
  currentModel,
  currentEffort,
  currentPerm,
  draftMode,
  onChangeDraftHarness,
  onChangeModel,
  onChangeEffort,
  onChangePerm,
  onChangeDraftMode,
  prompt,
  onChangePrompt,
  chips,
  onChangeChips,
  attachments,
  onChangeAttachments,
  queueItems,
  onDeleteQueueItem,
  onPromoteQueueItem,
  onResumeQueue,
  pendingApprovals = [],
  onDecideApproval,
  onJumpToBlock,
  workspaceFiles,
  recentTasks,
  busy,
  canCreateNew,
  onSubmit,
  onImmediateSwitchHarness,
  onInterrupt,
  onOpenDiff,
  onOpenSwitchStrip,
  onZoomImage,
  onError,
  onNotice,
}: ComposerProps) {
  const [compactLongText, setCompactLongText] = useState(false);
  const [approvalBusyId, setApprovalBusyId] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [popoverIdx, setPopoverIdx] = useState(0);
  const [skills, setSkills] = useState<SkillCatalogItem[]>([]);
  const [skillsRefreshing, setSkillsRefreshing] = useState(false);
  const [remoteFileHits, setRemoteFileHits] = useState<FileSearchMatch[] | null>(null);
  const [stashedDraft, setStashedDraft] = useState<ThreadStashPayload | null>(() =>
    loadThreadStash(threadKey),
  );

  // Mid-thread cross-harness switch preview state (task mode only)
  const [pendingHarness, setPendingHarness] = useState<HarnessKind | null>(null);
  const [pendingModel, setPendingModel] = useState('');
  const [pendingEffort, setPendingEffort] = useState('');

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const isRunning = composerMode === 'task' && activeTask?.status === 'running';
  const pendingCrossHarness = Boolean(
    composerMode === 'task' && activeTask && pendingHarness && pendingHarness !== activeTask.harness,
  );
  const effectiveHarness: HarnessKind = pendingCrossHarness && pendingHarness ? pendingHarness : currentHarness;
  const effectiveModel = pendingCrossHarness ? pendingModel : currentModel;
  const effectiveEffort = pendingCrossHarness ? pendingEffort : currentEffort;

  // Reset cross-harness staging & reload stash pill on thread switch
  useEffect(() => {
    setPendingHarness(null);
    setPendingModel('');
    setPendingEffort('');
    setStashedDraft(loadThreadStash(threadKey));
    setCompactLongText(false);
  }, [threadKey, activeTask?.id, activeTask?.harness]);

  // Fetch dynamic local skills for current host + project
  useEffect(() => {
    let cancelled = false;
    skillsApi
      .list({ hostId: activeHost?.id ?? null, projectId: activeProjectId })
      .then((res) => {
        if (!cancelled && Array.isArray(res.items)) {
          setSkills(res.items);
        }
      })
      .catch(() => {
        // fallback cleanly to built-in workbench actions
      });
    return () => {
      cancelled = true;
    };
  }, [activeHost?.id, activeProjectId]);

  async function handleRefreshSkills() {
    setSkillsRefreshing(true);
    try {
      const res = await skillsApi.refresh({
        hostId: activeHost?.id ?? null,
        projectId: activeProjectId,
        harness: effectiveHarness,
      });
      if (Array.isArray(res.items)) {
        setSkills(res.items);
      }
      onNotice(`已刷新 ${res.items?.length ?? 0} 项本地 Skills`);
    } catch (err) {
      onError(err instanceof Error ? err.message : '刷新本地 Skills 失败');
    } finally {
      setSkillsRefreshing(false);
    }
  }

  // Auto-resize composer textarea cleanly
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (compactLongText) {
      el.style.height = '38px';
      return;
    }
    el.style.height = 'auto';
    const nextH = Math.min(200, Math.max(64, el.scrollHeight));
    el.style.height = `${nextH}px`;
  }, [prompt, compactLongText]);

  const resolvedModelCatalog = useMemo(
    () => resolveHarnessModels(modelCatalogs, activeHost?.id, effectiveHarness, effectiveModel),
    [modelCatalogs, activeHost?.id, effectiveHarness, effectiveModel],
  );

  const supportedEfforts = useMemo(() => {
    const list = resolvedModelCatalog.effortsForModel(effectiveModel);
    return effectiveEffort && !list.includes(effectiveEffort)
      ? [effectiveEffort, ...list]
      : list;
  }, [resolvedModelCatalog, effectiveModel, effectiveEffort]);

  const supportedPermModes = useMemo<PermissionLevel[]>(() => {
    const cli = activeHost?.clis?.find((c) => c.kind === effectiveHarness);
    const caps = cli?.capabilities?.permissionModes;
    const base: PermissionLevel[] =
      Array.isArray(caps) && caps.length > 0 ? [...caps] : [...PERMISSION_LEVELS];
    return base.includes(currentPerm) ? base : [currentPerm, ...base];
  }, [activeHost, effectiveHarness, currentPerm]);

  // Dynamic `/` Slash Skills + Workbench Commands Popover
  const slashMatches = useMemo<CombinedSlashEntry[]>(() => {
    if (!prompt.startsWith('/') || prompt.includes('\n') || prompt.includes(' ')) return [];
    const q = prompt.toLowerCase();
    const byTrigger = new Map<string, CombinedSlashEntry>();
    for (const s of skills) {
      const trig = s.trigger.startsWith('/') ? s.trigger : `/${s.trigger}`;
      byTrigger.set(trig.toLowerCase(), { ...s, trigger: trig });
    }
    for (const w of WORKBENCH_SLASH_ACTIONS) {
      byTrigger.set(w.trigger.toLowerCase(), w);
    }
    const all = Array.from(byTrigger.values());
    return all
      .filter(
        (item) =>
          item.trigger.toLowerCase().startsWith(q) ||
          item.name.toLowerCase().includes(q.slice(1)),
      )
      .slice(0, 12);
  }, [prompt, skills]);

  // Detect active `@query` token at caret/end
  const atToken = useMemo(() => {
    if (slashMatches.length > 0) return null;
    const m = prompt.match(/(?:^|\s)@([^\s`]*)$/);
    if (!m) return null;
    return { rawToken: `@${m[1]}`, query: m[1] };
  }, [prompt, slashMatches.length]);

  // Debounced live `@` file search against Cloud/Host
  useEffect(() => {
    if (!atToken) {
      setRemoteFileHits(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      const req =
        composerMode === 'task' && activeTask
          ? tasksApi.searchFiles(activeTask.id, atToken.query, 16)
          : activeProjectId
            ? projectsApi.searchFiles(activeProjectId, atToken.query, 16)
            : null;
      if (!req) return;
      req
        .then((res) => {
          if (!cancelled && Array.isArray(res.items)) {
            setRemoteFileHits(res.items);
          }
        })
        .catch(() => {
          // keep local fallback
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [atToken?.query, composerMode, activeTask?.id, activeProjectId]);

  const atItems = useMemo<AtMentionItem[]>(() => {
    if (!atToken) return [];
    const qLow = atToken.query.toLowerCase();
    const filePaths =
      remoteFileHits && remoteFileHits.length > 0
        ? remoteFileHits.map((m) => m.path)
        : workspaceFiles.filter((p) => !qLow || p.toLowerCase().includes(qLow));

    const items: AtMentionItem[] = [];
    const seen = new Set<string>();
    for (const p of filePaths.slice(0, 10)) {
      if (seen.has(p)) continue;
      seen.add(p);
      const base = p.slice(p.lastIndexOf('/') + 1) || p;
      items.push({
        id: `file:${p}`,
        kind: 'file',
        label: base,
        value: p,
        sublabel: p,
      });
    }

    const threadHits = recentTasks
      .filter((t) => {
        if (activeTask && t.id === activeTask.id) return false;
        if (!qLow) return true;
        return t.title.toLowerCase().includes(qLow) || t.id.toLowerCase().includes(qLow);
      })
      .slice(0, 4);

    for (const t of threadHits) {
      items.push({
        id: `thread:${t.id}`,
        kind: 'thread',
        label: t.title.slice(0, 32),
        value: t.id,
        sublabel: `${HARNESS_DISPLAY[t.harness] ?? t.harness} · ${t.id}`,
      });
    }
    return items;
  }, [atToken, remoteFileHits, workspaceFiles, recentTasks, activeTask]);

  useEffect(() => {
    setPopoverIdx(0);
  }, [slashMatches.length, atToken?.query, atItems.length]);

  function addChipUnique(chip: ComposerChipItem) {
    onChangeChips((prev) => {
      if (prev.some((c) => c.kind === chip.kind && c.value === chip.value)) {
        return prev;
      }
      return [...prev, chip].slice(0, 12);
    });
  }

  function applySlashEntry(entry: CombinedSlashEntry) {
    if (entry.source === 'workbench') {
      if (entry.action === 'clear') {
        onChangePrompt('');
        onChangeChips([]);
        onChangeAttachments([]);
        setCompactLongText(false);
      } else if (entry.action === 'diff') {
        onChangePrompt('');
        onOpenDiff();
      } else if (entry.action === 'handoff') {
        onChangePrompt('');
        onOpenSwitchStrip();
      }
      return;
    }
    const builtinTpl =
      entry.source === 'builtin' ? BUILTIN_PROMPT_TEMPLATES[entry.trigger.toLowerCase()] : undefined;
    if (builtinTpl) {
      onChangePrompt(builtinTpl);
    } else {
      onChangePrompt(`${entry.trigger} `);
    }
    textareaRef.current?.focus();
  }

  function applyAtMention(item: AtMentionItem) {
    if (!atToken) return;
    addChipUnique({
      id: `chip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind: item.kind,
      label: item.label,
      value: item.value,
    });
    onChangePrompt((prev) => {
      const idx = prev.lastIndexOf(atToken.rawToken);
      if (idx === -1) return prev;
      return `${prev.slice(0, idx)}${prev.slice(idx + atToken.rawToken.length)}`.replace(/\s+$/, '')
        ? `${prev.slice(0, idx).replace(/\s+$/, '')} `
        : '';
    });
    textareaRef.current?.focus();
  }

  async function addFilesToComposer(files: File[]) {
    if (files.length === 0) return;
    onError(null);
    const added: ComposerAttachment[] = [];
    for (const f of files.slice(0, 8)) {
      if (f.size > 10 * 1024 * 1024) {
        onError(`文件 ${f.name} 超过 10MB 限制`);
        continue;
      }
      added.push(await fileToAttachment(f));
    }
    if (added.length > 0) {
      onChangeAttachments((prev) => [...prev, ...added].slice(0, 8));
    }
  }

  async function handleAttachFile(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    await addFilesToComposer(files);
    e.target.value = '';
  }

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageFiles: File[] = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) imageFiles.push(f);
      }
    }
    if (imageFiles.length > 0) {
      const plainText = e.clipboardData.getData('text/plain');
      if (!plainText) {
        e.preventDefault();
      }
      void addFilesToComposer(imageFiles);
      return;
    }

    const plainText = e.clipboardData?.getData('text/plain') ?? '';
    if (plainText && shouldConvertPasteToAttachment(plainText)) {
      e.preventDefault();
      const att = textToAttachment(plainText);
      onChangeAttachments((prev) => [...prev, att].slice(0, 8));
      onNotice(`超长文本（${formatShortBytes(att.size)} ≥ 32 KiB）已自动转为附件 ${att.name}`);
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragOver(false);
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length > 0) {
      void addFilesToComposer(files);
    }
  }

  function toggleDraftStash() {
    const hasCurrent = Boolean(prompt.trim() || chips.length > 0);
    if (hasCurrent) {
      saveThreadStash(threadKey, { prompt, chips });
      setStashedDraft(loadThreadStash(threadKey));
      onChangePrompt('');
      onChangeChips([]);
      setCompactLongText(false);
      onNotice('当前草稿已暂存（按 ⌘S 或点击暂存条随时恢复）');
    } else if (stashedDraft) {
      onChangePrompt(stashedDraft.prompt);
      onChangeChips(stashedDraft.chips);
      clearThreadStash(threadKey);
      setStashedDraft(null);
      onNotice('已恢复暂存草稿');
      textareaRef.current?.focus();
    }
  }

  async function recallQueueItemToEditor(item: ThreadQueueItem) {
    onChangePrompt(item.prompt);
    if (Array.isArray(item.chips) && item.chips.length > 0) {
      onChangeChips(item.chips);
    }
    await onDeleteQueueItem(item.id);
    textareaRef.current?.focus();
  }

  async function dispatchSubmit(explicitMode?: 'auto' | 'queue' | 'steer') {
    const dispatchMode =
      explicitMode ??
      resolveSubmitDispatchMode({
        composerMode,
        isRunning,
        isModEnter: false,
        pendingCrossHarness,
      });

    await onSubmit({
      dispatchMode,
      ...(pendingCrossHarness && pendingHarness
        ? {
            targetHarness: pendingHarness,
            targetModel: pendingModel || undefined,
            targetEffort: pendingEffort || undefined,
          }
        : {}),
    });

    if (pendingCrossHarness) {
      setPendingHarness(null);
      setPendingModel('');
      setPendingEffort('');
    }
  }

  function handleComposerKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    const mod = e.metaKey || e.ctrlKey;

    // Cmd+S / Ctrl+S draft stash / restore
    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      toggleDraftStash();
      return;
    }

    // Alt+ArrowUp (⌥↑) on empty input recalls latest queued follow-up back into editor
    if (e.altKey && e.key === 'ArrowUp' && !prompt.trim() && queueItems.length > 0) {
      e.preventDefault();
      const latest = queueItems[queueItems.length - 1];
      if (latest) {
        void recallQueueItemToEditor(latest);
      }
      return;
    }

    // Popover navigation: `/` Skills
    if (slashMatches.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setPopoverIdx((i) => (i + 1) % slashMatches.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setPopoverIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        applySlashEntry(slashMatches[popoverIdx] ?? slashMatches[0]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        onChangePrompt('');
        return;
      }
    }

    // Popover navigation: `@` files / threads
    if (atItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setPopoverIdx((i) => (i + 1) % atItems.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setPopoverIdx((i) => (i - 1 + atItems.length) % atItems.length);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        applyAtMention(atItems[popoverIdx] ?? atItems[0]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setRemoteFileHits(null);
        return;
      }
    }

    const isModEnter = mod && e.key === 'Enter';
    const isPlainEnter = e.key === 'Enter' && !e.shiftKey && !mod && !e.nativeEvent.isComposing;
    if (isPlainEnter || isModEnter) {
      e.preventDefault();
      const dispatchMode = resolveSubmitDispatchMode({
        composerMode,
        isRunning,
        isModEnter,
        pendingCrossHarness,
      });
      void dispatchSubmit(dispatchMode);
    }
  }

  function handleSelectHarness(next: HarnessKind) {
    const nextCat = resolveHarnessModels(modelCatalogs, activeHost?.id, next);
    if (composerMode === 'new') {
      onChangeDraftHarness(next, nextCat.defaultModel, nextCat.defaultEffort);
      return;
    }
    if (composerMode === 'task' && activeTask) {
      if (next === activeTask.harness) {
        setPendingHarness(null);
        setPendingModel('');
        setPendingEffort('');
      } else {
        setPendingHarness(next);
        setPendingModel(nextCat.defaultModel);
        setPendingEffort(nextCat.defaultEffort);
      }
    }
  }

  const hasPausedQueue = queueItems.some((item) => item.status === 'paused');
  const promptLineCount = useMemo(() => (prompt ? prompt.split('\n').length : 0), [prompt]);
  const isLongPrompt = prompt.length >= 1200 || promptLineCount >= 25;
  const isDeltaReturn = Boolean(
    pendingCrossHarness && pendingHarness && activeTaskPriorHarnesses.includes(pendingHarness),
  );

  return (
    <div
      className={`cc-ide-composer ${dragOver ? 'drag-over' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
    >
      {/* Floating Dynamic `/` Skills & Commands Popover */}
      {slashMatches.length > 0 && (
        <div className="cc-composer-popover" role="listbox" aria-label="斜杠命令与本地 Skills">
          <div className="cc-popover-head v3-popover-head-bar">
            <span>斜杠命令与本地 Skills ({slashMatches.length}) · Enter / Tab 确认</span>
            <button
              type="button"
              className="cc-mini-btn"
              disabled={skillsRefreshing}
              onMouseDown={(e) => {
                e.preventDefault();
                void handleRefreshSkills();
              }}
            >
              {skillsRefreshing ? '扫描中…' : '↻ 刷新 Skills'}
            </button>
          </div>
          {slashMatches.map((item, idx) => (
            <button
              key={`${item.source}:${item.trigger}`}
              type="button"
              className={`cc-popover-row ${idx === popoverIdx ? 'active' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                applySlashEntry(item);
              }}
            >
              <span className="v3-popover-left">
                <span className="mono" style={{ color: 'var(--blue)', fontWeight: 600 }}>
                  {item.trigger}
                </span>
                <span className={`v3-skill-src-tag src-${item.source}`}>
                  {skillSourceLabel(item.source)}
                </span>
              </span>
              <span className="v3-popover-desc">{item.description}</span>
            </button>
          ))}
        </div>
      )}

      {/* Floating Live `@` Workspace Files & Recent Threads Popover */}
      {atToken && atItems.length > 0 && (
        <div className="cc-composer-popover" role="listbox" aria-label="检索工作区文件与会话">
          <div className="cc-popover-head">
            @ 引用文件与会话 ({atItems.length}) · Enter / Tab 插入 Chip
          </div>
          {atItems.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              className={`cc-popover-row ${idx === popoverIdx ? 'active' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                applyAtMention(item);
              }}
            >
              <span className="v3-popover-left">
                <span className="v3-skill-src-tag">{item.kind === 'file' ? '文件' : '会话'}</span>
                <span className="mono" style={{ color: 'var(--ink)' }}>
                  {item.kind === 'file' ? item.value : item.label}
                </span>
              </span>
              {item.kind === 'thread' && item.sublabel && (
                <span className="v3-popover-desc mono">{item.sublabel}</span>
              )}
            </button>
          ))}
        </div>
      )}

      {/* Pending Approval Quick-Action Strip above Composer (Stage 3) */}
      {composerMode === 'task' && pendingApprovals.length > 0 && (
        <div
          className="v3-pending-approval-bar v3-security-surface"
          data-security-surface="true"
          role="region"
          aria-label="待审批快捷条"
        >
          <span className="v3-pending-approval-text" title={pendingApprovals[0].title}>
            ⚠ 待审批 ({pendingApprovals.length})：{pendingApprovals[0].title}
          </span>
          <div className="v3-pending-approval-actions">
            {onDecideApproval && (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  disabled={approvalBusyId === pendingApprovals[0].id}
                  onClick={async () => {
                    const ap = pendingApprovals[0];
                    setApprovalBusyId(ap.id);
                    try {
                      await onDecideApproval(ap.id, 'allow_once');
                    } finally {
                      setApprovalBusyId(null);
                    }
                  }}
                >
                  允许本次
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="danger"
                  disabled={approvalBusyId === pendingApprovals[0].id}
                  onClick={async () => {
                    const ap = pendingApprovals[0];
                    setApprovalBusyId(ap.id);
                    try {
                      await onDecideApproval(ap.id, 'deny');
                    } finally {
                      setApprovalBusyId(null);
                    }
                  }}
                >
                  拒绝
                </Button>
              </>
            )}
            {onJumpToBlock && (
              <button
                type="button"
                className="cc-mini-btn"
                onClick={() => onJumpToBlock(`ap-${pendingApprovals[0].id}`)}
              >
                定位
              </button>
            )}
          </div>
        </div>
      )}

      {/* Follow-up Queue Tray above Composer (M3 Section 3.3) */}
      {composerMode === 'task' && queueItems.length > 0 && (
        <div className={`v3-queue-tray ${hasPausedQueue ? 'is-paused' : ''}`} aria-label="后续指令排队队列">
          <div className="v3-queue-head">
            <span className="v3-queue-title">
              {hasPausedQueue
                ? `⏸ 队列已暂停（共 ${queueItems.length} 条 · 前序回合出错/中断保护）`
                : `待发送队列 · ${queueItems.length} 条（当前回合结束后自动按序下发 · ⌥↑ 召回编辑）`}
            </span>
            {hasPausedQueue && (
              <button
                type="button"
                className="cc-mini-btn v3-queue-resume-btn"
                disabled={busy}
                onClick={() => void onResumeQueue()}
              >
                ▶ 继续发送
              </button>
            )}
          </div>
          <div className="v3-queue-list">
            {queueItems.map((item, idx) => (
              <div key={item.id} className="v3-queue-row">
                <span className="v3-queue-idx mono">#{idx + 1}</span>
                <span className="v3-queue-text" title={item.prompt}>
                  {item.prompt}
                </span>
                {Array.isArray(item.chips) && item.chips.length > 0 && (
                  <span className="v3-queue-chips mono">+{item.chips.length} 引用</span>
                )}
                <div className="v3-queue-actions">
                  <button
                    type="button"
                    className="cc-mini-btn"
                    title="召回至输入框编辑（快捷键 ⌥↑）"
                    onClick={() => void recallQueueItemToEditor(item)}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="cc-mini-btn v3-steer-mini-btn"
                    disabled={busy}
                    title="立即插队作为 Steer 纠偏指令发送"
                    onClick={() => void onPromoteQueueItem(item.id)}
                  >
                    ⚡ 插队 Steer
                  </button>
                  <button
                    type="button"
                    className="cc-mini-btn"
                    title="移除该排队指令"
                    onClick={() => void onDeleteQueueItem(item.id)}
                  >
                    ×
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Mid-Thread Cross-Harness Portable Handoff Preview Strip (M3 Section 3.4) */}
      {pendingCrossHarness && pendingHarness && activeTask && (
        <div className="v3-handoff-strip" role="status">
          <span className="v3-handoff-text">
            ⇄ 下条指令将通过 <strong>16k 动态预算 Portable Handoff</strong>
            {isDeltaReturn ? '（增量回切 · delta_since_target_last_seen）' : ''} 切换至{' '}
            <strong className="mono">{HARNESS_DISPLAY[pendingHarness] ?? pendingHarness}</strong>
            {pendingModel ? <span className="mono"> ({pendingModel})</span> : null}
          </span>
          <div className="v3-handoff-actions">
            <button
              type="button"
              className="cc-mini-btn"
              disabled={busy}
              onClick={async () => {
                await onImmediateSwitchHarness(
                  pendingHarness,
                  pendingModel || resolvedModelCatalog.defaultModel,
                  pendingEffort || resolvedModelCatalog.defaultEffort,
                );
                setPendingHarness(null);
              }}
            >
              立即无指令切换
            </button>
            <button
              type="button"
              className="cc-mini-btn"
              onClick={() => {
                setPendingHarness(null);
                setPendingModel('');
                setPendingEffort('');
              }}
            >
              恢复原引擎
            </button>
          </div>
        </div>
      )}

      {/* Stashed Draft Indicator Pill (`Cmd+S` restore) */}
      {stashedDraft && !prompt.trim() && chips.length === 0 && (
        <div className="v3-stash-pill">
          <span className="v3-stash-label">
            📦 已暂存草稿（{stashedDraft.prompt.slice(0, 40)}
            {stashedDraft.prompt.length > 40 ? '…' : ''}
            {stashedDraft.chips.length > 0 ? ` · ${stashedDraft.chips.length} 引用` : ''}）
          </span>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className="cc-mini-btn" onClick={toggleDraftStash}>
              恢复 (⌘S)
            </button>
            <button
              type="button"
              className="cc-mini-btn"
              onClick={() => {
                clearThreadStash(threadKey);
                setStashedDraft(null);
              }}
            >
              丢弃
            </button>
          </div>
        </div>
      )}

      {/* Structured Context Chips Strip (`@file`, `@会话`, `❝ 引用`, `↩ 回复`, `/skill`) */}
      {chips.length > 0 && (
        <div className="v3-chip-strip" aria-label="已附加结构化上下文引用">
          {chips.map((chip) => {
            const jumpBlockId =
              (chip.kind === 'quote' || chip.kind === 'reply') && chip.id.includes('::')
                ? chip.id.split('::')[1]
                : undefined;
            const icon =
              chip.kind === 'file'
                ? '@'
                : chip.kind === 'folder'
                  ? '📁'
                  : chip.kind === 'thread'
                    ? '◈'
                    : chip.kind === 'skill'
                      ? '/'
                      : chip.kind === 'review_comment'
                        ? '✎'
                        : chip.kind === 'reply'
                          ? '↩'
                          : '❝';
            return (
              <span
                key={chip.id}
                className={`v3-ctx-chip kind-${chip.kind}`}
                title={jumpBlockId ? `${chip.value || chip.label}\n（点击跳回原消息）` : chip.value || chip.label}
              >
                {jumpBlockId && onJumpToBlock ? (
                  <button
                    type="button"
                    className="v3-ctx-chip-jump"
                    onClick={() => onJumpToBlock(jumpBlockId)}
                  >
                    <span className="v3-ctx-chip-icon">{icon}</span>
                    <span className="v3-ctx-chip-label mono">{chip.label}</span>
                  </button>
                ) : (
                  <>
                    <span className="v3-ctx-chip-icon">{icon}</span>
                    <span className="v3-ctx-chip-label mono">{chip.label}</span>
                  </>
                )}
                <button
                  type="button"
                  className="v3-ctx-chip-remove"
                  aria-label={`移除引用 ${chip.label}`}
                  onClick={() => onChangeChips((prev) => prev.filter((c) => c.id !== chip.id))}
                >
                  ×
                </button>
              </span>
            );
          })}
        </div>
      )}

      {/* Attachment Thumbnail Preview Tray (Images + >=32KiB Auto-Converted Files) */}
      {attachments.length > 0 && (
        <div className="cc-att-tray" aria-label="已附加文件与图片">
          {attachments.map((att) => (
            <div key={att.id} className="cc-att-chip">
              {att.previewUrl ? (
                <button
                  type="button"
                  className="cc-att-thumb-btn"
                  onClick={() => onZoomImage(att.previewUrl!, att.name)}
                  title={`点击预览：${att.name}`}
                >
                  <img src={att.previewUrl} alt={att.name} className="cc-att-thumb" />
                </button>
              ) : (
                <span style={{ fontSize: 14 }}>📎</span>
              )}
              <div className="cc-att-meta">
                <span className="mono cc-att-name" title={att.name}>
                  {att.name}
                </span>
                <span className="mono cc-att-size">{formatShortBytes(att.size)}</span>
              </div>
              <button
                type="button"
                className="cc-att-remove"
                aria-label={`移除 ${att.name}`}
                onClick={() => onChangeAttachments((prev) => prev.filter((x) => x.id !== att.id))}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Long-Text Paste Indicator Bar (< 32 KiB inline drafts) */}
      {isLongPrompt && (
        <div className="cc-longtext-bar">
          <span className="mono">
            📄 长文本草稿 · {promptLineCount} 行 · {prompt.length.toLocaleString()} 字符
          </span>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className="cc-mini-btn"
              onClick={() => setCompactLongText((v) => !v)}
            >
              {compactLongText ? '展开编辑' : '折叠紧凑框'}
            </button>
            <button
              type="button"
              className="cc-mini-btn"
              onClick={() => {
                onChangePrompt('');
                setCompactLongText(false);
              }}
            >
              清空
            </button>
          </div>
        </div>
      )}

      {/* Textarea (ALWAYS first textarea in Workbench DOM!) */}
      <textarea
        ref={textareaRef}
        className={`cc-composer-input ${compactLongText ? 'compact' : ''}`}
        value={prompt}
        onChange={(e) => onChangePrompt(e.target.value)}
        onPaste={handlePaste}
        onKeyDown={handleComposerKeyDown}
        placeholder={
          isRunning && !pendingCrossHarness
            ? `AI 正在运行：⏎ 加入排队队列 · ⌘⏎ 立即 Steer 纠偏 · ⌘S 暂存草稿 · @ 引用文件 · / 调用本地 Skill…`
            : composerMode === 'external'
              ? `向 ${effectiveHarness} 历史会话发送指令（支持 / 本地 Skills、@ 检索文件、Ctrl+V 粘贴截图或超长文本；发送自动 Resume 接管）…`
              : `向 ${effectiveHarness} 发送指令（支持 / 本地 Skills、@ 检索文件与会话、⌘S 暂存草稿、Ctrl+V 粘贴截图/超长文本）…`
        }
      />

      {/* Bottom Control Bar: Harness + Live Model + Effort + Permission + Tools + Queue/Steer/Send */}
      <div className="cc-composer-bar">
        <div className="cc-composer-left">
          {(composerMode === 'new' || composerMode === 'task') && (
            <select
              className={`cc-inline-select ${pendingCrossHarness ? 'v3-select-pending' : ''}`}
              value={effectiveHarness}
              onChange={(e) => handleSelectHarness(e.target.value as HarnessKind)}
              aria-label="选择或切换执行器"
              title={
                composerMode === 'task'
                  ? '中途切换执行器将自动通过 16k 动态预算 Portable Handoff 交接上下文'
                  : '选择执行器'
              }
            >
              <option value="codex">Codex</option>
              <option value="claude">Claude Code</option>
              <option value="droid">Factory Droid</option>
              <option value="antigravity">Antigravity</option>
            </select>
          )}

          {/* Live Model Selector */}
          <div className="cc-model-select-group">
            <select
              className="cc-inline-select mono"
              value={effectiveModel}
              aria-label="切换模型"
              title={
                !resolvedModelCatalog.installed
                  ? `当前宿主机未安装 ${effectiveHarness} CLI`
                  : `来源：${resolvedModelCatalog.source}（共 ${resolvedModelCatalog.models.length} 个模型）`
              }
              disabled={!resolvedModelCatalog.installed && resolvedModelCatalog.models.length === 0}
              onChange={(e) => {
                const nextModel = e.target.value;
                const nextEfforts = resolvedModelCatalog.effortsForModel(nextModel);
                const nextEffort =
                  nextEfforts.length > 0 && !nextEfforts.includes(effectiveEffort)
                    ? resolvedModelCatalog.models.find((x) => x.id === nextModel)?.defaultEffort ||
                      nextEfforts[0]
                    : undefined;
                if (pendingCrossHarness) {
                  setPendingModel(nextModel);
                  if (nextEffort) setPendingEffort(nextEffort);
                } else {
                  onChangeModel(nextModel, nextEffort);
                }
              }}
            >
              {resolvedModelCatalog.models.length === 0 ? (
                <option value="">未安装 {effectiveHarness} CLI</option>
              ) : (
                resolvedModelCatalog.models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {formatModelOptionLabel(m)}
                  </option>
                ))
              )}
            </select>
            {onRefreshModels && (
              <button
                type="button"
                className="cc-mini-btn cc-model-refresh-btn"
                disabled={modelsRefreshing}
                title={`从宿主机实时刷新 ${effectiveHarness} 模型目录`}
                aria-label="刷新实时模型列表"
                onClick={() => void onRefreshModels(activeHost?.id, effectiveHarness)}
              >
                {modelsRefreshing ? '…' : '↻'}
              </button>
            )}
          </div>

          {/* Live Effort Selector */}
          <select
            className="cc-inline-select"
            value={effectiveEffort}
            aria-label="切换推理强度"
            onChange={(e) => {
              const nextEffort = e.target.value;
              if (pendingCrossHarness) {
                setPendingEffort(nextEffort);
              } else {
                onChangeEffort(nextEffort);
              }
            }}
          >
            {supportedEfforts.map((eff) => (
              <option key={eff} value={eff}>
                {EFFORT_LABELS[eff] ?? `推理 · ${eff}`}
              </option>
            ))}
          </select>

          {/* Capability-Driven Permission Selector */}
          <select
            className="cc-inline-select"
            value={currentPerm}
            aria-label="切换权限档位"
            onChange={(e) => onChangePerm(e.target.value as PermissionLevel)}
          >
            {supportedPermModes.map((perm) => (
              <option key={perm} value={perm}>
                {PERM_LABELS[perm] ?? perm}
              </option>
            ))}
          </select>

          {composerMode === 'new' && (
            <select
              className="cc-inline-select"
              value={draftMode}
              onChange={(e) => onChangeDraftMode(e.target.value as WorktreeMode)}
              aria-label="目录模式"
            >
              <option value="worktree">隔离 Worktree</option>
              <option value="main_dir">主目录直写</option>
            </select>
          )}

          {/* Tools: Attach, @, /, Stash */}
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*,.txt,.md,.json,.ts,.tsx,.js,.py,.go,.log,.csv,.pdf"
            multiple
            style={{ display: 'none' }}
            onChange={handleAttachFile}
          />
          <button
            type="button"
            className="cc-mini-btn"
            title="上传截图或文件（也支持 Ctrl+V 粘贴或拖拽，≥32KiB 文本自动转附件）"
            onClick={() => fileInputRef.current?.click()}
          >
            + 附件
          </button>
          <button
            type="button"
            className="cc-mini-btn mono"
            title="插入 @ 实时检索工作区文件与会话"
            onClick={() => {
              onChangePrompt((prev) => (prev && !prev.endsWith(' ') ? `${prev} @` : `${prev}@`));
              textareaRef.current?.focus();
            }}
          >
            @
          </button>
          <button
            type="button"
            className="cc-mini-btn mono"
            title="打开 / 动态本地 Skills 与命令"
            onClick={() => {
              onChangePrompt('/');
              textareaRef.current?.focus();
            }}
          >
            /
          </button>
          <button
            type="button"
            className="cc-mini-btn"
            title="暂存当前草稿或恢复上次暂存（快捷键 ⌘S / Ctrl+S）"
            onClick={toggleDraftStash}
          >
            {prompt.trim() || chips.length > 0 ? '暂存' : stashedDraft ? '恢复草稿' : '暂存'}
          </button>
        </div>

        <div className="cc-composer-right">
          {prompt.length > 0 && !isLongPrompt && (
            <span className="mono" style={{ fontSize: 10.5, color: 'var(--quiet)' }}>
              {prompt.length} 字
            </span>
          )}
          <span className="mono v3-composer-hint">
            {isRunning && !pendingCrossHarness ? '⏎ 排队 · ⌘⏎ Steer · ⇧⏎ 换行' : '⏎ 发送 · ⇧⏎ 换行 · ⌘S 暂存'}
          </span>

          {composerMode === 'task' && isRunning && (
            <Button type="button" size="sm" variant="danger" disabled={busy} onClick={() => void onInterrupt()}>
              中断
            </Button>
          )}

          {composerMode === 'task' && isRunning && !pendingCrossHarness ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={busy || (!prompt.trim() && attachments.length === 0 && chips.length === 0)}
                onClick={() => void dispatchSubmit('queue')}
                title="加入排队队列，当前回合结束后自动按序执行 (Enter)"
              >
                {busy ? '提交中…' : '排队 ⏎'}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={busy || (!prompt.trim() && attachments.length === 0 && chips.length === 0)}
                onClick={() => void dispatchSubmit('steer')}
                title="立即插队纠偏（支持原生 activeSteer 或自动中断续聊回退）(⌘⏎)"
              >
                ⚡ Steer ⌘⏎
              </Button>
            </>
          ) : composerMode === 'task' ? (
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => void dispatchSubmit('auto')}
            >
              {busy ? '发送中…' : pendingCrossHarness ? '交接并发送' : '发送'}
            </Button>
          ) : composerMode === 'external' ? (
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => void dispatchSubmit('auto')}
            >
              {busy ? '唤醒续聊中…' : '发送'}
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={busy || !canCreateNew}
              onClick={() => void dispatchSubmit('auto')}
            >
              {busy ? '创建中…' : '创建并发送'}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
