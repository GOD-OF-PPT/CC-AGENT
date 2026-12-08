import type {
  ApprovalDecisionKind,
  CanonicalToolEventPayload,
  HarnessKind,
  PermissionLevel,
  WorktreeMode,
} from '@cc-agent/protocol';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import { MarkdownContent } from '../../components/ui/MarkdownContent';
import { Badge, Banner, Button, HarnessBadge, StatusDot } from '../../components/ui/primitives';
import {
  externalApi,
  tasksApi,
  type ExternalPreviewMessage,
  type ExternalSessionItem,
  type ExternalSessionPreviewResponse,
  type HostItem,
  type ProjectItem,
  type StoredHarnessCatalogItem,
  type TaskDetailResponse,
  type TaskItem,
} from '../../lib/api';
import {
  EFFORT_LABELS,
  EMERGENCY_BASELINES,
  formatModelOptionLabel,
  isLegacyBootstrapNoise,
  normalizeLiveToolEvent,
  resolveHarnessModels,
  TOOL_CATEGORY_META,
} from '../../lib/modelCatalog';
import {
  clearThreadDraft,
  loadThreadDraft,
  saveThreadDraft,
  type CloudWSClient,
  type WsPhaseSnapshot,
} from '../../lib/ws';
import { ApprovalCard } from '../approvals/ApprovalSheet';
import { matchExternalToProject, type WorkbenchSelection } from './sessionGrouping';
import {
  WorkspaceInspectorDock,
  type InspectorTab,
  type InspectorTarget,
} from './WorkspaceInspectorDock';

const SLASH_COMMANDS: ReadonlyArray<{
  cmd: string;
  label: string;
  desc: string;
  action: 'prompt' | 'diff' | 'handoff' | 'clear';
  template?: string;
}> = [
  {
    cmd: '/review',
    label: '/review',
    desc: '审查当前仓库改动并输出问题清单',
    action: 'prompt',
    template: '请审查当前工作区的全部改动，按 P0/P1/P2 严重级别列出潜在缺陷、边界情况与修改建议：',
  },
  {
    cmd: '/test',
    label: '/test',
    desc: '运行测试套件并修复失败用例',
    action: 'prompt',
    template: '请运行当前项目的完整测试与类型检查，定位并修复所有失败项，最后汇报测试结果：',
  },
  {
    cmd: '/plan',
    label: '/plan',
    desc: '先输出结构化技术方案再执行',
    action: 'prompt',
    template: '请先调研相关代码并给出分步实施计划（含修改文件清单与验收步骤），确认后再动手修改：',
  },
  {
    cmd: '/diff',
    label: '/diff',
    desc: '打开右侧/全屏 Code Review Diff',
    action: 'diff',
  },
  {
    cmd: '/handoff',
    label: '/handoff',
    desc: '切换执行器并写入 handoff.md',
    action: 'handoff',
  },
  {
    cmd: '/clear',
    label: '/clear',
    desc: '清空当前输入框与待发附件',
    action: 'clear',
  },
];

const QUICK_PROMPTS = [
  '梳理当前项目的整体目录架构、核心入口与构建脚本',
  '检查当前仓库的未提交改动与潜在问题，给出改进建议',
  '运行当前项目的测试套件，分析并修复存在的错误',
];

interface ComposerAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  dataBase64: string;
  previewUrl?: string;
}

interface SavedEventAttachment {
  name?: string;
  mimeType?: string;
  dataUrl?: string;
}

export interface TakeoverSubmitOptions {
  initialPrompt?: string;
  model?: string;
  effort?: string;
  permissionLevel?: PermissionLevel;
  attachments?: Array<{ name: string; mimeType: string; dataBase64: string }>;
}

interface WorkbenchPageProps {
  selection: WorkbenchSelection;
  detail: TaskDetailResponse | null;
  hosts: HostItem[];
  projects: ProjectItem[];
  tasks: TaskItem[];
  externalSessions: ExternalSessionItem[];
  modelCatalogs?: StoredHarnessCatalogItem[];
  modelsRefreshing?: boolean;
  selectedHostId: string | null;
  ws: CloudWSClient | null;
  wsSnapshot?: WsPhaseSnapshot;
  onForceReconnectWs?: () => void;
  theme: 'dark' | 'light';
  onSelectHost: (hostId: string) => void;
  onRefreshModels?: (hostId?: string | null, harness?: HarnessKind) => Promise<void>;
  onSelectSession: (next: WorkbenchSelection) => void;
  onRefreshWorkspace: () => Promise<void>;
  onRefreshDetail: () => Promise<void>;
  onDecideApproval: (id: string, decision: ApprovalDecisionKind, note?: string) => Promise<void>;
  onTakeoverExternal: (ext: ExternalSessionItem, opts?: TakeoverSubmitOptions) => Promise<void>;
  onTaskCreated: (task: TaskItem) => void;
  onOpenDiffReview: () => void;
  onOpenPlanApproval?: () => void;
  onOpenTimeline?: () => void;
  onOpenNewTask: (projectId?: string | null) => void;
}

function formatShortBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function fileToAttachment(file: File): Promise<ComposerAttachment> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  const dataBase64 = btoa(bin);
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

