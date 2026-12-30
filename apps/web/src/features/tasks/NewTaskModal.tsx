import type { HarnessKind, PermissionLevel, WorktreeMode } from '@cc-agent/protocol';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  ChevronRightIcon,
  CloseIcon,
  FolderIcon,
  NewChatIcon,
  PlusIcon,
  ServerIcon,
} from '../../components/ui/icons';
import { HarnessBadge as V5HarnessBadge } from '../../components/ui/IconFirst';
import {
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isFinePointerDevice,
  useBackDismiss,
} from '../../lib/mobileTouch';
import {
  formatHostOsShort,
  githubApi,
  isScratchChatProject,
  tasksApi,
  teamsApi,
  type AuthUser,
  type GithubIssueItem,
  type GithubPRCommentItem,
  type GithubPRItem,
  type HostItem,
  type ModelChannelItem,
  type ProjectItem,
  type StoredHarnessCatalogItem,
  type TaskItem,
  type TeamTemplateItem,
} from '../../lib/api';
import {
  EFFORT_LABELS,
  EMERGENCY_BASELINES,
  formatModelOptionLabel,
  resolveChannelModels,
  resolveHarnessModels,
} from '../../lib/modelCatalog';
import { Banner, Button, FieldHint, StudioSelect } from '../../components/ui/primitives';
import {
  getLocalPermissionLabel,
  resolveEffectivePermissionDefault,
} from '../../lib/localPermissions';
import { formatShortcutForOs } from '../../lib/shortcuts';
import { formatUiError } from '../../lib/uiError';
import { useModalFocus } from '../../lib/useModalFocus';

interface NewTaskModalProps {
  open: boolean;
  user?: AuthUser | null;
  hosts: HostItem[];
  projects: ProjectItem[];
  modelCatalogs?: StoredHarnessCatalogItem[];
  modelChannels?: ModelChannelItem[];
  modelsRefreshing?: boolean;
  onRefreshModels?: (hostId?: string | null, harness?: HarnessKind) => Promise<void>;
  defaultHostId: string | null;
  defaultProjectId?: string | null;
  /** External project selection injected after creating a project via AddProjectModal from inside this modal. */
  injectedProjectSelection?: { projectId: string; hostId: string; seq: number } | null;
  onClose: () => void;
  onSelectHost?: (hostId: string) => void;
  onOpenAddProject?: (hostId?: string | null) => void;
  onProjectCreated?: (p: ProjectItem) => void;
  onTaskCreated: (t: TaskItem) => void;
}

const BUILTIN_HARNESS_TARGETS: Array<{ kind: HarnessKind; label: string }> = [
  { kind: 'codex', label: 'Codex' },
  { kind: 'claude', label: 'Claude' },
  { kind: 'droid', label: 'Droid' },
  { kind: 'antigravity', label: 'Antigravity' },
  { kind: 'dsh', label: 'DSH' },
];

