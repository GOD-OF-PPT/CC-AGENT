import type { HarnessKind, PermissionLevel, WorktreeMode } from '@cc-agent/protocol';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CloseIcon } from '../../components/ui/icons';
import {
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  useBackDismiss,
} from '../../lib/mobileTouch';
import {
  githubApi,
  isScratchChatProject,
  projectsApi,
  tasksApi,
  teamsApi,
  type GithubIssueItem,
  type GithubPRCommentItem,
  type GithubPRItem,
  type GithubRepoItem,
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
import { Banner, Button } from '../../components/ui/primitives';

interface NewTaskModalProps {
  open: boolean;
  hosts: HostItem[];
  projects: ProjectItem[];
  modelCatalogs?: StoredHarnessCatalogItem[];
  modelChannels?: ModelChannelItem[];
  modelsRefreshing?: boolean;
  onRefreshModels?: (hostId?: string | null, harness?: HarnessKind) => Promise<void>;
  defaultHostId: string | null;
  defaultProjectId?: string | null;
  onClose: () => void;
  onProjectCreated: (p: ProjectItem) => void;
  onTaskCreated: (t: TaskItem) => void;
}

export function NewTaskModal({
  open,
  hosts,
  projects,
  modelCatalogs = [],
  modelChannels = [],
  modelsRefreshing = false,
  onRefreshModels,
  defaultHostId,
  defaultProjectId,
  onClose,
  onProjectCreated,
  onTaskCreated,
}: NewTaskModalProps) {
  const activeHosts = hosts.filter((h) => !h.revokedAt);
  const [hostId, setHostId] = useState(defaultHostId || activeHosts[0]?.id || '');
  const hostProjects = projects.filter(
    (p) => !isScratchChatProject(p) && (!hostId || p.hostId === hostId),
  );
  const [projectId, setProjectId] = useState(defaultProjectId || '');
  const [showNewProj, setShowNewProj] = useState(false);
  const [showGithubClone, setShowGithubClone] = useState(false);
  const [ghRepos, setGhRepos] = useState<GithubRepoItem[]>([]);
  const [ghLoading, setGhLoading] = useState(false);
  const [sourceMode, setSourceMode] = useState<'manual' | 'issue' | 'pr'>('manual');
  const [issues, setIssues] = useState<GithubIssueItem[]>([]);
  const [prs, setPrs] = useState<GithubPRItem[]>([]);
  const [selectedPr, setSelectedPr] = useState<GithubPRItem | null>(null);
  const [prComments, setPrComments] = useState<GithubPRCommentItem[]>([]);
  const [selectedCommentIds, setSelectedCommentIds] = useState<string[]>([]);
  const [sourceLoading, setSourceLoading] = useState(false);
  const [projName, setProjName] = useState('');
  const [projPath, setProjPath] = useState('');

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [dispatchMode, setDispatchMode] = useState<'single' | 'team'>('single');
  const [teamTemplates, setTeamTemplates] = useState<TeamTemplateItem[]>([]);
  const [teamTemplateId, setTeamTemplateId] = useState<string>('tpl_default_coding_team');
  const [harness, setHarness] = useState<HarnessKind>('codex');
  const [channelId, setChannelId] = useState<string | null>(null);
  const [model, setModel] = useState(EMERGENCY_BASELINES.codex.model);
  const [effort, setEffort] = useState(EMERGENCY_BASELINES.codex.effort);
  const [mode, setMode] = useState<WorktreeMode>('worktree');
  const [permissionLevel, setPermissionLevel] = useState<PermissionLevel>('auto_in_worktree');
  const [listening, setListening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

  useBackDismiss(open, onClose, 'new-task-modal');

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    const cleanups: Array<() => void> = [];
    if (backdropRef.current) cleanups.push(attachBackdropTouchLock(backdropRef.current));
    if (cardRef.current) {
      cleanups.push(
        attachTouchScrollGuard(cardRef.current, {
          verticalScrollSelectors: ['.v3-new-task-body'],
          allowSelfVerticalScroll: true,
        }),
      );
    }
    return () => {
      window.removeEventListener('keydown', onKey);
      for (const fn of cleanups) fn();
    };
  }, [open, busy, onClose]);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (defaultProjectId) {
      const targetProj = projects.find((p) => p.id === defaultProjectId && !isScratchChatProject(p));
      if (targetProj) {
        setHostId(targetProj.hostId);
        setProjectId(targetProj.id);
        return;
      }
    }
    const nextHost =
      defaultHostId ||
      activeHosts.find((h) => h.online)?.id ||
      activeHosts[0]?.id ||
      '';
    if (nextHost) setHostId(nextHost);
    // Default to free-chat ('') unless a concrete project was explicitly requested
    setProjectId('');
  }, [open, defaultHostId, defaultProjectId, projects]);

  useEffect(() => {
    if (!open) return;
    teamsApi
      .list()
      .then((res) => {
        setTeamTemplates(res.items);
        if (res.items[0] && !res.items.some((t) => t.id === teamTemplateId)) {
          setTeamTemplateId(res.items[0].id);
        }
      })
      .catch(() => {});
  }, [open, teamTemplateId]);

  const enabledChannels = modelChannels.filter((c) => c.enabled);
  const selectedChannel = channelId ? modelChannels.find((c) => c.id === channelId) ?? null : null;
  const resolvedCatalog = selectedChannel
    ? resolveChannelModels(selectedChannel, model)
    : resolveHarnessModels(modelCatalogs, hostId, harness, model);
  const supportedEfforts = resolvedCatalog.effortsForModel(model);

  if (!open) return null;

  function handleExecutorTargetChange(raw: string) {
    if (raw.startsWith('channel:')) {
      const cid = raw.slice('channel:'.length);
      const ch = modelChannels.find((c) => c.id === cid);
      if (!ch) return;
      setChannelId(ch.id);
      setHarness(ch.carrierHarness);
      const nextCat = resolveChannelModels(ch);
      setModel(nextCat.defaultModel);
      setEffort(nextCat.defaultEffort);
      return;
    }
    const next = (raw.replace(/^builtin:/, '') || 'codex') as HarnessKind;
    setChannelId(null);
    setHarness(next);
    const nextCat = resolveHarnessModels(modelCatalogs, hostId, next);
    setModel(nextCat.defaultModel);
    setEffort(nextCat.defaultEffort);
  }

  function triggerVoiceInput() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) {
      setError('当前浏览器不支持 Web Speech API，请直接使用键盘输入或 iOS 系统语音听写。');
      return;
    }
    const rec = new SR();
    rec.lang = 'zh-CN';
    rec.interimResults = false;
    setListening(true);
    rec.onresult = (ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => {
      const text = ev.results?.[0]?.[0]?.transcript || '';
      if (text) setDescription((prev) => (prev ? `${prev}\n${text}` : text));
    };
    rec.onend = () => setListening(false);
    rec.onerror = () => setListening(false);
    rec.start();
  }

  async function handleLoadGithubRepos() {
    if (!hostId) return;
    setShowGithubClone((v) => !v);
    if (!showGithubClone && ghRepos.length === 0) {
      setGhLoading(true);
      setError(null);
      try {
        const res = await githubApi.listRepos(hostId);
        setGhRepos(res.items);
      } catch (err) {
        setError(err instanceof Error ? err.message : '无法加载 GitHub 仓库列表（请确认主机已登录 gh CLI）');
      } finally {
        setGhLoading(false);
      }
    }
  }

  async function handleCloneGithubRepo(repo: GithubRepoItem) {
    if (!hostId) return;
    setBusy(true);
    setError(null);
    try {
      const created = await githubApi.cloneRepo({
        hostId,
        nameWithOwner: repo.nameWithOwner,
        repoName: repo.name,
      });
      onProjectCreated(created);
      setProjectId(created.id);
      setShowGithubClone(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'GitHub 克隆失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleSwitchSourceMode(next: 'manual' | 'issue' | 'pr') {
    setSourceMode(next);
    if (next === 'manual') return;
    const pid = projectId || hostProjects[0]?.id;
    if (!pid) {
      setError('导入 GitHub Issue / PR 需要先选择一个已登记的 Git 仓库项目。');
      return;
    }
    if (!projectId && pid) {
      setProjectId(pid);
    }
    setSourceLoading(true);
    setError(null);
    try {
      if (next === 'issue') {
        const res = await githubApi.listIssues(pid);
        setIssues(res.items);
      } else if (next === 'pr') {
        const res = await githubApi.listPrs(pid);
        setPrs(res.items);
        setSelectedPr(null);
        setPrComments([]);
        setSelectedCommentIds([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取 GitHub 数据失败');
    } finally {
      setSourceLoading(false);
    }
  }

  async function handleCreateFromIssue(issue: GithubIssueItem) {
    const pid = projectId || hostProjects[0]?.id;
    if (!pid) return;
    setBusy(true);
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
      setError(err instanceof Error ? err.message : 'Issue 转任务失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleSelectPr(pr: GithubPRItem) {
    const pid = projectId || hostProjects[0]?.id;
    if (!pid) return;
    setSelectedPr(pr);
    setSourceLoading(true);
    setError(null);
    try {
      const res = await githubApi.listPrComments(pid, pr.number);
      setPrComments(res.comments);
      setSelectedCommentIds(res.comments.map((c) => c.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取 PR 评论失败');
    } finally {
      setSourceLoading(false);
    }
  }

  async function handleCreatePrFixTask() {
    const pid = projectId || hostProjects[0]?.id;
    if (!pid || !selectedPr) return;
    const picked = prComments.filter((c) => selectedCommentIds.includes(c.id));
    if (picked.length === 0) {
      setError('请至少勾选一条 PR Review 评论');
      return;
    }
    setBusy(true);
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
      setError(err instanceof Error ? err.message : '创建 PR 评论修复任务失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleQuickRegisterProject() {
    if (!hostId || !projName.trim() || !projPath.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const created = await projectsApi.create({
        hostId,
        name: projName.trim(),
        repoPath: projPath.trim(),
      });
      onProjectCreated(created);
      setProjectId(created.id);
      setShowNewProj(false);
      setProjName('');
      setProjPath('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '登记项目失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const pid = projectId.trim() || null;
    const isFreeChat = !pid;
    if (isFreeChat && !hostId) {
      setError('请先选择一台宿主机，或在「设置」中配对宿主机。');
      return;
    }
    if (dispatchMode === 'team' && isFreeChat) {
      setError('多角色团队模板编排需要绑定一个目标项目，请在上方「项目」中选择仓库。');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = await tasksApi.create(
        dispatchMode === 'team'
          ? {
              projectId: pid!,
              title: title.trim() || description.trim().slice(0, 48) || '团队协同编码任务',
              description: description.trim(),
              mode,
              permissionLevel,
              teamTemplateId,
              role: 'orchestrator',
              asyncStart: true,
            }
          : {
              ...(pid ? { projectId: pid } : { hostId, chatOnly: true }),
              title: title.trim() || description.trim().slice(0, 48) || (isFreeChat ? '自由对话' : '新会话'),
              description: description.trim(),
              mode: isFreeChat ? 'main_dir' : mode,
              harness,
              ...(channelId ? { channelId } : {}),
              model,
              effort,
              permissionLevel,
              asyncStart: true,
            },
      );
      onTaskCreated(created);
      setTitle('');
      setDescription('');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建会话失败');
    } finally {
      setBusy(false);
    }
  }

  const selectedHost = activeHosts.find((h) => h.id === hostId);
  const isFreeChat = !projectId;

  return (
    <div
      ref={backdropRef}
      role="dialog"
      aria-modal="true"
      aria-label={isFreeChat ? '新建对话' : '新建会话与任务'}
      className="v3-modal-backdrop v3-new-task-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={cardRef} className="v3-modal-card v3-new-task-card">
        <div className="v3-modal-head v3-new-task-head">
          <div style={{ minWidth: 0, flex: '1 1 auto' }}>
            <h2 className="cc-card-title" style={{ margin: 0 }}>
              {isFreeChat ? '新建对话' : '新建会话 / 编码任务'}
            </h2>
            <p className="cc-card-subtitle" style={{ margin: '2px 0 0' }}>
              {selectedHost?.online
                ? isFreeChat
                  ? `将在 ${selectedHost.name} 直接开启自由对话（无需 Git 仓库或 Worktree）`
                  : `将在 ${selectedHost.name} 启动会话（Git 仓库支持隔离 worktree，非 Git 目录自动直连）`
                : '目标主机当前离线，会话将进入离线排队并在重连后自动就绪'}
            </p>
          </div>
          <button
            type="button"
            className="v3-modal-close-btn"
            title="关闭 (Esc)"
            aria-label="关闭"
            onClick={onClose}
          >
            <CloseIcon size={15} />
          </button>
        </div>

        <div className="v3-new-task-body">
        {error && (
          <div style={{ marginBottom: 12 }}>
            <Banner tone="error">{error}</Banner>
          </div>
        )}

        <form onSubmit={handleSubmit} style={{ display: 'grid', gap: 12 }}>
          <div className="cc-nt-grid-2">
            <label className="cc-field">
              <span className="cc-label">宿主机</span>
              <select className="cc-input" value={hostId} onChange={(e) => setHostId(e.target.value)}>
                {activeHosts.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.name} ({h.os}) · {h.online ? '在线' : '离线'}
                  </option>
                ))}
              </select>
            </label>

            <div className="cc-field">
              <div className="cc-label" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                <span>项目</span>
                <span style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="cc-mini-btn"
                    onClick={() => setShowNewProj((v) => !v)}
                  >
                    + 本地仓库
                  </button>
                  <button
                    type="button"
                    className="cc-mini-btn"
                    onClick={() => void handleLoadGithubRepos()}
                  >
                    + GitHub 克隆
                  </button>
                </span>
              </div>
              <select
                className="cc-input"
                value={projectId}
                onChange={(e) => {
                  setProjectId(e.target.value);
                  setError(null);
                }}
              >
                <option value="">自由对话（暂不绑定项目，无需 Git 仓库）</option>
                {hostProjects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {showGithubClone && (
            <div style={{ padding: 10, borderRadius: 8, background: 'var(--well)', border: '1px solid var(--hair)', display: 'grid', gap: 6 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong style={{ fontSize: 12, color: 'var(--ink)' }}>从 GitHub 克隆到主机托管目录</strong>
                <span className="mono" style={{ fontSize: 10.5, color: 'var(--dim)' }}>
                  {selectedHost?.cloneRoot || '默认目录'}
                </span>
              </div>
              {ghLoading ? (
                <div style={{ fontSize: 12, color: 'var(--dim)' }}>正在通过主机 gh CLI 读取仓库列表…</div>
              ) : ghRepos.length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--dim)' }}>暂无可列出的仓库</div>
              ) : (
                <div style={{ maxHeight: 160, overflowY: 'auto', display: 'grid', gap: 4 }}>
                  {ghRepos.map((r) => (
                    <div
                      key={r.nameWithOwner}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '6px 8px',
                        borderRadius: 6,
                        background: 'var(--bg)',
                        border: '1px solid var(--hair)',
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div className="mono" style={{ fontSize: 12, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {r.nameWithOwner}
                        </div>
                        {r.description && (
                          <div style={{ fontSize: 11, color: 'var(--dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {r.description}
                          </div>
                        )}
                      </div>
                      <Button type="button" size="sm" variant="primary" disabled={busy} onClick={() => void handleCloneGithubRepo(r)}>
                        克隆
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {showNewProj && (
            <div style={{ padding: 10, borderRadius: 8, background: 'var(--well)', border: '1px solid var(--hair)', display: 'grid', gap: 8 }}>
              <div className="cc-nt-grid-2">
                <input className="cc-input" value={projName} onChange={(e) => setProjName(e.target.value)} placeholder="项目名称（如 CC-AGENT）" />
                <input className="cc-input mono" value={projPath} onChange={(e) => setProjPath(e.target.value)} placeholder="本地路径（如 E:/githome/CC-AGENT）" />
              </div>
              <div>
                <Button type="button" size="sm" variant="primary" disabled={busy} onClick={handleQuickRegisterProject}>
                  确认登记仓库
                </Button>
              </div>
            </div>
          )}

          <div className="cc-segment" style={{ justifySelf: 'start' }}>
            <button
              type="button"
              className={sourceMode === 'manual' ? 'active' : ''}
              onClick={() => void handleSwitchSourceMode('manual')}
            >
              手动创建
            </button>
            <button
              type="button"
              className={sourceMode === 'issue' ? 'active' : ''}
              onClick={() => void handleSwitchSourceMode('issue')}
            >
              GitHub Issue
            </button>
            <button
              type="button"
              className={sourceMode === 'pr' ? 'active' : ''}
              onClick={() => void handleSwitchSourceMode('pr')}
            >
              PR Review 修复
            </button>
          </div>

          {sourceMode === 'issue' ? (
            <div style={{ display: 'grid', gap: 6, maxHeight: 260, overflowY: 'auto' }}>
              {sourceLoading ? (
                <div style={{ fontSize: 12, color: 'var(--dim)' }}>正在加载项目 GitHub Issues…</div>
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
                    <Button type="button" size="sm" variant="primary" disabled={busy} onClick={() => void handleCreateFromIssue(iss)}>
                      一键建任务
                    </Button>
                  </div>
                ))
              )}
            </div>
          ) : sourceMode === 'pr' ? (
            <div style={{ display: 'grid', gap: 8 }}>
              {sourceLoading ? (
                <div style={{ fontSize: 12, color: 'var(--dim)' }}>正在加载 PR 与 Review 评论…</div>
              ) : !selectedPr ? (
                <div style={{ display: 'grid', gap: 6, maxHeight: 220, overflowY: 'auto' }}>
                  {prs.length === 0 ? (
                    <div style={{ fontSize: 12, color: 'var(--dim)' }}>未找到开放中的 Pull Request</div>
                  ) : (
                    prs.map((pr) => (
                      <button
                        key={pr.number}
                        type="button"
                        className="cc-nav-item"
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
              ) : (
                <div style={{ display: 'grid', gap: 8 }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                    <strong style={{ fontSize: 12.5, color: 'var(--ink)', minWidth: 0, overflowWrap: 'anywhere' }}>
                      PR #{selectedPr.number} ({selectedPr.headRefName})
                    </strong>
                    <div style={{ display: 'flex', gap: 6 }}>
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
                      <Button type="button" size="sm" variant="ghost" onClick={() => setSelectedPr(null)}>
                        切换 PR
                      </Button>
                    </div>
                  </div>
                  <div style={{ maxHeight: 180, overflowY: 'auto', display: 'grid', gap: 5 }}>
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
                  <Button
                    type="button"
                    variant="primary"
                    block
                    disabled={busy || selectedCommentIds.length === 0}
                    onClick={() => void handleCreatePrFixTask()}
                  >
                    创建 PR 评论修复任务 ({selectedCommentIds.length} 条)
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <>
          <label className="cc-field">
            <span className="cc-label">会话标题（选填）</span>
            <input
              className="cc-input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="留空则默认「自由对话」，并在发送首条消息后自动命名"
            />
          </label>

          <div style={{ display: 'flex', gap: 6 }}>
            <Button
              type="button"
              size="sm"
              variant={dispatchMode === 'single' ? 'primary' : 'ghost'}
              onClick={() => setDispatchMode('single')}
            >
              单个执行器
            </Button>
            <Button
              type="button"
              size="sm"
              variant={dispatchMode === 'team' ? 'primary' : 'ghost'}
              onClick={() => setDispatchMode('team')}
            >
              团队模板 (5 角色编排)
            </Button>
          </div>

          {dispatchMode === 'team' ? (
            <div style={{ display: 'grid', gap: 8, padding: 10, borderRadius: 8, background: 'var(--well)', border: '1px solid var(--hair)' }}>
              <label className="cc-field">
                <span className="cc-label">选择团队模板</span>
                <select className="cc-input" value={teamTemplateId} onChange={(e) => setTeamTemplateId(e.target.value)}>
                  {teamTemplates.map((tpl) => (
                    <option key={tpl.id} value={tpl.id}>
                      {tpl.name} ({tpl.roles.length} 角色)
                    </option>
                  ))}
                  {teamTemplates.length === 0 && <option value="tpl_default_coding_team">默认编码团队</option>}
                </select>
              </label>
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
          ) : (
            <div style={{ display: 'grid', gap: 10 }}>
              <div className="cc-nt-grid-3">
                <label className="cc-field">
                  <span className="cc-label">模型来源（CLI / 渠道）</span>
                  <select
                    className="cc-input"
                    value={channelId ? `channel:${channelId}` : `builtin:${harness}`}
                    onChange={(e) => handleExecutorTargetChange(e.target.value)}
                  >
                    <optgroup label="内置订阅 CLI">
                      <option value="builtin:codex">Codex</option>
                      <option value="builtin:claude">Claude Code</option>
                      <option value="builtin:droid">Factory Droid</option>
                      <option value="builtin:antigravity">Antigravity</option>
                      <option value="builtin:dsh">DeepSeek (dsh)</option>
                    </optgroup>
                    {enabledChannels.length > 0 && (
                      <optgroup label="自定义模型渠道">
                        {enabledChannels.map((ch) => (
                          <option key={ch.id} value={`channel:${ch.id}`}>
                            {ch.name} (默认 {ch.carrierHarness})
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </label>
                <label className="cc-field">
                  <span className="cc-label" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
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
                  <select
                    className="cc-input mono"
                    value={model}
                    disabled={!resolvedCatalog.installed && resolvedCatalog.models.length === 0}
                    onChange={(e) => {
                      const nextM = e.target.value;
                      setModel(nextM);
                      const effs = resolvedCatalog.effortsForModel(nextM);
                      if (effs.length > 0 && !effs.includes(effort)) {
                        setEffort(resolvedCatalog.models.find((x) => x.id === nextM)?.defaultEffort || effs[0]);
                      }
                    }}
                  >
                    {resolvedCatalog.models.length === 0 ? (
                      <option value="">宿主机未安装 {harness} CLI</option>
                    ) : (
                      resolvedCatalog.models.map((m) => (
                        <option key={m.id} value={m.id}>
                          {formatModelOptionLabel(m)}
                        </option>
                      ))
                    )}
                  </select>
                </label>
                <label className="cc-field">
                  <span className="cc-label">推理强度</span>
                  <select className="cc-input" value={effort} onChange={(e) => setEffort(e.target.value)}>
                    {(supportedEfforts.includes(effort) ? supportedEfforts : [effort, ...supportedEfforts]).map((eff) => (
                      <option key={eff} value={eff}>
                        {EFFORT_LABELS[eff] ?? eff}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {selectedChannel && (
                <label className="cc-field">
                  <span className="cc-label">会话落于 Harness（通过宿主机本地桥接支持任意承载 CLI）</span>
                  <select
                    className="cc-input"
                    value={harness === 'codex' || harness === 'claude' || harness === 'droid' ? harness : selectedChannel.carrierHarness}
                    onChange={(e) => setHarness(e.target.value as HarnessKind)}
                  >
                    <option value="codex">Codex CLI</option>
                    <option value="claude">Claude Code</option>
                    <option value="droid">Factory Droid</option>
                  </select>
                </label>
              )}
            </div>
          )}

          <div className="cc-nt-grid-2">
            {!isFreeChat && (
              <label className="cc-field">
                <span className="cc-label">工作目录隔离</span>
                <select className="cc-input" value={mode} onChange={(e) => setMode(e.target.value as WorktreeMode)}>
                  <option value="worktree">隔离 Worktree（Git 仓库默认，非 Git 自动直连）</option>
                  <option value="main_dir">主目录模式（单任务直写）</option>
                </select>
              </label>
            )}
            <label className="cc-field">
              <span className="cc-label">权限档位</span>
              <select
                className="cc-input"
                value={permissionLevel}
                onChange={(e) => setPermissionLevel(e.target.value as PermissionLevel)}
              >
                <option value="read_only">只读模式</option>
                <option value="approve_writes">写操作需审批</option>
                <option value="auto_in_worktree">worktree 内自动（默认）</option>
                <option value="full_auto">完全放开（仍拦截关机）</option>
              </select>
            </label>
          </div>

          <label className="cc-field">
            <span className="cc-label" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>初始消息 / 任务指令（选填）</span>
              <Button type="button" size="sm" variant="ghost" onClick={triggerVoiceInput}>
                {listening ? '正在听写…' : '语音输入'}
              </Button>
            </span>
            <textarea
              className="cc-input"
              style={{ height: 96, padding: 10, resize: 'vertical' }}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="留空则直接进入空白对话页随时开聊；或先写下你的问题/任务目标…"
            />
          </label>

          <Button type="submit" variant="primary" block disabled={busy}>
            {busy
              ? '正在创建…'
              : !selectedHost?.online
                ? '加入离线队列'
                : description.trim()
                  ? '创建并发送'
                  : '立即进入对话'}
          </Button>
            </>
          )}
        </form>
        </div>
      </div>
    </div>
  );
}