export function WorkbenchPage({
  selection,
  detail,
  hosts,
  projects,
  tasks,
  externalSessions,
  modelCatalogs = [],
  modelsRefreshing = false,
  selectedHostId,
  ws,
  wsSnapshot,
  onForceReconnectWs,
  theme,
  onSelectHost,
  onRefreshModels,
  onSelectSession,
  onRefreshWorkspace,
  onRefreshDetail,
  onDecideApproval,
  onTakeoverExternal,
  onTaskCreated,
  onOpenDiffReview,
  onOpenPlanApproval,
  onOpenTimeline,
  onOpenNewTask,
}: WorkbenchPageProps) {
  const [prompt, setPrompt] = useState('');
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [compactLongText, setCompactLongText] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('files');
  const [requestedPreviewPath, setRequestedPreviewPath] = useState<string | null>(null);
  const [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
  const [switchOpen, setSwitchOpen] = useState(false);
  const [switchTarget, setSwitchTarget] = useState<HarnessKind>('droid');
  const [busy, setBusy] = useState(false);
  const [settingsNotice, setSettingsNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; alt?: string } | null>(null);
  const [popoverIdx, setPopoverIdx] = useState(0);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const feedEndRef = useRef<HTMLDivElement | null>(null);

  // Inline new-session & external-resume composer controls
  const [draftProjectId, setDraftProjectId] = useState<string>('');
  const [draftHarness, setDraftHarness] = useState<HarnessKind>('codex');
  const [draftModel, setDraftModel] = useState(EMERGENCY_BASELINES.codex.model);
  const [draftEffort, setDraftEffort] = useState(EMERGENCY_BASELINES.codex.effort);
  const [draftMode, setDraftMode] = useState<WorktreeMode>('worktree');
  const [draftPerm, setDraftPerm] = useState<PermissionLevel>('auto_in_worktree');

  const [resumeModel, setResumeModel] = useState(EMERGENCY_BASELINES.codex.model);
  const [resumeEffort, setResumeEffort] = useState(EMERGENCY_BASELINES.codex.effort);
  const [resumePerm, setResumePerm] = useState<PermissionLevel>('auto_in_worktree');

  // External session live preview state
  const [extPreview, setExtPreview] = useState<ExternalSessionPreviewResponse | null>(null);
  const [extLoading, setExtLoading] = useState(false);
  const [extError, setExtError] = useState<string | null>(null);

  const threadDraftKey =
    selection.kind === 'task'
      ? `task:${selection.id}`
      : selection.kind === 'external'
        ? `ext:${selection.id}`
        : `new:${selection.projectId ?? 'default'}`;

  useEffect(() => {
    setPrompt(loadThreadDraft(threadDraftKey));
  }, [threadDraftKey]);

  useEffect(() => {
    saveThreadDraft(threadDraftKey, prompt);
  }, [threadDraftKey, prompt]);

  const selectedExternal = useMemo(
    () =>
      selection.kind === 'external'
        ? externalSessions.find((e) => e.id === selection.id) ?? null
        : null,
    [selection, externalSessions],
  );

  // Sync draftProjectId when selection is 'new' or projects change
  useEffect(() => {
    if (selection.kind === 'new') {
      if (selection.projectId && projects.some((p) => p.id === selection.projectId)) {
        setDraftProjectId(selection.projectId);
      } else if (!draftProjectId || !projects.some((p) => p.id === draftProjectId)) {
        setDraftProjectId(projects[0]?.id ?? '');
      }
    }
  }, [selection, projects, draftProjectId]);

  // Sync external resume model defaults from live catalog (or transcript detectedModel)
  useEffect(() => {
    if (selectedExternal) {
      const resolved = resolveHarnessModels(
        modelCatalogs,
        selectedExternal.hostId,
        selectedExternal.harness,
      );
      setResumeModel(resolved.defaultModel);
      setResumeEffort(resolved.defaultEffort);
    }
  }, [selectedExternal?.id, selectedExternal?.harness, selectedExternal?.hostId]);

  useEffect(() => {
    const detModel = extPreview?.contextMeta?.detectedModel;
    const detEffort = extPreview?.contextMeta?.detectedEffort;
    if (detModel) setResumeModel(detModel);
    if (detEffort) setResumeEffort(detEffort);
  }, [extPreview?.item?.id, extPreview?.contextMeta?.detectedModel, extPreview?.contextMeta?.detectedEffort]);

  // Close Lightbox on Esc
  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setLightbox(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox]);

  const loadExternalPreview = useCallback(async (extId: string) => {
    setExtLoading(true);
    setExtError(null);
    try {
      const res = await externalApi.preview(extId);
      setExtPreview(res);
    } catch (err) {
      setExtError(err instanceof Error ? err.message : '无法加载外部会话记录');
    } finally {
      setExtLoading(false);
    }
  }, []);

  useEffect(() => {
    if (selection.kind !== 'external') {
      setExtPreview(null);
      setExtError(null);
      return;
    }
    setError(null);
    void loadExternalPreview(selection.id);
  }, [selection.kind, selection.kind === 'external' ? selection.id : null, loadExternalPreview]);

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

  const activeTask = selection.kind === 'task' && detail?.task.id === selection.id ? detail.task : null;
  const activeTaskProject = activeTask
    ? projects.find((p) => p.id === activeTask.projectId) ?? null
    : null;

  const activeExternalProject = useMemo(() => {
    if (!selectedExternal) return null;
    if (extPreview?.projectId) {
      const hit = projects.find((p) => p.id === extPreview.projectId);
      if (hit) return hit;
    }
    return matchExternalToProject(selectedExternal, projects).project;
  }, [selectedExternal, extPreview?.projectId, projects]);

  const draftProject = projects.find((p) => p.id === draftProjectId) ?? projects[0] ?? null;

  const inspectorTarget: InspectorTarget = useMemo(() => {
    if (selection.kind === 'task' && detail && activeTask) {
      return { kind: 'task', task: activeTask, detail, project: activeTaskProject };
    }
    if (selection.kind === 'external' && selectedExternal) {
      return {
        kind: 'external',
        session: extPreview?.item ?? selectedExternal,
        project: activeExternalProject,
      };
    }
    return { kind: 'project', project: draftProject };
  }, [
    selection.kind,
    detail,
    activeTask,
    activeTaskProject,
    selectedExternal,
    extPreview?.item,
    activeExternalProject,
    draftProject,
  ]);

  const handleFilesLoaded = useCallback((paths: string[]) => {
    setWorkspaceFiles(paths);
  }, []);

  const handleOpenFileFromChat = useCallback((filePath: string) => {
    setInspectorOpen(true);
    setInspectorTab('files');
    setRequestedPreviewPath(filePath);
  }, []);

  const handleZoomImage = useCallback((src: string, alt?: string) => {
    setLightbox({ src, alt });
  }, []);

  // Slash & @-File Mention Autocomplete detection
  const slashMatches = useMemo(() => {
    if (!prompt.startsWith('/') || prompt.includes('\n') || prompt.includes(' ')) return [];
    const q = prompt.toLowerCase();
    return SLASH_COMMANDS.filter((c) => c.cmd.startsWith(q));
  }, [prompt]);

  const atMatch = useMemo(() => {
    if (slashMatches.length > 0) return null;
    const m = prompt.match(/(?:^|\s)@([^\s`]*)$/);
    if (!m) return null;
    const query = m[1].toLowerCase();
    const hits = workspaceFiles
      .filter((p) => !query || p.toLowerCase().includes(query))
      .slice(0, 8);
    return { rawToken: `@${m[1]}`, query: m[1], hits };
  }, [prompt, slashMatches.length, workspaceFiles]);

  useEffect(() => {
    setPopoverIdx(0);
  }, [slashMatches.length, atMatch?.query]);

  function applySlashCommand(cmd: (typeof SLASH_COMMANDS)[number]) {
    if (cmd.action === 'clear') {
      setPrompt('');
      setAttachments([]);
      setCompactLongText(false);
    } else if (cmd.action === 'diff') {
      setPrompt('');
      if (activeTask) {
        onOpenDiffReview();
      } else {
        setInspectorOpen(true);
        setInspectorTab('diff');
      }
    } else if (cmd.action === 'handoff') {
      setPrompt('');
      if (activeTask) setSwitchOpen(true);
    } else if (cmd.template) {
      setPrompt(cmd.template);
      textareaRef.current?.focus();
    }
  }

  function applyAtFile(filePath: string) {
    if (!atMatch) return;
    setPrompt((prev) => {
      const idx = prev.lastIndexOf(atMatch.rawToken);
      if (idx === -1) return prev;
      return `${prev.slice(0, idx)}\`${filePath}\` `;
    });
    textareaRef.current?.focus();
  }

  async function addFilesToComposer(files: File[]) {
    if (files.length === 0) return;
    setError(null);
    const added: ComposerAttachment[] = [];
    for (const f of files.slice(0, 8)) {
      if (f.size > 10 * 1024 * 1024) {
        setError(`文件 ${f.name} 超过 10MB 限制`);
        continue;
      }
      added.push(await fileToAttachment(f));
    }
    if (added.length > 0) {
      setAttachments((prev) => [...prev, ...added].slice(0, 8));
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

  function stripAttachmentsForApi() {
    return attachments.length > 0
      ? attachments.map(({ name, mimeType, dataBase64 }) => ({ name, mimeType, dataBase64 }))
      : undefined;
  }

  async function handleLiveTaskSettingPatch(patch: {
    model?: string;
    effort?: string;
    permissionLevel?: PermissionLevel;
  }) {
    if (!activeTask) return;
    setError(null);
    try {
      await tasksApi.updateSettings(activeTask.id, patch);
      const label = patch.model
        ? `模型已切换为 ${patch.model}`
        : patch.effort
          ? `推理强度已切换为 ${patch.effort}`
          : `权限档位已更新为 ${patch.permissionLevel}`;
      setSettingsNotice(label);
      window.setTimeout(() => setSettingsNotice(null), 2600);
      await onRefreshDetail();
      await onRefreshWorkspace();
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新会话配置失败');
    }
  }

  async function handleSendTaskMessage() {
    if (!activeTask) return;
    if (!prompt.trim() && attachments.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      await tasksApi.sendMessage(
        activeTask.id,
        prompt.trim() || '请查看附件图片/文件',
        stripAttachmentsForApi(),
      );
      setPrompt('');
      clearThreadDraft(threadDraftKey);
      setAttachments([]);
      setCompactLongText(false);
      await onRefreshDetail();
    } catch (err) {
      setError(err instanceof Error ? err.message : '发送指令失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleResumeExternalWithPrompt() {
    if (!selectedExternal) return;
    setBusy(true);
    setError(null);
    try {
      await onTakeoverExternal(extPreview?.item ?? selectedExternal, {
        initialPrompt: prompt.trim() || undefined,
        model: resumeModel,
        effort: resumeEffort,
        permissionLevel: resumePerm,
        attachments: stripAttachmentsForApi(),
      });
      setPrompt('');
      clearThreadDraft(threadDraftKey);
      setAttachments([]);
      setCompactLongText(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : '原生续聊启动失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateInlineSession() {
    const pid = draftProject?.id;
    if (!pid) {
      setError('请先选择或登记一个本地项目目录。');
      return;
    }
    const text = prompt.trim();
    if (!text && attachments.length === 0) {
      setError('请先输入指令或粘贴截图。');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = await tasksApi.create({
        projectId: pid,
        title: (text || attachments[0]?.name || '新编码任务').slice(0, 56),
        description: text || '请查看附件图片/文件',
        mode: draftMode,
        harness: draftHarness,
        model: draftModel,
        effort: draftEffort,
        permissionLevel: draftPerm,
      });
      if (attachments.length > 0) {
        await tasksApi
          .sendMessage(created.id, text || '请查看附件图片/文件', stripAttachmentsForApi())
          .catch(() => {});
      }
      setPrompt('');
      clearThreadDraft(threadDraftKey);
      setAttachments([]);
      setCompactLongText(false);
      onTaskCreated(created);
      await onRefreshWorkspace();
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建任务失败');
    } finally {
      setBusy(false);
    }
  }

  function handleComposerKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // Keyboard navigation inside slash / @-file popovers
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
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        applySlashCommand(slashMatches[popoverIdx] ?? slashMatches[0]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setPrompt('');
        return;
      }
    } else if (atMatch && atMatch.hits.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setPopoverIdx((i) => (i + 1) % atMatch.hits.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setPopoverIdx((i) => (i - 1 + atMatch.hits.length) % atMatch.hits.length);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        applyAtFile(atMatch.hits[popoverIdx] ?? atMatch.hits[0]);
        return;
      }
    }

    const isEnterSubmit =
      e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing;
    const isModEnterSubmit = (e.metaKey || e.ctrlKey) && e.key === 'Enter';
    if (isEnterSubmit || isModEnterSubmit) {
      e.preventDefault();
      if (selection.kind === 'task' && activeTask) {
        void handleSendTaskMessage();
      } else if (selection.kind === 'external' && selectedExternal) {
        void handleResumeExternalWithPrompt();
      } else {
        void handleCreateInlineSession();
      }
    }
  }

  async function handleInterrupt() {
    if (!activeTask) return;
    setBusy(true);
    try {
      await tasksApi.interrupt(activeTask.id);
      await onRefreshDetail();
    } finally {
      setBusy(false);
    }
  }

  // Group contiguous task delta events and pair tool_call + tool_result into structured capsules
  const taskMessages = useMemo(() => {
    if (!detail || selection.kind !== 'task') return [];
    const out: Array<{
      id: string;
      role: string;
      text: string;
      kind: string;
      attachments?: SavedEventAttachment[];
      toolMeta?: CanonicalToolEventPayload;
    }> = [];
    const toolIndexByCallId = new Map<string, number>();

    for (const ev of detail.events) {
      const p = (ev.payload ?? {}) as Record<string, unknown>;
      if (ev.eventType === 'message') {
        const role = p.role === 'user' ? 'user' : 'assistant';
        const text = String(p.text ?? '');
        const evAtts = Array.isArray(p.attachments)
          ? (p.attachments as SavedEventAttachment[])
          : undefined;
        const last = out[out.length - 1];
        if (
          role === 'assistant' &&
          p.delta &&
          last &&
          last.role === 'assistant' &&
          last.kind === 'message'
        ) {
          last.text += text;
        } else {
          out.push({ id: ev.id, role, text, kind: 'message', attachments: evAtts });
        }
      } else if (ev.eventType === 'reasoning') {
        const text = String(p.text ?? '');
        const last = out[out.length - 1];
        if (last && last.kind === 'reasoning') {
          last.text += text;
        } else {
          out.push({ id: ev.id, role: 'assistant', text, kind: 'reasoning' });
        }
      } else if (ev.eventType === 'tool_call' || ev.eventType === 'tool_result') {
        const norm = normalizeLiveToolEvent(ev.eventType, p);
        if (!norm) continue;
        if (norm.callId && toolIndexByCallId.has(norm.callId)) {
          const idx = toolIndexByCallId.get(norm.callId)!;
          const existing = out[idx];
          if (existing?.toolMeta) {
            existing.toolMeta = {
              ...existing.toolMeta,
              ...norm,
              command: norm.command || existing.toolMeta.command,
              filePath: norm.filePath || existing.toolMeta.filePath,
              outputPreview: norm.outputPreview || existing.toolMeta.outputPreview,
              isError: Boolean(norm.isError || existing.toolMeta.isError),
            };
            existing.text = existing.toolMeta.summary;
            continue;
          }
        }
        const nextIdx = out.length;
        out.push({
          id: ev.id,
          role: 'tool',
          text: norm.summary,
          kind: 'tool',
          toolMeta: norm,
        });
        if (norm.callId) {
          toolIndexByCallId.set(norm.callId, nextIdx);
        }
      } else if (ev.eventType === 'error') {
        const errMsg =
          typeof p.message === 'string' && p.message.trim()
            ? p.message
            : typeof p.error === 'string' && p.error.trim()
              ? p.error
              : JSON.stringify(p);
        out.push({ id: ev.id, role: 'system', text: errMsg, kind: 'error' });
      }
    }
    return out;
  }, [detail, selection.kind]);

  // Imported local history preserved above resumed turns after external takeover (filtered free of bootstrap noise)
  const importedHistory = useMemo<ExternalPreviewMessage[]>(() => {
    if (!activeTask?.sourceRef) return [];
    const raw = (activeTask.sourceRef as Record<string, unknown>).importedMessages;
    if (!Array.isArray(raw)) return [];
    return (raw as ExternalPreviewMessage[]).filter((m) => !isLegacyBootstrapNoise(m));
  }, [activeTask?.sourceRef]);

  const cleanExternalMessages = useMemo<ExternalPreviewMessage[]>(() => {
    if (!extPreview?.messages) return [];
    return extPreview.messages.filter((m) => !isLegacyBootstrapNoise(m));
  }, [extPreview?.messages]);

  const activeHost =
    hosts.find(
      (h) =>
        h.id ===
        (activeTask?.hostId ?? selectedExternal?.hostId ?? draftProject?.hostId ?? selectedHostId),
    ) ??
    hosts.find((h) => !h.revokedAt) ??
    null;

  // Derived active composer parameters across all 3 modes
  const composerMode: 'task' | 'external' | 'new' =
    selection.kind === 'task' && activeTask && detail
      ? 'task'
      : selection.kind === 'external' && selectedExternal
        ? 'external'
        : 'new';

  const currentHarness: HarnessKind =
    composerMode === 'task' && activeTask
      ? activeTask.harness
      : composerMode === 'external' && selectedExternal
        ? selectedExternal.harness
        : draftHarness;

  const currentModel =
    composerMode === 'task' && activeTask
      ? activeTask.model
      : composerMode === 'external'
        ? resumeModel
        : draftModel;

  const currentEffort =
    composerMode === 'task' && activeTask
      ? activeTask.effort || 'high'
      : composerMode === 'external'
        ? resumeEffort
        : draftEffort;

  const currentPerm: PermissionLevel =
    composerMode === 'task' && activeTask
      ? activeTask.permissionLevel
      : composerMode === 'external'
        ? resumePerm
        : draftPerm;

  const resolvedModelCatalog = useMemo(
    () => resolveHarnessModels(modelCatalogs, activeHost?.id, currentHarness, currentModel),
    [modelCatalogs, activeHost?.id, currentHarness, currentModel],
  );

  const supportedEfforts = useMemo(() => {
    const list = resolvedModelCatalog.effortsForModel(currentModel);
    return currentEffort && !list.includes(currentEffort) ? [currentEffort, ...list] : list;
  }, [resolvedModelCatalog, currentModel, currentEffort]);

  // Keep draftModel aligned when live catalogs arrive for the first time
  useEffect(() => {
    if (composerMode === 'new' && resolvedModelCatalog.models.length > 0) {
      if (!resolvedModelCatalog.models.some((m) => m.id === draftModel)) {
        setDraftModel(resolvedModelCatalog.defaultModel);
        setDraftEffort(resolvedModelCatalog.defaultEffort);
      }
    }
  }, [composerMode, resolvedModelCatalog.defaultModel, resolvedModelCatalog.defaultEffort, resolvedModelCatalog.models.length]);

  const promptLineCount = useMemo(() => (prompt ? prompt.split('\n').length : 0), [prompt]);
  const isLongPrompt = prompt.length >= 1200 || promptLineCount >= 25;

  function renderToolCapsule(key: string, meta: CanonicalToolEventPayload | undefined, fallbackText: string) {
    const cat = TOOL_CATEGORY_META[meta?.category ?? 'other'] ?? TOOL_CATEGORY_META.other;
    const summary = meta?.summary || fallbackText || meta?.toolName || '工具执行';
    const hasDetails = Boolean(meta?.command || meta?.filePath || meta?.outputPreview || (!meta && fallbackText));
    return (
      <details key={key} className={`cc-tool-capsule ${meta?.isError ? 'is-error' : ''}`}>
        <summary className="cc-tool-capsule-head">
          <span className="cc-tool-cat">
            {cat.icon} {cat.label}
          </span>
          <span className="cc-tool-summary mono">{summary}</span>
          {meta?.isError && <span className="cc-tool-err-tag">失败</span>}
        </summary>
        {hasDetails && (
          <div className="cc-tool-capsule-body">
            {meta?.command && (
              <div className="cc-tool-row">
                <span className="cc-tool-row-label">命令</span>
                <code className="mono">{meta.command}</code>
              </div>
            )}
            {meta?.filePath && (
              <div className="cc-tool-row">
                <span className="cc-tool-row-label">文件</span>
                <button
                  type="button"
                  className="cc-md-file-chip mono"
                  onClick={() => handleOpenFileFromChat(meta.filePath!)}
                >
                  {meta.filePath}
                </button>
              </div>
            )}
            {(meta?.outputPreview || (!meta && fallbackText)) && (
              <pre className="mono">{meta?.outputPreview || fallbackText}</pre>
            )}
          </div>
        )}
      </details>
    );
  }

  function renderExternalMsgCard(m: ExternalPreviewMessage, idx: number, harnessLabel: string) {
    if (isLegacyBootstrapNoise(m)) {
      return null;
    }
    if (m.role === 'tool') {
      return renderToolCapsule(`extm-${idx}-tool`, m.toolMeta, m.text);
    }
    return (
      <article key={`extm-${idx}-${m.role}`} className={`cc-msg ${m.role === 'user' ? 'user' : 'assistant'}`}>
        <div className="cc-msg-role">
          <span>{m.role === 'user' ? '用户' : harnessLabel.toUpperCase()}</span>
          {m.timestamp && (
            <span className="mono" style={{ opacity: 0.6 }}>
              {new Date(m.timestamp).toLocaleTimeString('zh-CN', {
                hour: '2-digit',
                minute: '2-digit',
                hour12: false,
              })}
            </span>
          )}
        </div>
        {m.text && (
          <MarkdownContent
            text={m.text}
            onOpenFilePath={handleOpenFileFromChat}
            onZoomImage={handleZoomImage}
          />
        )}
        {Array.isArray(m.images) && m.images.length > 0 && (
          <div className="cc-msg-images">
            {m.images.map((img, ii) => (
              <button
                key={ii}
                type="button"
                className="cc-msg-img-card"
                onClick={() => handleZoomImage(img.dataUrl, `历史图片 #${ii + 1}`)}
                title="点击放大查看图片"
              >
                <img src={img.dataUrl} alt={`历史图片 ${ii + 1}`} />
              </button>
            ))}
          </div>
        )}
      </article>
    );
  }

  return (
    <div className={`cc-ide-workspace ${inspectorOpen ? '' : 'dock-collapsed'}`}>
      {/* CENTER COLUMN: Unified Session Header + Rich Markdown Feed + Full Bottom Composer */}
      <section className="cc-center-pane">
        {composerMode === 'task' && activeTask && detail ? (
          <>
            <header className="cc-session-bar">
              <div className="cc-session-bar-left">
                <HarnessBadge kind={activeTask.harness} />
                <h1 className="cc-session-title" title={activeTask.title}>
                  {activeTask.title}
                </h1>
                <Badge
                  tone={
                    activeTask.status === 'waiting_approval'
                      ? 'amber'
                      : activeTask.status === 'running'
                        ? 'blue'
                        : activeTask.status === 'completed'
                          ? 'green'
                          : activeTask.status === 'failed'
                            ? 'red'
                            : 'default'
                  }
                >
                  {activeTask.status}
                </Badge>
              </div>
              <div className="cc-session-bar-right">
                {(activeTask.worktreePath || activeTaskProject?.repoPath) && (
                  <button
                    type="button"
                    className="cc-path-pill mono"
                    title="点击在右侧文件预览中打开此目录"
                    onClick={() => {
                      setInspectorOpen(true);
                      setInspectorTab('files');
                    }}
                  >
                    📁 {activeTaskProject?.name || activeTask.worktreePath}
                  </button>
                )}
                {onOpenPlanApproval && (activeTask.status === 'plan_review' || activeTask.teamTemplateId) && (
                  <Button
                    type="button"
                    size="sm"
                    variant={activeTask.status === 'plan_review' ? 'primary' : 'default'}
                    onClick={onOpenPlanApproval}
                  >
                    {activeTask.status === 'plan_review' ? '确认经理计划' : '执行计划'}
                  </Button>
                )}
                {onOpenTimeline && (
                  <Button type="button" size="sm" variant="ghost" onClick={onOpenTimeline}>
                    时间线 / 监督者
                  </Button>
                )}
                <Button type="button" size="sm" variant="ghost" onClick={() => setSwitchOpen((v) => !v)}>
                  切换执行器
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setInspectorOpen(true);
                    setInspectorTab('diff');
                  }}
                >
                  Diff 审查
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setInspectorOpen((v) => !v)}
                >
                  {inspectorOpen ? '收起右栏' : '展开右栏'}
                </Button>
              </div>
            </header>

            {wsSnapshot && (wsSnapshot.phase === 'probing' || wsSnapshot.phase === 'reconnecting' || wsSnapshot.phase === 'offline') && (
              <div className={`v3-net-banner ${wsSnapshot.phase === 'probing' ? 'probing' : 'offline'}`}>
                <span>
                  {wsSnapshot.phase === 'probing'
                    ? '⚡ 切回前台探活中（notifyForeground ≤8s），不中断当前输入'
                    : '✕ 与云端连接暂时中断：当前输入草稿已落盘保护，恢复后自动同步'}
                </span>
                {onForceReconnectWs && (
                  <Button type="button" size="sm" variant="ghost" onClick={onForceReconnectWs}>
                    立即重连
                  </Button>
                )}
              </div>
            )}

            {error && (
              <div style={{ padding: '8px 16px 0' }}>
                <Banner tone="error">{error}</Banner>
              </div>
            )}
            {settingsNotice && (
              <div style={{ padding: '8px 16px 0' }}>
                <Banner tone="green">{settingsNotice}</Banner>
              </div>
            )}

            {switchOpen && (
              <div className="cc-switch-strip">
                <strong style={{ color: 'var(--ink)', fontSize: 12 }}>同 worktree 一键切换执行器：</strong>
                <select
                  className="cc-input"
                  style={{ width: 175, height: 28, fontSize: 12 }}
                  value={switchTarget}
                  onChange={(e) => setSwitchTarget(e.target.value as HarnessKind)}
                >
                  <option value="codex">Codex (gpt-6.2-sol)</option>
                  <option value="claude">Claude Code (opus)</option>
                  <option value="droid">Factory Droid (opus-5.5)</option>
                  <option value="antigravity">Antigravity (gemini4-carbon)</option>
                </select>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    setError(null);
                    try {
                      await tasksApi.switchExecutor(activeTask.id, {
                        targetHarness: switchTarget,
                        reason: '用户一键切换',
                      });
                      setSwitchOpen(false);
                      await onRefreshDetail();
                    } catch (err) {
                      setError(err instanceof Error ? err.message : '切换失败');
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  生成 handoff.md 并切换
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setSwitchOpen(false)}>
                  取消
                </Button>
              </div>
            )}

            {/* Task Conversation Feed (preserving imported external history above divider!) */}
            <div className="cc-feed cc-ide-feed">
              {importedHistory.length > 0 && (
                <>
                  {importedHistory.map((im, idx) => renderExternalMsgCard(im, idx, activeTask.harness))}
                  <div className="cc-history-divider">
                    <span>以上为接管前本地历史记录 · 以下为接管后实时对话</span>
                  </div>
                </>
              )}

              {taskMessages.length === 0 && importedHistory.length === 0 ? (
                <div className="cc-feed-empty">
                  任务已就绪（<span className="mono">{activeTask.branchName || activeTask.mode}</span>），在下方输入指令即可继续对话。
                </div>
              ) : (
                taskMessages.map((m) =>
                  m.kind === 'reasoning' ? (
                    <details key={m.id} className="cc-msg-tool">
                      <summary>思考过程摘要</summary>
                      <pre className="mono">{m.text}</pre>
                    </details>
                  ) : m.kind === 'tool' ? (
                    renderToolCapsule(m.id, m.toolMeta, m.text)
                  ) : m.kind === 'error' ? (
                    <Banner key={m.id} tone="error">{m.text}</Banner>
                  ) : (
                    <article key={m.id} className={`cc-msg ${m.role === 'user' ? 'user' : 'assistant'}`}>
                      <div className="cc-msg-role">
                        <span>{m.role === 'user' ? '你' : activeTask.harness.toUpperCase()}</span>
                        <span className="mono" style={{ opacity: 0.65 }}>{activeTask.model}</span>
                      </div>
                      {m.text && (
                        <MarkdownContent
                          text={m.text}
                          onOpenFilePath={handleOpenFileFromChat}
                          onZoomImage={handleZoomImage}
                        />
                      )}
                      {Array.isArray(m.attachments) && m.attachments.length > 0 && (
                        <div className="cc-msg-images">
                          {m.attachments.map((att, ai) =>
                            att.dataUrl ? (
                              <button
                                key={ai}
                                type="button"
                                className="cc-msg-img-card"
                                onClick={() => handleZoomImage(att.dataUrl!, att.name)}
                                title={`点击放大查看：${att.name || '图片'}`}
                              >
                                <img src={att.dataUrl} alt={att.name || 'attachment'} />
                                <span className="cc-msg-img-name mono">{att.name || 'image'}</span>
                              </button>
                            ) : (
                              <Badge key={ai} tone="blue">
                                📎 {att.name || 'file'}
                              </Badge>
                            ),
                          )}
                        </div>
                      )}
                    </article>
                  ),
                )
              )}

              {detail.switches.map((sw) => (
                <div key={sw.id} className="cc-banner cc-banner-info">
                  已从 <strong>{sw.fromHarness}</strong> 切换至 <strong>{sw.toHarness}</strong>（{sw.reason}）· 沿用同一 worktree
                </div>
              ))}

              {detail.approvals.map((ap) => (
                <div
                  key={ap.id}
                  className={ap.status === 'pending' ? 'v3-security-surface' : undefined}
                  data-security-surface={ap.status === 'pending' ? 'true' : undefined}
                >
                  <ApprovalCard approval={ap} onDecide={onDecideApproval} />
                </div>
              ))}
              <div ref={feedEndRef} />
            </div>
          </>
        ) : composerMode === 'external' && selectedExternal ? (
          <>
            <header className="cc-session-bar">
              <div className="cc-session-bar-left">
                <HarnessBadge kind={(extPreview?.item ?? selectedExternal).harness} />
                <h1 className="cc-session-title" title={(extPreview?.item ?? selectedExternal).title}>
                  {(extPreview?.item ?? selectedExternal).title}
                </h1>
                <Badge tone="default">本地原生续聊</Badge>
                {(extPreview?.item ?? selectedExternal).activeWriting && (
                  <Badge tone="amber">活跃写入中</Badge>
                )}
                {extPreview?.contextMeta &&
                  (extPreview.contextMeta.hasAgentsMd ||
                    extPreview.contextMeta.hasClaudeMd ||
                    extPreview.contextMeta.shell ||
                    extPreview.contextMeta.detectedModel) && (
                    <span
                      className="cc-ctx-pill mono"
                      title="已自动隐藏底层系统引导提示词，仅在顶栏保留轻量环境标签"
                    >
                      {[
                        extPreview.contextMeta.hasAgentsMd ? 'AGENTS.md' : null,
                        extPreview.contextMeta.hasClaudeMd ? 'CLAUDE.md' : null,
                        extPreview.contextMeta.shell || null,
                        extPreview.contextMeta.detectedModel || null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  )}
              </div>
              <div className="cc-session-bar-right">
                {((extPreview?.item ?? selectedExternal).cwd || activeExternalProject?.repoPath) && (
                  <button
                    type="button"
                    className="cc-path-pill mono"
                    title={(extPreview?.item ?? selectedExternal).cwd || activeExternalProject?.repoPath}
                    onClick={() => {
                      setInspectorOpen(true);
                      setInspectorTab('files');
                    }}
                  >
                    📁 {activeExternalProject?.name || (extPreview?.item ?? selectedExternal).cwd}
                  </button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={extLoading}
                  onClick={() => void loadExternalPreview(selectedExternal.id)}
                >
                  {extLoading ? '读取中…' : '刷新'}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  disabled={busy}
                  onClick={() => void handleResumeExternalWithPrompt()}
                >
                  一键接管
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setInspectorOpen((v) => !v)}
                >
                  {inspectorOpen ? '收起右栏' : '展开右栏'}
                </Button>
              </div>
            </header>

            {(error || extError) && (
              <div style={{ padding: '8px 16px 0' }}>
                <Banner tone="error">{error || extError}</Banner>
              </div>
            )}

            <div className="cc-feed cc-ide-feed">
              {extLoading && cleanExternalMessages.length === 0 ? (
                <div className="cc-feed-empty">正在从宿主机实时解析历史对话记录…</div>
              ) : cleanExternalMessages.length === 0 ? (
                <div className="cc-feed-empty">
                  暂未解析到可读历史消息（可能因本地会话尚无对话或宿主机离线）。你可以直接在下方输入框发送新指令，通过原生 Resume 接管此会话继续执行。
                </div>
              ) : (
                cleanExternalMessages.map((m, idx) =>
                  renderExternalMsgCard(m, idx, selectedExternal.harness),
                )
              )}
            </div>
          </>
        ) : (
          <>
            <header className="cc-session-bar">
              <div className="cc-session-bar-left">
                <strong style={{ color: 'var(--ink)', fontSize: 13.5, whiteSpace: 'nowrap', flexShrink: 0 }}>
                  新建会话
                </strong>
                <select
                  className="cc-inline-select"
                  style={{ maxWidth: 180 }}
                  value={draftProject?.id ?? ''}
                  onChange={(e) => {
                    setDraftProjectId(e.target.value);
                    onSelectSession({ kind: 'new', projectId: e.target.value || null });
                  }}
                  aria-label="选择目标项目"
                >
                  {projects.length === 0 ? (
                    <option value="">暂无已登记项目（点击左侧 + 登记）</option>
                  ) : (
                    projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        📁 {p.name}
                      </option>
                    ))
                  )}
                </select>
                {draftProject && (
                  <span
                    className="mono"
                    style={{
                      fontSize: 11.5,
                      color: 'var(--dim)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {draftProject.repoPath}
                  </span>
                )}
              </div>
              <div className="cc-session-bar-right">
                <Button type="button" size="sm" variant="ghost" onClick={() => onOpenNewTask(draftProject?.id ?? null)}>
                  团队编排 / GitHub 导入
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setInspectorOpen((v) => !v)}
                >
                  {inspectorOpen ? '收起右栏' : '展开右栏'}
                </Button>
              </div>
            </header>

            {wsSnapshot && (wsSnapshot.phase === 'probing' || wsSnapshot.phase === 'reconnecting' || wsSnapshot.phase === 'offline') && (
              <div className={`v3-net-banner ${wsSnapshot.phase === 'probing' ? 'probing' : 'offline'}`}>
                <span>
                  {wsSnapshot.phase === 'probing'
                    ? '⚡ 切回前台探活中（notifyForeground ≤8s），不中断当前输入'
                    : '✕ 与云端连接暂时中断：当前输入草稿已落盘保护，恢复后自动同步'}
                </span>
                {onForceReconnectWs && (
                  <Button type="button" size="sm" variant="ghost" onClick={onForceReconnectWs}>
                    立即重连
                  </Button>
                )}
              </div>
            )}

            {error && (
              <div style={{ padding: '8px 16px 0' }}>
                <Banner tone="error">{error}</Banner>
              </div>
            )}

            <div className="cc-feed cc-ide-feed cc-new-hero">
              <div className="cc-new-hero-card">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <StatusDot status={activeHost?.online ? 'online' : 'offline'} />
                  <strong style={{ fontSize: 15, color: 'var(--ink)' }}>
                    {draftProject ? `在 ${draftProject.name} 启动 AI 编码会话` : '开始你的多 Harness 协同工作台'}
                  </strong>
                </div>
                <p style={{ margin: 0, fontSize: 12.5, color: 'var(--dim)' }}>
                  {draftProject
                    ? `右侧已同步挂载 ${draftProject.repoPath} 的实时目录树；下方支持切换执行器/模型/权限、粘贴长文案与 Ctrl+V 截图、/ 斜杠命令与 @ 检索文件。`
                    : '请点击顶部「同步」自动发现宿主机本地项目，或点击左侧「+」登记本地目录。'}
                </p>
                <div className="cc-quick-prompts">
                  {QUICK_PROMPTS.map((qp) => (
                    <button
                      key={qp}
                      type="button"
                      className="cc-quick-chip"
                      onClick={() => setPrompt(qp)}
                    >
                      {qp}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </>
        )}

        {/* UNIFIED FEATURE-COMPLETE BOTTOM COMPOSER (Always first textarea in DOM!) */}
        <div
          className={`cc-ide-composer ${dragOver ? 'drag-over' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={handleDrop}
        >
          {/* Floating Slash Command Popover */}
          {slashMatches.length > 0 && (
            <div className="cc-composer-popover" role="listbox" aria-label="斜杠命令">
              <div className="cc-popover-head">斜杠命令 · Enter 确认</div>
              {slashMatches.map((item, idx) => (
                <button
                  key={item.cmd}
                  type="button"
                  className={`cc-popover-row ${idx === popoverIdx ? 'active' : ''}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applySlashCommand(item);
                  }}
                >
                  <span className="mono" style={{ color: 'var(--blue)', fontWeight: 600 }}>
                    {item.label}
                  </span>
                  <span style={{ color: 'var(--dim)', fontSize: 11.5 }}>{item.desc}</span>
                </button>
              ))}
            </div>
          )}

          {/* Floating @ File Mention Popover */}
          {atMatch && atMatch.hits.length > 0 && (
            <div className="cc-composer-popover" role="listbox" aria-label="检索工作区文件">
              <div className="cc-popover-head">
                工作区文件检索 ({atMatch.hits.length}) · Enter / Tab 插入引用
              </div>
              {atMatch.hits.map((filePath, idx) => (
                <button
                  key={filePath}
                  type="button"
                  className={`cc-popover-row ${idx === popoverIdx ? 'active' : ''}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyAtFile(filePath);
                  }}
                >
                  <span className="mono" style={{ color: 'var(--ink)' }}>
                    📄 {filePath}
                  </span>
                </button>
              ))}
            </div>
          )}

          {/* Attachment Thumbnail Preview Tray (Images + Files) */}
          {attachments.length > 0 && (
            <div className="cc-att-tray" aria-label="已附加文件与图片">
              {attachments.map((att) => (
                <div key={att.id} className="cc-att-chip">
                  {att.previewUrl ? (
                    <button
                      type="button"
                      className="cc-att-thumb-btn"
                      onClick={() => handleZoomImage(att.previewUrl!, att.name)}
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
                    onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Long-Text Paste Indicator Bar */}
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
                    setPrompt('');
                    setCompactLongText(false);
                  }}
                >
                  清空
                </button>
              </div>
            </div>
          )}

          {/* Textarea (ALWAYS first textarea in DOM for Playwright compatibility!) */}
          <textarea
            ref={textareaRef}
            className={`cc-composer-input ${compactLongText ? 'compact' : ''}`}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onPaste={handlePaste}
            onKeyDown={handleComposerKeyDown}
            placeholder={
              composerMode === 'external'
                ? `向 ${currentHarness} 历史会话发送指令（支持 / 斜杠命令、@ 检索文件、Ctrl+V 粘贴截图；发送自动 Resume 接管）…`
                : `向 ${currentHarness} 发送指令（支持 / 斜杠命令、@ 检索文件、Ctrl+V 粘贴截图，Cmd/Ctrl+Enter 发送）…`
            }
          />

          {/* Bottom Control Bar: Model/Effort Switcher + Permission Switcher + Tools + Send */}
          <div className="cc-composer-bar">
            <div className="cc-composer-left">
              {composerMode === 'new' && (
                <select
                  className="cc-inline-select"
                  value={draftHarness}
                  onChange={(e) => {
                    const next = e.target.value as HarnessKind;
                    setDraftHarness(next);
                    const nextCat = resolveHarnessModels(modelCatalogs, activeHost?.id, next);
                    setDraftModel(nextCat.defaultModel);
                    setDraftEffort(nextCat.defaultEffort);
                  }}
                  aria-label="选择执行器"
                >
                  <option value="codex">Codex</option>
                  <option value="claude">Claude Code</option>
                  <option value="droid">Factory Droid</option>
                  <option value="antigravity">Antigravity</option>
                </select>
              )}

              {/* Live Model Selector (Dynamically populated from Host ModelCatalog!) */}
              <div className="cc-model-select-group">
                <select
                  className="cc-inline-select mono"
                  value={currentModel}
                  aria-label="切换模型"
                  title={
                    !resolvedModelCatalog.installed
                      ? `当前宿主机未安装 ${currentHarness} CLI`
                      : `来源：${resolvedModelCatalog.source}（共 ${resolvedModelCatalog.models.length} 个模型）`
                  }
                  disabled={!resolvedModelCatalog.installed && resolvedModelCatalog.models.length === 0}
                  onChange={(e) => {
                    const nextModel = e.target.value;
                    const nextEfforts = resolvedModelCatalog.effortsForModel(nextModel);
                    const nextEffort =
                      nextEfforts.length > 0 && !nextEfforts.includes(currentEffort)
                        ? resolvedModelCatalog.models.find((x) => x.id === nextModel)?.defaultEffort || nextEfforts[0]
                        : undefined;
                    if (composerMode === 'task') {
                      void handleLiveTaskSettingPatch({
                        model: nextModel,
                        ...(nextEffort ? { effort: nextEffort } : {}),
                      });
                    } else if (composerMode === 'external') {
                      setResumeModel(nextModel);
                      if (nextEffort) setResumeEffort(nextEffort);
                    } else {
                      setDraftModel(nextModel);
                      if (nextEffort) setDraftEffort(nextEffort);
                    }
                  }}
                >
                  {resolvedModelCatalog.models.length === 0 ? (
                    <option value="">未安装 {currentHarness} CLI</option>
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
                    title={`从宿主机实时刷新 ${currentHarness} 模型目录`}
                    aria-label="刷新实时模型列表"
                    onClick={() => void onRefreshModels(activeHost?.id, currentHarness)}
                  >
                    {modelsRefreshing ? '…' : '↻'}
                  </button>
                )}
              </div>

              {/* Live Effort Selector (Dynamically constrained to model's supportedReasoningEfforts!) */}
              <select
                className="cc-inline-select"
                value={currentEffort}
                aria-label="切换推理强度"
                onChange={(e) => {
                  const nextEffort = e.target.value;
                  if (composerMode === 'task') {
                    void handleLiveTaskSettingPatch({ effort: nextEffort });
                  } else if (composerMode === 'external') {
                    setResumeEffort(nextEffort);
                  } else {
                    setDraftEffort(nextEffort);
                  }
                }}
              >
                {supportedEfforts.map((eff) => (
                  <option key={eff} value={eff}>
                    {EFFORT_LABELS[eff] ?? `推理 · ${eff}`}
                  </option>
                ))}
              </select>

              {/* Live Permission Selector (Works in ALL 3 modes!) */}
              <select
                className="cc-inline-select"
                value={currentPerm}
                aria-label="切换权限档位"
                onChange={(e) => {
                  const nextPerm = e.target.value as PermissionLevel;
                  if (composerMode === 'task') {
                    void handleLiveTaskSettingPatch({ permissionLevel: nextPerm });
                  } else if (composerMode === 'external') {
                    setResumePerm(nextPerm);
                  } else {
                    setDraftPerm(nextPerm);
                  }
                }}
              >
                <option value="auto_in_worktree">● worktree 自动</option>
                <option value="approve_writes">● 写操作需审批</option>
                <option value="read_only">● 只读模式</option>
                <option value="full_auto">● 完全放开</option>
              </select>

              {composerMode === 'new' && (
                <select
                  className="cc-inline-select"
                  value={draftMode}
                  onChange={(e) => setDraftMode(e.target.value as WorktreeMode)}
                  aria-label="目录模式"
                >
                  <option value="worktree">隔离 Worktree</option>
                  <option value="main_dir">主目录直写</option>
                </select>
              )}

              {/* Tools: Image/File Upload, @ File Mention, / Slash Command */}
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
                title="上传截图或文件（也支持 Ctrl+V 粘贴或拖拽）"
                onClick={() => fileInputRef.current?.click()}
              >
                + 图片/附件
              </button>
              <button
                type="button"
                className="cc-mini-btn mono"
                title="插入 @ 检索工作区文件"
                onClick={() => {
                  setPrompt((prev) => (prev && !prev.endsWith(' ') ? `${prev} @` : `${prev}@`));
                  textareaRef.current?.focus();
                }}
              >
                @ 文件
              </button>
              <button
                type="button"
                className="cc-mini-btn mono"
                title="打开 / 斜杠命令"
                onClick={() => {
                  setPrompt('/');
                  textareaRef.current?.focus();
                }}
              >
                / 命令
              </button>
            </div>

            <div className="cc-composer-right">
              {prompt.length > 0 && !isLongPrompt && (
                <span className="mono" style={{ fontSize: 10.5, color: 'var(--quiet)' }}>
                  {prompt.length} 字
                </span>
              )}
              <span className="mono" style={{ fontSize: 11, color: 'var(--quiet)' }}>
                ⏎ 发送 · ⇧⏎ 换行
              </span>
              {composerMode === 'task' && activeTask?.status === 'running' && (
                <Button type="button" size="sm" variant="danger" disabled={busy} onClick={handleInterrupt}>
                  中断
                </Button>
              )}
              {composerMode === 'task' ? (
                <Button type="button" size="sm" variant="primary" disabled={busy} onClick={handleSendTaskMessage}>
                  {busy ? '发送中…' : '发送'}
                </Button>
              ) : composerMode === 'external' ? (
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  disabled={busy}
                  onClick={() => void handleResumeExternalWithPrompt()}
                >
                  {busy ? '唤醒续聊中…' : '发送'}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  disabled={busy || !draftProject}
                  onClick={() => void handleCreateInlineSession()}
                >
                  {busy ? '创建中…' : '创建并发送'}
                </Button>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* RIGHT COLUMN: Contextual Multi-Tab Inspector Dock */}
      {inspectorOpen && (
        <WorkspaceInspectorDock
          activeTab={inspectorTab}
          onTabChange={setInspectorTab}
          onCollapse={() => setInspectorOpen(false)}
          target={inspectorTarget}
          requestedPreviewPath={requestedPreviewPath}
          onClearRequestedPreview={() => setRequestedPreviewPath(null)}
          onFilesLoaded={handleFilesLoaded}
          onZoomImage={handleZoomImage}
          hosts={hosts}
          selectedHostId={selectedHostId}
          tasks={tasks}
          ws={ws}
          theme={theme}
          onSelectHost={onSelectHost}
          onRefreshDetail={onRefreshDetail}
          onOpenFullDiff={onOpenDiffReview}
          onOpenPlanApproval={onOpenPlanApproval}
          onOpenTimeline={onOpenTimeline}
          onSelectTask={(tid) => onSelectSession({ kind: 'task', id: tid })}
        />
      )}

      {/* Full-Screen Image Lightbox Modal */}
      {lightbox && (
        <div
          role="dialog"
          aria-label="图片放大预览"
          className="cc-lightbox-backdrop"
          onClick={() => setLightbox(null)}
        >
          <div className="cc-lightbox-inner" onClick={(e) => e.stopPropagation()}>
            <div className="cc-lightbox-bar">
              <span className="mono" style={{ fontSize: 12, color: 'var(--ink)' }}>
                {lightbox.alt || '图片预览'}
              </span>
              <Button type="button" size="sm" variant="ghost" onClick={() => setLightbox(null)}>
                关闭 (Esc)
              </Button>
            </div>
            <img src={lightbox.src} alt={lightbox.alt || 'preview'} className="cc-lightbox-img" />
          </div>
        </div>
      )}
    </div>
  );
}