export function NewTaskModal({
  open,
  user = null,
  hosts,
  projects,
  modelCatalogs = [],
  modelChannels = [],
  modelsRefreshing = false,
  onRefreshModels,
  defaultHostId,
  defaultProjectId,
  injectedProjectSelection = null,
  onClose,
  onSelectHost,
  onOpenAddProject,
  onTaskCreated,
}: NewTaskModalProps) {
  const activeHosts = useMemo(() => hosts.filter((h) => !h.revokedAt), [hosts]);
  const [hostId, setHostId] = useState(() => {
    if (defaultProjectId) {
      const bound = projects.find((p) => p.id === defaultProjectId && !isScratchChatProject(p));
      if (bound?.hostId) return bound.hostId;
    }
    return defaultHostId || activeHosts[0]?.id || '';
  });
  const hostProjects = useMemo(
    () => projects.filter((p) => !isScratchChatProject(p) && (!hostId || p.hostId === hostId)),
    [projects, hostId],
  );
  const [projectId, setProjectId] = useState(defaultProjectId || '');
  const [sourceMode, setSourceMode] = useState<'manual' | 'issue' | 'pr'>('manual');
  const [issues, setIssues] = useState<GithubIssueItem[]>([]);
  const [prs, setPrs] = useState<GithubPRItem[]>([]);
  const [selectedPr, setSelectedPr] = useState<GithubPRItem | null>(null);
  const [prComments, setPrComments] = useState<GithubPRCommentItem[]>([]);
  const [selectedCommentIds, setSelectedCommentIds] = useState<string[]>([]);
  const [sourceLoading, setSourceLoading] = useState(false);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [prCommentsError, setPrCommentsError] = useState<string | null>(null);
  const [sourceReloadSeq, setSourceReloadSeq] = useState(0);

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [dispatchMode, setDispatchMode] = useState<'single' | 'team'>('single');
  const [teamTemplates, setTeamTemplates] = useState<TeamTemplateItem[]>([]);
  const [teamsError, setTeamsError] = useState<string | null>(null);
  const [teamTemplateId, setTeamTemplateId] = useState<string>('tpl_default_coding_team');
  const [harness, setHarness] = useState<HarnessKind>('codex');
  const [channelId, setChannelId] = useState<string | null>(null);
  const [model, setModel] = useState(EMERGENCY_BASELINES.codex.model);
  const [effort, setEffort] = useState(EMERGENCY_BASELINES.codex.effort);
  const [mode, setMode] = useState<WorktreeMode>('worktree');
  const [permissionLevel, setPermissionLevel] = useState<PermissionLevel>('auto_in_worktree');
  const permTouchedRef = useRef(false);
  const [watchdogEnabled, setWatchdogEnabled] = useState(false);
  const [listening, setListening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draftNotice, setDraftNotice] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const errorBannerRef = useRef<HTMLDivElement | null>(null);
  const submitInFlightRef = useRef(false);
  const sourceReqSeqRef = useRef(0);
  const prCommentsReqSeqRef = useRef(0);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const voiceRecRef = useRef<any>(null);
  const wasOpenRef = useRef(false);
  const lastInjectedSeqRef = useRef(0);

  const requestClose = useCallback(() => {
    if (busy || submitInFlightRef.current) return;
    onClose();
  }, [busy, onClose]);

  useBackDismiss(open, requestClose, 'new-task-modal');
  useModalFocus({
    open,
    containerRef: cardRef,
    canClose: !busy,
    onClose: requestClose,
    initialFocusSelector: isFinePointerDevice() ? '.cc-nt-prompt-input' : undefined,
  });

  useEffect(() => {
    if (error && errorBannerRef.current) {
      errorBannerRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    }
  }, [error]);

  // Stop speech recognition whenever modal closes or unmounts
  useEffect(() => {
    if (!open && voiceRecRef.current) {
      try {
        voiceRecRef.current.abort?.();
        voiceRecRef.current.stop?.();
      } catch {
        // ignore
      }
      voiceRecRef.current = null;
      setListening(false);
    }
    return () => {
      if (voiceRecRef.current) {
        try {
          voiceRecRef.current.abort?.();
          voiceRecRef.current.stop?.();
        } catch {
          // ignore
        }
        voiceRecRef.current = null;
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const cleanups: Array<() => void> = [];
    if (backdropRef.current) cleanups.push(attachBackdropTouchLock(backdropRef.current));
    if (cardRef.current) {
      cleanups.push(
        attachTouchScrollGuard(cardRef.current, {
          verticalScrollSelectors: ['.cc-nt-source-list', '.v3-new-task-body'],
          horizontalScrollSelectors: ['.cc-new-harness-pills', '.cc-nt-source-seg', '.cc-nt-dispatch-seg'],
          allowSelfVerticalScroll: true,
        }),
      );
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      sourceReqSeqRef.current += 1;
      prCommentsReqSeqRef.current += 1;
      submitInFlightRef.current = false;
      setBusy(false);
      setBusyActionKey(null);
      setSourceLoading(false);
      setSourceError(null);
      setPrCommentsError(null);
      return;
    }
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;
    if (!justOpened) return;
    setError(null);
    setSourceError(null);
    setPrCommentsError(null);
    setBusyActionKey(null);
    setSourceMode('manual');
    setDispatchMode('single');
    setAdvancedOpen(false);
    setWatchdogEnabled(false);
    permTouchedRef.current = false;
    setDraftNotice(
      title.trim() || description.trim() ? '已保留您上次未提交的标题/目标草稿' : null,
    );
    // Validate stale/disabled channelId on open
    let effChannelId = channelId;
    if (effChannelId && !modelChannels.some((c) => c.id === effChannelId && c.enabled)) {
      effChannelId = null;
      setChannelId(null);
    }
    if (defaultProjectId) {
      const targetProj = projects.find((p) => p.id === defaultProjectId && !isScratchChatProject(p));
      if (targetProj) {
        setHostId(targetProj.hostId);
        setProjectId(targetProj.id);
        if (!effChannelId) {
          const cat = resolveHarnessModels(modelCatalogs, targetProj.hostId, harness);
          setModel(cat.defaultModel);
          setEffort(cat.defaultEffort);
        }
        return;
      }
    }
    const nextHost =
      (defaultHostId && activeHosts.some((h) => h.id === defaultHostId) ? defaultHostId : null) ||
      activeHosts.find((h) => h.online)?.id ||
      activeHosts[0]?.id ||
      '';
    if (nextHost) {
      setHostId(nextHost);
      if (!effChannelId) {
        const cat = resolveHarnessModels(modelCatalogs, nextHost, harness);
        setModel(cat.defaultModel);
        setEffort(cat.defaultEffort);
      }
    }
    // Default to free-chat ('') unless a concrete project was explicitly requested
    setProjectId('');
  }, [open, defaultHostId, defaultProjectId, projects, activeHosts, modelCatalogs, modelChannels, harness, channelId, title, description]);

  useEffect(() => {
    if (!open || permTouchedRef.current) return;
    const targetProj = projectId
      ? projects.find((p) => p.id === projectId && !isScratchChatProject(p)) ?? null
      : null;
    const inherited = resolveEffectivePermissionDefault({
      projectDefault: targetProj?.defaultPermissionLevel,
      userDefault: user?.preferences?.defaultPermissionLevel,
    });
    setPermissionLevel(inherited.level);
  }, [open, projectId, projects, user?.preferences?.defaultPermissionLevel]);

  // Receive newly created project from standalone AddProjectModal when opened from here
  useEffect(() => {
    if (!open || !injectedProjectSelection) return;
    if (injectedProjectSelection.seq <= lastInjectedSeqRef.current) return;
    lastInjectedSeqRef.current = injectedProjectSelection.seq;
    setHostId(injectedProjectSelection.hostId);
    setProjectId(injectedProjectSelection.projectId);
    setError(null);
    if (!channelId) {
      const cat = resolveHarnessModels(modelCatalogs, injectedProjectSelection.hostId, harness);
      setModel(cat.defaultModel);
      setEffort(cat.defaultEffort);
    }
  }, [open, injectedProjectSelection, channelId, modelCatalogs, harness]);

  function loadTeamTemplates() {
    setTeamsError(null);
    teamsApi
      .list()
      .then((res) => {
        setTeamTemplates(res.items);
        if (res.items[0] && !res.items.some((t) => t.id === teamTemplateId)) {
          setTeamTemplateId(res.items[0].id);
        }
      })
      .catch((err) => {
        setTeamsError(formatUiError(err, '加载团队模板列表失败'));
      });
  }

  useEffect(() => {
    if (!open) return;
    loadTeamTemplates();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open || sourceMode === 'manual') {
      sourceReqSeqRef.current += 1;
      prCommentsReqSeqRef.current += 1;
      setSourceLoading(false);
      setSourceError(null);
      setPrCommentsError(null);
      return;
    }
    const reqSeq = ++sourceReqSeqRef.current;
    prCommentsReqSeqRef.current += 1;
    setIssues([]);
    setPrs([]);
    setSelectedPr(null);
    setPrComments([]);
    setSelectedCommentIds([]);
    setSourceError(null);
    setPrCommentsError(null);
    if (!projectId) {
      setSourceLoading(false);
      return;
    }
    setSourceLoading(true);
    setError(null);
    const req =
      sourceMode === 'issue'
        ? githubApi.listIssues(projectId).then((res) => {
            if (sourceReqSeqRef.current === reqSeq) setIssues(res.items);
          })
        : githubApi.listPrs(projectId).then((res) => {
            if (sourceReqSeqRef.current === reqSeq) {
              setPrs(res.items);
            }
          });
    req
      .catch((err) => {
        if (sourceReqSeqRef.current === reqSeq) {
          setIssues([]);
          setPrs([]);
          setSelectedPr(null);
          setPrComments([]);
          setSelectedCommentIds([]);
          setSourceError(
            formatUiError(
              err,
              sourceMode === 'issue' ? '读取 GitHub Issues 失败' : '读取 GitHub Pull Requests 失败',
            ),
          );
        }
      })
      .finally(() => {
        if (sourceReqSeqRef.current === reqSeq) setSourceLoading(false);
      });
    return () => {
      sourceReqSeqRef.current += 1;
    };
  }, [open, sourceMode, projectId, sourceReloadSeq]);

  const enabledChannels = modelChannels.filter((c) => c.enabled);
  const selectedChannel = channelId ? modelChannels.find((c) => c.id === channelId) ?? null : null;
  const resolvedCatalog = selectedChannel
    ? resolveChannelModels(selectedChannel, model, modelCatalogs, hostId)
    : resolveHarnessModels(modelCatalogs, hostId, harness, model);
  const supportedEfforts = resolvedCatalog.effortsForModel(model);

  if (!open) return null;

  const selectedHost = activeHosts.find((h) => h.id === hostId) ?? null;
  const selectedProject = projectId ? hostProjects.find((p) => p.id === projectId) ?? null : null;
  const isFreeChat = !selectedProject;
  const showModelPanel = sourceMode !== 'manual' || dispatchMode === 'single';
  const selectedTeamTemplate = teamTemplates.find((t) => t.id === teamTemplateId);
  const teamOrchestratorBinding = [...(selectedTeamTemplate?.roles ?? [])]
    .reverse()
    .find((r) => r.role === 'orchestrator');
  const teamOrchestratorPermission =
    teamOrchestratorBinding?.permissionLevel ?? 'auto_in_worktree';
  const effectivePermissionLevel =
    sourceMode === 'manual' && dispatchMode === 'team'
      ? teamOrchestratorPermission
      : permissionLevel;
  const selectedHostCli = !selectedChannel
    ? (selectedHost?.clis ?? []).find((c) => c.kind === harness)
    : undefined;
  const selectedHostMissingCli = Boolean(selectedHostCli && !selectedHostCli.installed);
  const effectiveMissingCli = showModelPanel && selectedHostMissingCli;

  function handleSelectHost(nextHostId: string) {
    if (selectedProject && selectedProject.hostId !== nextHostId) {
      return;
    }
    setHostId(nextHostId);
    onSelectHost?.(nextHostId);
    if (!channelId) {
      const nextCat = resolveHarnessModels(modelCatalogs, nextHostId, harness);
      setModel(nextCat.defaultModel);
      setEffort(nextCat.defaultEffort);
    }
  }

  function handleSelectBuiltinHarness(next: HarnessKind) {
    setChannelId(null);
    setHarness(next);
    const nextCat = resolveHarnessModels(modelCatalogs, hostId, next);
    setModel(nextCat.defaultModel);
    setEffort(nextCat.defaultEffort);
  }

  function handleSelectChannel(ch: ModelChannelItem) {
    const keepCarrier =
      channelId === ch.id &&
      (harness === 'codex' || harness === 'claude' || harness === 'droid' || harness === 'dsh')
        ? harness
        : ch.carrierHarness;
    setChannelId(ch.id);
    setHarness(keepCarrier);
    const nextCat = resolveChannelModels(ch, undefined, modelCatalogs, hostId);
    setModel(nextCat.defaultModel);
    setEffort(nextCat.defaultEffort);
  }

  function triggerVoiceInput() {
    if (listening && voiceRecRef.current) {
      try {
        voiceRecRef.current.stop?.();
      } catch {
        // ignore
      }
      voiceRecRef.current = null;
      setListening(false);
      return;
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) {
      setError('当前浏览器不支持 Web Speech API，请直接使用键盘输入或系统语音听写。');
      return;
    }
    try {
      const rec = new SR();
      rec.lang = 'zh-CN';
      rec.interimResults = false;
      voiceRecRef.current = rec;
      setListening(true);
      setError(null);
      rec.onresult = (ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => {
        const text = ev.results?.[0]?.[0]?.transcript || '';
        if (text) setDescription((prev) => (prev ? `${prev}\n${text}` : text));
      };
      rec.onend = () => {
        if (voiceRecRef.current === rec) voiceRecRef.current = null;
        setListening(false);
      };
      rec.onerror = (ev: { error?: string }) => {
        if (voiceRecRef.current === rec) voiceRecRef.current = null;
        setListening(false);
        const code = ev?.error || '';
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          setError('麦克风权限被拒绝，请在浏览器地址栏允许麦克风访问后重试。');
        } else if (code === 'no-speech') {
          setError('未检测到语音输入，请靠近麦克风重试。');
        } else if (code === 'audio-capture') {
          setError('未检测到可用麦克风设备。');
        } else if (code === 'network') {
          setError('语音识别服务网络异常，请检查连接后重试。');
        } else if (code && code !== 'aborted') {
          setError(`语音听写失败（${code}），请改用键盘或系统输入法听写。`);
        }
      };
      rec.start();
    } catch (err) {
      voiceRecRef.current = null;
      setListening(false);
      setError(formatUiError(err, '无法启动语音听写，请检查浏览器麦克风权限'));
    }
  }

  async function handleSwitchSourceMode(next: 'manual' | 'issue' | 'pr') {
    setSourceMode(next);
    if (next === 'manual') {
      setError(null);
      return;
    }
    const pid = projectId || hostProjects[0]?.id;
    if (!pid) {
      setError('导入 GitHub Issue / PR 需要先选择一个已登记的项目，可点击「+ 新建项目」添加。');
      return;
    }
    if (!projectId && pid) {
      setProjectId(pid);
    }
  }

  async function handleCreateFromIssue(issue: GithubIssueItem) {
    if (busy || submitInFlightRef.current || effectiveMissingCli) return;
    const pid = projectId || hostProjects[0]?.id;
    if (!pid) return;
    submitInFlightRef.current = true;
    setBusy(true);
    setBusyActionKey(`issue:${issue.number}`);
    setError(null);
    try {
      const created = await githubApi.createTaskFromIssue(pid, issue.number, {
        title: issue.title,
        body: issue.body,
        url: issue.url,
        comments: issue.comments,
        harness,
        ...(channelId ? { channelId } : {}),
        model,
        effort,
        permissionLevel,
      });
      onTaskCreated(created);
      onClose();
    } catch (err) {
      setError(formatUiError(err, 'Issue 转任务失败'));
    } finally {
      submitInFlightRef.current = false;
      setBusy(false);
      setBusyActionKey(null);
    }
  }

  async function handleSelectPr(pr: GithubPRItem) {
    const pid = projectId || hostProjects[0]?.id;
    if (!pid) return;
    const reqSeq = ++prCommentsReqSeqRef.current;
    setSelectedPr(pr);
    setPrComments([]);
    setSelectedCommentIds([]);
    setPrCommentsError(null);
    setSourceLoading(true);
    setError(null);
    try {
      const res = await githubApi.listPrComments(pid, pr.number);
      if (prCommentsReqSeqRef.current !== reqSeq) return;
      setPrComments(res.comments);
      setSelectedCommentIds(res.comments.map((c) => c.id));
    } catch (err) {
      if (prCommentsReqSeqRef.current !== reqSeq) return;
      setPrComments([]);
      setSelectedCommentIds([]);
      setPrCommentsError(formatUiError(err, '读取 PR 评论失败'));
    } finally {
      if (prCommentsReqSeqRef.current === reqSeq) {
        setSourceLoading(false);
      }
    }
  }

  async function handleCreatePrFixTask() {
    if (busy || submitInFlightRef.current || effectiveMissingCli) return;
    const pid = projectId || hostProjects[0]?.id;
    if (!pid || !selectedPr) return;
    const picked = prComments.filter((c) => selectedCommentIds.includes(c.id));
    if (picked.length === 0) {
      setError('请至少勾选一条 PR Review 评论');
      return;
    }
    submitInFlightRef.current = true;
    setBusy(true);
    setBusyActionKey('pr-fix');
    setError(null);
    try {
      const created = await githubApi.createPrFixTask(pid, selectedPr.number, {
        prTitle: selectedPr.title,
        prUrl: selectedPr.url,
        headRefName: selectedPr.headRefName,
        baseRefName: selectedPr.baseRefName,
        comments: picked,
        harness,
        ...(channelId ? { channelId } : {}),
        model,
        effort,
        permissionLevel,
      });
      onTaskCreated(created);
      onClose();
    } catch (err) {
      setError(formatUiError(err, '创建 PR 评论修复任务失败'));
    } finally {
      submitInFlightRef.current = false;
      setBusy(false);
      setBusyActionKey(null);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (busy || submitInFlightRef.current) return;
    if (sourceMode !== 'manual') return;
    if (effectiveMissingCli) {
      setError(`目标宿主机 ${selectedHost?.name ?? ''} 未检测到 ${harness.toUpperCase()} CLI，请切换宿主机或模型来源。`);
      return;
    }
    const pid = selectedProject?.id ?? null;
    if (selectedProject && hostId && selectedProject.hostId !== hostId) {
      setError(`项目「${selectedProject.name}」仅绑定在所属宿主机，请先将「会话上下文」切回自由对话后再切换宿主机。`);
      return;
    }
    if (!pid && !hostId) {
      setError('请先选择一台宿主机，或在「设置」中配对宿主机。');
      return;
    }
    if (dispatchMode === 'team' && !pid) {
      setError('多角色团队模板编排需要绑定一个目标项目，请在上方「项目」中选择或新建项目。');
      return;
    }
    submitInFlightRef.current = true;
    setBusy(true);
    setBusyActionKey('submit');
    setError(null);
    try {
      const created = await tasksApi.create(
        dispatchMode === 'team'
          ? {
              projectId: pid!,
              hostId: selectedProject!.hostId,
              title: title.trim() || description.trim().slice(0, 48) || '团队协同编码任务',
              description: description.trim(),
              mode,
              permissionLevel: teamOrchestratorPermission,
              teamTemplateId,
              role: 'orchestrator',
              watchdogEnabled,
              asyncStart: true,
            }
          : {
              ...(pid ? { projectId: pid, hostId: selectedProject!.hostId } : { hostId, chatOnly: true }),
              title: title.trim() || description.trim().slice(0, 48) || (pid ? '新会话' : '自由对话'),
              description: description.trim(),
              mode: pid ? mode : 'main_dir',
              harness,
              ...(channelId ? { channelId } : {}),
              model,
              effort,
              permissionLevel,
              watchdogEnabled,
              asyncStart: true,
            },
      );
      onSelectHost?.(created.hostId);
      onTaskCreated(created);
      setTitle('');
      setDescription('');
      onClose();
    } catch (err) {
      setError(formatUiError(err, '创建会话失败'));
    } finally {
      submitInFlightRef.current = false;
      setBusy(false);
      setBusyActionKey(null);
    }
  }

  return (
    <div
      ref={backdropRef}
      role="dialog"
      aria-modal="true"
      aria-label="新建会话"
      className="v3-modal-backdrop v3-new-task-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div ref={cardRef} className="v3-modal-card v3-new-task-card" tabIndex={-1}>
        <div className="v3-modal-head v3-new-task-head">
          <div style={{ minWidth: 0, flex: '1 1 auto' }}>
            <h2 className="cc-card-title" style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
              <NewChatIcon size={17} />
              <span>新建会话</span>
            </h2>
            <p
              className="cc-card-subtitle"
              title={
                selectedHost?.online
                  ? isFreeChat
                    ? `${selectedHost.name}${selectedHost.cloneRoot ? ` · ${selectedHost.cloneRoot}` : ''}`
                    : `${selectedHost.name} · ${selectedProject.name} (${selectedProject.repoPath})`
                  : selectedHost?.name
              }
              style={{
                margin: '3px 0 0',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {selectedHost?.online
                ? isFreeChat
                  ? `落盘至 ${selectedHost.name} · 自由对话`
                  : `落盘至 ${selectedHost.name} · ${selectedProject.name}`
                : selectedHost
                  ? `宿主机 ${selectedHost.name} 离线，创建后将在重连时自动就绪`
                  : '请先在「设置 → 宿主机」中配对一台在线主机'}
            </p>
          </div>
          <button
            type="button"
            className="v3-modal-close-btn"
            title="关闭 (Esc)"
            aria-label="关闭"
            disabled={busy}
            onClick={requestClose}
          >
            <CloseIcon size={15} />
          </button>
        </div>

        <form ref={formRef} noValidate onSubmit={handleSubmit} className="cc-nt-modal-form">
        <div className="v3-new-task-body">
          {error && (
            <div ref={errorBannerRef} style={{ marginBottom: 10 }}>
              <Banner tone="error" onDismiss={() => setError(null)}>
                {error}
              </Banner>
            </div>
          )}
          {draftNotice && (
            <div style={{ marginBottom: 10 }}>
              <Banner
                tone="info"
                onDismiss={() => setDraftNotice(null)}
                action={
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setTitle('');
                      setDescription('');
                      setDraftNotice(null);
                    }}
                  >
                    清空草稿
                  </Button>
                }
              >
                {draftNotice}
              </Banner>
            </div>
          )}

          <div className="cc-nt-form-stack">
            {/* Layer 1A: Compact Host & Project Context */}
            <div className={activeHosts.length > 1 ? 'cc-nt-context-stack' : 'cc-nt-grid-2'}>
              <div className="cc-field">
                <span className="cc-label">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <ServerIcon size={12} />
                    <span>落盘宿主机</span>
                  </span>
                </span>
                {activeHosts.length > 1 ? (
                  <>
                    <div className="cc-new-harness-pills" role="group" aria-label="选择会话落盘宿主机">
                      {activeHosts.map((h) => {
                        const active = hostId === h.id;
                        const isLockedByProject = Boolean(
                          selectedProject && selectedProject.hostId !== h.id,
                        );
                        const hCli = !selectedChannel
                          ? (h.clis ?? []).find((c) => c.kind === harness)
                          : undefined;
                        const missingCli =
                          !isLockedByProject && showModelPanel && Boolean(hCli && !hCli.installed);
                        const osShort = formatHostOsShort(h.os);
                        return (
                          <button
                            key={h.id}
                            type="button"
                            disabled={isLockedByProject}
                            className={`cc-new-harness-pill ${active ? 'active' : ''}${isLockedByProject ? ' is-locked' : ''}`}
                            aria-pressed={active}
                            title={
                              isLockedByProject
                                ? `${h.name} (${h.os}/${h.arch}) · 已锁定：当前项目「${selectedProject!.name}」绑定在 ${selectedHost?.name ?? selectedProject!.hostId}，请先将「会话上下文」切回自由对话后再切换宿主机`
                                : `${h.name} (${h.os}/${h.arch}) · ${h.online ? '在线' : '离线'}${h.cloneRoot ? ` · ${h.cloneRoot}` : ''}`
                            }
                            onClick={() => handleSelectHost(h.id)}
                          >
                            <span className={`cc-dot ${h.online ? 'online' : 'offline'}`} />
                            <span>{h.name}</span>
                            <span className="cc-new-host-os mono">{osShort}</span>
                            {isLockedByProject && <span className="cc-new-host-lock">已锁定</span>}
                            {missingCli && <span className="cc-new-host-warn">未装CLI</span>}
                          </button>
                        );
                      })}
                    </div>
                    {selectedProject && (
                      <FieldHint>
                        已绑定项目「{selectedProject.name}」所属宿主机；需先将下方「会话上下文」切回自由对话才能切换机器。
                      </FieldHint>
                    )}
                  </>
                ) : (
                  <StudioSelect
                    ariaLabel="选择宿主机"
                    value={hostId}
                    disabled={Boolean(selectedProject)}
                    onChange={handleSelectHost}
                    placeholder="暂无已配对宿主机（请先在设置中配对）"
                    options={activeHosts.map((h) => ({
                      value: h.id,
                      label: `${h.name} (${h.os}) · ${h.online ? '在线' : '离线'}`,
                    }))}
                  />
                )}
              </div>

              <div className="cc-field">
                <div className="cc-nt-label-row">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <FolderIcon size={12} />
                    <span>会话上下文</span>
                  </span>
                  {onOpenAddProject && (
                    <button
                      type="button"
                      className="cc-mini-btn cc-nt-add-proj-btn"
                      onClick={() => onOpenAddProject(hostId || null)}
                    >
                      <PlusIcon size={11} />
                      <span>新建项目</span>
                    </button>
                  )}
                </div>
                <StudioSelect
                  ariaLabel="选择项目"
                  value={projectId}
                  onChange={(val) => {
                    setProjectId(val);
                    setError(null);
                  }}
                  options={[
                    {
                      value: '',
                      label: selectedHost
                        ? `自由对话（落盘至 ${selectedHost.name}）`
                        : '自由对话（不绑定项目）',
                    },
                    ...hostProjects.map((p) => ({ value: p.id, label: p.name })),
                  ]}
                />
              </div>
            </div>

            {/* Layer 1B: Primary Prompt Input (Front & Center on Mobile and Desktop!) */}
            {sourceMode === 'manual' && (
              <label className="cc-field">
                <span className="cc-label cc-nt-label-row">
                  <span>任务目标 / 初始消息（选填）</span>
                  <button
                    type="button"
                    className={`cc-mini-btn${listening ? ' active' : ''}`}
                    aria-pressed={listening}
                    onClick={triggerVoiceInput}
                  >
                    {listening ? '停止听写…' : '语音'}
                  </button>
                </span>
                <textarea
                  ref={promptRef}
                  className="cc-input cc-nt-prompt-input"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (
                      (e.metaKey || e.ctrlKey) &&
                      e.key === 'Enter' &&
                      !busy &&
                      !submitInFlightRef.current &&
                      sourceMode === 'manual' &&
                      !effectiveMissingCli
                    ) {
                      e.preventDefault();
                      formRef.current?.requestSubmit();
                    }
                  }}
                  placeholder={`留空直接进入会话；或输入你的任务目标（${formatShortcutForOs('⌘⏎')} 快速创建）…`}
                />
              </label>
            )}

            {/* Layer 1C: Primary Model & Harness Selection (also visible in Issue/PR import so user sees target model) */}
            {showModelPanel && (
              <div className="cc-new-harness-panel">
                <div className="cc-new-harness-row">
                  <span className="cc-new-harness-label">模型来源</span>
                  <div className="cc-new-harness-pills" role="group" aria-label="选择会话模型来源">
                    {BUILTIN_HARNESS_TARGETS.map((t) => {
                      const active = !channelId && harness === t.kind;
                      return (
                        <button
                          key={t.kind}
                          type="button"
                          className={`cc-new-harness-pill ${active ? 'active' : ''}`}
                          aria-pressed={active}
                          onClick={() => handleSelectBuiltinHarness(t.kind)}
                        >
                          <V5HarnessBadge harness={t.kind} size="xs" />
                          <span>{t.label}</span>
                        </button>
                      );
                    })}
                    {enabledChannels.map((ch) => {
                      const active = channelId === ch.id;
                      return (
                        <button
                          key={`ch:${ch.id}`}
                          type="button"
                          className={`cc-new-harness-pill is-channel ${active ? 'active' : ''}`}
                          aria-pressed={active}
                          onClick={() => handleSelectChannel(ch)}
                        >
                          <V5HarnessBadge harness={active ? harness : ch.carrierHarness} size="xs" />
                          <span>{ch.name}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {selectedChannel && (
                  <div className="cc-new-harness-row">
                    <span className="cc-new-harness-label">承载 CLI</span>
                    <div className="cc-new-harness-pills" role="group" aria-label="选择承载 CLI">
                      {(['codex', 'claude', 'droid', 'dsh'] as const).map((c) => (
                        <button
                          key={c}
                          type="button"
                          className={`cc-new-harness-pill compact ${harness === c ? 'active' : ''}`}
                          aria-pressed={harness === c}
                          onClick={() => setHarness(c)}
                        >
                          <span>{c.toUpperCase()}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="cc-nt-grid-2">
                  <div className="cc-field">
                    <span className="cc-label cc-nt-label-row">
                      <span>
                        模型{!resolvedCatalog.installed ? (selectedChannel ? ' (渠道已停用)' : ' (未安装 CLI)') : ''}
                      </span>
                      {onRefreshModels && !selectedChannel && (
                        <button
                          type="button"
                          className="cc-mini-btn"
                          disabled={modelsRefreshing}
                          onClick={() => void onRefreshModels(hostId, harness)}
                          title="从宿主机实时刷新模型目录"
                        >
                          {modelsRefreshing ? '刷新中…' : '↻ 刷新'}
                        </button>
                      )}
                    </span>
                    <StudioSelect
                      ariaLabel="选择模型"
                      mono
                      value={model}
                      disabled={!resolvedCatalog.installed && resolvedCatalog.models.length === 0}
                      placeholder={`宿主机未安装 ${harness} CLI`}
                      onChange={(nextM) => {
                        setModel(nextM);
                        const effs = resolvedCatalog.effortsForModel(nextM);
                        if (effs.length > 0 && !effs.includes(effort)) {
                          setEffort(resolvedCatalog.models.find((x) => x.id === nextM)?.defaultEffort || effs[0]);
                        }
                      }}
                      options={resolvedCatalog.models.map((m) => ({
                        value: m.id,
                        label: formatModelOptionLabel(m),
                        mono: true,
                      }))}
                    />
                  </div>
                  <div className="cc-field">
                    <span className="cc-label">推理强度</span>
                    <StudioSelect
                      ariaLabel="选择推理强度"
                      value={effort}
                      onChange={setEffort}
                      options={(supportedEfforts.includes(effort) ? supportedEfforts : [effort, ...supportedEfforts]).map((eff) => ({
                        value: eff,
                        label: EFFORT_LABELS[eff] ?? eff,
                      }))}
                    />
                  </div>
                </div>

                {effectiveMissingCli && selectedHost && (
                  <div className="cc-new-host-cli-alert" role="alert">
                    目标宿主机 {selectedHost.name} 未检测到 {harness.toUpperCase()} CLI，请切换宿主机或模型来源。
                  </div>
                )}
              </div>
            )}

            {/* Layer 2: Progressive Disclosure for Source Import, Team Mode, Isolation, Permission & Watchdog */}
            <details
              className="cc-nt-advanced-box"
              open={advancedOpen || sourceMode !== 'manual' || dispatchMode === 'team'}
              onToggle={(e) => setAdvancedOpen((e.currentTarget as HTMLDetailsElement).open)}
            >
              <summary className="cc-nt-advanced-summary">
                <span className="cc-nt-advanced-title-wrap">
                  <ChevronRightIcon size={14} className="cc-nt-advanced-chev" aria-hidden="true" />
                  <span className="cc-nt-advanced-title">高级配置与导入</span>
                </span>
                <span className="cc-nt-advanced-pills mono">
                  {sourceMode === 'manual' && dispatchMode === 'team' ? '5 角色团队' : '单执行器'}
                  {!isFreeChat ? ` · ${mode === 'worktree' ? 'Worktree' : '主目录'}` : ''}
                  {` · ${getLocalPermissionLabel(effectivePermissionLevel)}`}
                  {watchdogEnabled ? ' · 24h 守护' : ''}
                </span>
              </summary>

              <div className="cc-nt-advanced-body">
                <div className="cc-nt-adv-switches">
                  <div className="cc-segment cc-nt-source-seg" role="group" aria-label="选择任务创建来源">
                    <button
                      type="button"
                      className={sourceMode === 'manual' ? 'active' : ''}
                      aria-pressed={sourceMode === 'manual'}
                      onClick={() => void handleSwitchSourceMode('manual')}
                    >
                      直接新建
                    </button>
                    <button
                      type="button"
                      className={sourceMode === 'issue' ? 'active' : ''}
                      aria-pressed={sourceMode === 'issue'}
                      onClick={() => void handleSwitchSourceMode('issue')}
                    >
                      GitHub Issue
                    </button>
                    <button
                      type="button"
                      className={sourceMode === 'pr' ? 'active' : ''}
                      aria-pressed={sourceMode === 'pr'}
                      onClick={() => void handleSwitchSourceMode('pr')}
                    >
                      PR Review 修复
                    </button>
                  </div>

                  {sourceMode === 'manual' && (
                    <div className="cc-segment cc-nt-dispatch-seg" role="group" aria-label="选择执行编排模式">
                      <button
                        type="button"
                        className={dispatchMode === 'single' ? 'active' : ''}
                        aria-pressed={dispatchMode === 'single'}
                        onClick={() => setDispatchMode('single')}
                      >
                        单个执行器
                      </button>
                      <button
                        type="button"
                        className={dispatchMode === 'team' ? 'active' : ''}
                        aria-pressed={dispatchMode === 'team'}
                        onClick={() => setDispatchMode('team')}
                      >
                        团队模板 (5 角色)
                      </button>
                    </div>
                  )}
                </div>

                {sourceMode === 'issue' ? (
                  <div className="cc-nt-source-list" style={{ display: 'grid', gap: 6, maxHeight: 240, overflowY: 'auto' }}>
                    {!projectId ? (
                      <div style={{ fontSize: 12, color: 'var(--dim)' }}>
                        请先在上方「会话上下文」中选择或新建一个已登记项目，才能读取该仓库的 GitHub Issues。
                      </div>
                    ) : sourceLoading ? (
                      <div style={{ fontSize: 12, color: 'var(--dim)' }}>正在加载项目 GitHub Issues…</div>
                    ) : sourceError ? (
                      <Banner
                        tone="error"
                        action={
                          <Button
                            type="button"
                            size="sm"
                            disabled={sourceLoading}
                            onClick={() => setSourceReloadSeq((s) => s + 1)}
                          >
                            重试
                          </Button>
                        }
                      >
                        {sourceError}
                      </Banner>
                    ) : issues.length === 0 ? (
                      <div style={{ fontSize: 12, color: 'var(--dim)' }}>未找到开放中的 Issue</div>
                    ) : (
                      issues.map((iss) => (
                        <div
                          key={iss.number}
                          style={{
                            padding: '8px 10px',
                            borderRadius: 8,
                            background: 'var(--well)',
                            border: '1px solid var(--hair)',
                            display: 'flex',
                            flexWrap: 'wrap',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: 8,
                            minWidth: 0,
                          }}
                        >
                          <div style={{ minWidth: 0, flex: '1 1 160px' }}>
                            <div style={{ fontSize: 12.5, color: 'var(--ink)', fontWeight: 500, overflowWrap: 'anywhere' }}>
                              #{iss.number} {iss.title}
                            </div>
                            <div style={{ fontSize: 11, color: 'var(--dim)', marginTop: 2 }}>
                              {iss.author || 'author'} · {iss.comments.length} 条评论
                            </div>
                          </div>
                          <Button
                            type="button"
                            size="sm"
                            variant="primary"
                            loading={busy && busyActionKey === `issue:${iss.number}`}
                            loadingLabel="创建中…"
                            disabled={busy || effectiveMissingCli}
                            title={effectiveMissingCli ? `目标宿主机未安装 ${harness.toUpperCase()} CLI` : undefined}
                            onClick={() => void handleCreateFromIssue(iss)}
                          >
                            一键建任务
                          </Button>
                        </div>
                      ))
                    )}
                  </div>
                ) : sourceMode === 'pr' ? (
                  <div style={{ display: 'grid', gap: 8 }}>
                    {!projectId ? (
                      <div style={{ fontSize: 12, color: 'var(--dim)' }}>
                        请先在上方「会话上下文」中选择或新建一个已登记项目，才能读取该仓库的 Pull Request。
                      </div>
                    ) : sourceLoading ? (
                      <div style={{ fontSize: 12, color: 'var(--dim)' }}>正在加载 PR 与 Review 评论…</div>
                    ) : !selectedPr ? (
                      sourceError ? (
                        <Banner
                          tone="error"
                          action={
                            <Button
                              type="button"
                              size="sm"
                              disabled={sourceLoading}
                              onClick={() => setSourceReloadSeq((s) => s + 1)}
                            >
                              重试
                            </Button>
                          }
                        >
                          {sourceError}
                        </Banner>
                      ) : (
                        <div className="cc-nt-source-list" style={{ display: 'grid', gap: 6, maxHeight: 200, overflowY: 'auto' }}>
                          {prs.length === 0 ? (
                            <div style={{ fontSize: 12, color: 'var(--dim)' }}>未找到开放中的 Pull Request</div>
                          ) : (
                            prs.map((pr) => (
                              <button
                                key={pr.number}
                                type="button"
                                className="cc-nav-item cc-nt-pr-row"
                                onClick={() => void handleSelectPr(pr)}
                                style={{ justifyContent: 'space-between', minWidth: 0, background: 'var(--well)', border: '1px solid var(--hair)' }}
                              >
                                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                  #{pr.number} {pr.title}
                                </span>
                                <span
                                  className="mono"
                                  style={{
                                    fontSize: 11,
                                    color: 'var(--dim)',
                                    maxWidth: '42%',
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                    flexShrink: 0,
                                  }}
                                >
                                  {pr.headRefName}
                                </span>
                              </button>
                            ))
                          )}
                        </div>
                      )
                    ) : (
                      <div style={{ display: 'grid', gap: 8 }}>
                        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                          <strong style={{ fontSize: 12.5, color: 'var(--ink)', minWidth: 0, overflowWrap: 'anywhere' }}>
                            PR #{selectedPr.number} ({selectedPr.headRefName})
                          </strong>
                          <div style={{ display: 'flex', gap: 6 }}>
                            {prComments.length > 0 && (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() =>
                                  setSelectedCommentIds(
                                    selectedCommentIds.length === prComments.length ? [] : prComments.map((c) => c.id),
                                  )
                                }
                              >
                                {selectedCommentIds.length === prComments.length ? '取消全选' : '全选'}
                              </Button>
                            )}
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                prCommentsReqSeqRef.current += 1;
                                setSelectedPr(null);
                                setPrComments([]);
                                setSelectedCommentIds([]);
                                setPrCommentsError(null);
                                setSourceLoading(false);
                              }}
                            >
                              切换 PR
                            </Button>
                          </div>
                        </div>
                        {prCommentsError ? (
                          <Banner
                            tone="error"
                            action={
                              <Button
                                type="button"
                                size="sm"
                                disabled={sourceLoading}
                                onClick={() => void handleSelectPr(selectedPr)}
                              >
                                重试
                              </Button>
                            }
                          >
                            {prCommentsError}
                          </Banner>
                        ) : (
                          <div className="cc-nt-source-list" style={{ maxHeight: 160, overflowY: 'auto', display: 'grid', gap: 5 }}>
                            {prComments.map((cm) => {
                              const checked = selectedCommentIds.includes(cm.id);
                              return (
                                <label
                                  key={cm.id}
                                  style={{
                                    display: 'flex',
                                    gap: 8,
                                    alignItems: 'flex-start',
                                    padding: '6px 8px',
                                    borderRadius: 6,
                                    background: 'var(--well)',
                                    border: '1px solid var(--hair)',
                                    fontSize: 12,
                                    cursor: 'pointer',
                                  }}
                                >
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={(e) =>
                                      setSelectedCommentIds((prev) =>
                                        e.target.checked ? [...prev, cm.id] : prev.filter((x) => x !== cm.id),
                                      )
                                    }
                                  />
                                  <div>
                                    <div className="mono" style={{ fontSize: 11, color: 'var(--blue)' }}>
                                      {cm.path ? `${cm.path}:${cm.line || 1}` : cm.kind} · {cm.author || 'reviewer'}
                                    </div>
                                    <div style={{ color: 'var(--text)', marginTop: 2 }}>{cm.body}</div>
                                  </div>
                                </label>
                              );
                            })}
                            {prComments.length === 0 && (
                              <div style={{ fontSize: 12, color: 'var(--dim)' }}>该 PR 暂无 Review 评论</div>
                            )}
                          </div>
                        )}
                        <Button
                          type="button"
                          variant="primary"
                          block
                          loading={busy && busyActionKey === 'pr-fix'}
                          loadingLabel="创建中…"
                          disabled={busy || selectedCommentIds.length === 0 || effectiveMissingCli}
                          onClick={() => void handleCreatePrFixTask()}
                        >
                          创建 PR 评论修复任务 ({selectedCommentIds.length} 条)
                        </Button>
                      </div>
                    )}
                  </div>
                ) : (
                  <>
                    {dispatchMode === 'team' && (
                      <div style={{ display: 'grid', gap: 8, padding: 10, borderRadius: 8, background: 'var(--well)', border: '1px solid var(--hair)' }}>
                        {isFreeChat && (
                          <Banner tone="amber">
                            多角色团队模板需要绑定目标代码仓库，请在上方「会话上下文」中选择或新建一个项目。
                          </Banner>
                        )}
                        {teamsError && (
                          <Banner
                            tone="error"
                            action={
                              <Button type="button" size="sm" onClick={loadTeamTemplates}>
                                重试
                              </Button>
                            }
                          >
                            {teamsError}
                          </Banner>
                        )}
                        <div className="cc-field">
                          <span className="cc-label">选择团队模板</span>
                          <StudioSelect
                            ariaLabel="选择团队模板"
                            value={teamTemplateId}
                            onChange={setTeamTemplateId}
                            options={
                              teamTemplates.length > 0
                                ? teamTemplates.map((tpl) => ({
                                    value: tpl.id,
                                    label: `${tpl.name} (${tpl.roles.length} 角色)`,
                                  }))
                                : [{ value: 'tpl_default_coding_team', label: '默认编码团队' }]
                            }
                          />
                        </div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, fontSize: 11.5, color: 'var(--dim)' }}>
                          {(teamTemplates.find((t) => t.id === teamTemplateId)?.roles ?? []).map((r) => (
                            <span
                              key={r.role}
                              style={{
                                padding: '2px 7px',
                                borderRadius: 6,
                                background: 'var(--surface)',
                                border: '1px solid var(--hair)',
                              }}
                            >
                              {r.label}: <span className="mono">{r.harness}/{r.model}</span>
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    <div className={isFreeChat ? 'cc-nt-grid-2' : 'cc-nt-grid-3'}>
                      <label className="cc-field">
                        <span className="cc-label">会话标题（选填）</span>
                        <input
                          className="cc-input"
                          value={title}
                          onChange={(e) => setTitle(e.target.value)}
                          onKeyDown={(e) => {
                            if ((e.nativeEvent.isComposing || e.keyCode === 229) && e.key === 'Enter') {
                              e.preventDefault();
                            }
                          }}
                          placeholder="留空按首条消息命名"
                        />
                      </label>
                      {!isFreeChat && (
                        <div className="cc-field">
                          <span className="cc-label">工作目录隔离</span>
                          <StudioSelect
                            ariaLabel="工作目录隔离模式"
                            value={mode}
                            onChange={(val) => setMode(val as WorktreeMode)}
                            options={[
                              { value: 'worktree', label: '隔离 Worktree（默认）' },
                              { value: 'main_dir', label: '主目录直写' },
                            ]}
                          />
                        </div>
                      )}
                      <div className="cc-field">
                        <span className="cc-label">本地权限</span>
                        <StudioSelect
                          ariaLabel="选择权限档位"
                          value={effectivePermissionLevel}
                          disabled={dispatchMode === 'team'}
                          onChange={(val) => {
                            permTouchedRef.current = true;
                            setPermissionLevel(val as PermissionLevel);
                          }}
                          options={[
                            { value: 'approve_writes', label: '请求审查（敏感操作前先询问）' },
                            { value: 'auto_in_worktree', label: '自动（工作区内自动运行）' },
                            { value: 'full_auto', label: '极速（无限制运行所有命令；仍拦截关机）' },
                            { value: 'read_only', label: '只读（仅检索与只读命令）' },
                          ]}
                        />
                        {dispatchMode === 'team' && (
                          <FieldHint tone="muted">
                            团队模式权限由所选模板的编排者角色绑定决定，单任务表单不会覆盖。
                          </FieldHint>
                        )}
                        {dispatchMode !== 'team' && permissionLevel === 'full_auto' && (
                          <FieldHint tone="warn">
                            极速模式将无限制自动运行提交、推送与部署命令（仍硬拦截关机/重启），请确保目标仓库有 Git 备份。
                          </FieldHint>
                        )}
                      </div>
                    </div>

                    <label className={`cc-nt-watchdog-toggle ${watchdogEnabled ? 'is-active' : ''}`}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                        <input
                          type="checkbox"
                          checked={watchdogEnabled}
                          onChange={(e) => setWatchdogEnabled(e.target.checked)}
                        />
                        <span>
                          <strong>开启云端 24h 防停守护</strong>
                          <span style={{ display: 'block', fontSize: 11, color: 'var(--dim)' }}>
                            每 3 分钟检查；停在 review 且未输出 [WATCHDOG_DONE] 时由云端自动续跑
                          </span>
                        </span>
                      </span>
                    </label>
                  </>
                )}
              </div>
            </details>
          </div>
        </div>

        {/* Pinned Sticky Footer — Primary Action Always Visible on Mobile & Desktop */}
        <div className="cc-nt-sticky-footer">
          <span className="mono cc-new-model-summary">
            落盘：{selectedHost?.name ?? '未选宿主机'}
            {selectedProject ? ` / ${selectedProject.name}` : '（自由对话）'}
            {' · '}
            {sourceMode === 'manual' && dispatchMode === 'team'
              ? '团队编排'
              : `${selectedChannel ? `${selectedChannel.name} → ` : ''}${harness.toUpperCase()} · ${model || '默认模型'}`}
          </span>
          <div className="cc-ap-confirm-actions">
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={requestClose}>
              取消
            </Button>
            {sourceMode === 'manual' && (
              <Button
                type="submit"
                variant="primary"
                loading={busy && busyActionKey === 'submit'}
                loadingLabel="正在创建…"
                disabled={busy || !hostId || effectiveMissingCli || (dispatchMode === 'team' && isFreeChat)}
              >
                {!selectedHost
                  ? '请先配对宿主机'
                  : !selectedHost.online
                    ? '加入离线队列'
                    : description.trim()
                      ? '创建并发送'
                      : '立即进入对话'}
              </Button>
            )}
          </div>
        </div>
        </form>
      </div>
    </div>
  );
}
