import type {
  ApprovalDecisionKind,
  HarnessKind,
  PermissionLevel,
  WorktreeMode,
} from '@cc-agent/protocol';
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { MarkdownContent } from '../../components/ui/MarkdownContent';
import { Badge, Banner, Button, HarnessBadge, StatusDot } from '../../components/ui/primitives';
import {
  externalApi,
  tasksApi,
  type ExternalSessionItem,
  type ExternalSessionPreviewResponse,
  type HostItem,
  type ProjectItem,
  type TaskDetailResponse,
  type TaskItem,
} from '../../lib/api';
import type { CloudWSClient } from '../../lib/ws';
import { ApprovalCard } from '../approvals/ApprovalSheet';
import { matchExternalToProject, type WorkbenchSelection } from './sessionGrouping';
import {
  WorkspaceInspectorDock,
  type InspectorTab,
  type InspectorTarget,
} from './WorkspaceInspectorDock';

const MODEL_DEFAULTS: Record<HarnessKind, { model: string; effort: string }> = {
  codex: { model: 'gpt-6.2-sol', effort: 'xhigh' },
  claude: { model: 'opus', effort: 'high' },
  droid: { model: 'claude-opus-5-5', effort: 'high' },
  antigravity: { model: 'gemini4-carbon', effort: 'high' },
  pty: { model: '', effort: '' },
};

const QUICK_PROMPTS = [
  '梳理当前项目的整体目录架构、核心入口与构建脚本',
  '检查当前仓库的未提交改动与潜在问题，给出改进建议',
  '运行当前项目的测试套件，分析并修复存在的错误',
];

interface WorkbenchPageProps {
  selection: WorkbenchSelection;
  detail: TaskDetailResponse | null;
  hosts: HostItem[];
  projects: ProjectItem[];
  tasks: TaskItem[];
  externalSessions: ExternalSessionItem[];
  selectedHostId: string | null;
  ws: CloudWSClient | null;
  theme: 'dark' | 'light';
  onSelectHost: (hostId: string) => void;
  onSelectSession: (next: WorkbenchSelection) => void;
  onRefreshWorkspace: () => Promise<void>;
  onRefreshDetail: () => Promise<void>;
  onDecideApproval: (id: string, decision: ApprovalDecisionKind, note?: string) => Promise<void>;
  onTakeoverExternal: (ext: ExternalSessionItem, initialPrompt?: string) => Promise<void>;
  onTaskCreated: (task: TaskItem) => void;
  onOpenDiffReview: () => void;
  onOpenPlanApproval?: () => void;
  onOpenTimeline?: () => void;
  onOpenNewTask: (projectId?: string | null) => void;
}

export function WorkbenchPage({
  selection,
  detail,
  hosts,
  projects,
  tasks,
  externalSessions,
  selectedHostId,
  ws,
  theme,
  onSelectHost,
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
  const [attachments, setAttachments] = useState<Array<{ name: string; mimeType: string; dataBase64: string }>>([]);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('files');
  const [requestedPreviewPath, setRequestedPreviewPath] = useState<string | null>(null);
  const [switchOpen, setSwitchOpen] = useState(false);
  const [switchTarget, setSwitchTarget] = useState<HarnessKind>('droid');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const feedEndRef = useRef<HTMLDivElement | null>(null);

  // Inline new-session composer controls
  const [draftProjectId, setDraftProjectId] = useState<string>('');
  const [draftHarness, setDraftHarness] = useState<HarnessKind>('codex');
  const [draftModel, setDraftModel] = useState(MODEL_DEFAULTS.codex.model);
  const [draftEffort, setDraftEffort] = useState(MODEL_DEFAULTS.codex.effort);
  const [draftMode, setDraftMode] = useState<WorktreeMode>('worktree');
  const [draftPerm, setDraftPerm] = useState<PermissionLevel>('auto_in_worktree');

  // External session live preview state
  const [extPreview, setExtPreview] = useState<ExternalSessionPreviewResponse | null>(null);
  const [extLoading, setExtLoading] = useState(false);
  const [extError, setExtError] = useState<string | null>(null);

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

  const draftProject =
    projects.find((p) => p.id === draftProjectId) ?? projects[0] ?? null;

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
  }, [selection.kind, detail, activeTask, activeTaskProject, selectedExternal, extPreview?.item, activeExternalProject, draftProject]);

  function handleOpenFileFromChat(filePath: string) {
    setInspectorOpen(true);
    setInspectorTab('files');
    setRequestedPreviewPath(filePath);
  }

  async function handleAttachFile(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    for (const f of files) {
      const buf = await f.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      setAttachments((prev) => [
        ...prev,
        { name: f.name, mimeType: f.type || 'application/octet-stream', dataBase64: btoa(bin) },
      ]);
    }
    e.target.value = '';
  }

  async function handleSendTaskMessage() {
    if (!activeTask) return;
    if (!prompt.trim() && attachments.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      await tasksApi.sendMessage(
        activeTask.id,
        prompt.trim() || '请查看附件',
        attachments.length ? attachments : undefined,
      );
      setPrompt('');
      setAttachments([]);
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
      await onTakeoverExternal(extPreview?.item ?? selectedExternal, prompt.trim() || undefined);
      setPrompt('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '接管外部会话失败');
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
    if (!text) {
      setError('请先输入指令内容。');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = await tasksApi.create({
        projectId: pid,
        title: text.slice(0, 56),
        description: text,
        mode: draftMode,
        harness: draftHarness,
        model: draftModel,
        effort: draftEffort,
        permissionLevel: draftPerm,
      });
      setPrompt('');
      onTaskCreated(created);
      await onRefreshWorkspace();
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建任务失败');
    } finally {
      setBusy(false);
    }
  }

  function handleComposerKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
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

  // Group contiguous task delta events into readable messages
  const taskMessages = useMemo(() => {
    if (!detail || selection.kind !== 'task') return [];
    const out: Array<{ id: string; role: string; text: string; kind: string }> = [];
    for (const ev of detail.events) {
      const p = ev.payload ?? {};
      if (ev.eventType === 'message') {
        const role = p.role === 'user' ? 'user' : 'assistant';
        const text = String(p.text ?? '');
        const last = out[out.length - 1];
        if (role === 'assistant' && p.delta && last && last.role === 'assistant' && last.kind === 'message') {
          last.text += text;
        } else {
          out.push({ id: ev.id, role, text, kind: 'message' });
        }
      } else if (ev.eventType === 'reasoning') {
        const text = String(p.text ?? '');
        const last = out[out.length - 1];
        if (last && last.kind === 'reasoning') {
          last.text += text;
        } else {
          out.push({ id: ev.id, role: 'assistant', text, kind: 'reasoning' });
        }
      } else if (ev.eventType === 'tool_call' || ev.eventType === 'tool_result' || ev.eventType === 'error') {
        out.push({ id: ev.id, role: 'system', text: JSON.stringify(p), kind: ev.eventType });
      }
    }
    return out;
  }, [detail, selection.kind]);

  const activeHost =
    hosts.find((h) => h.id === (activeTask?.hostId ?? selectedExternal?.hostId ?? draftProject?.hostId ?? selectedHostId)) ??
    hosts.find((h) => !h.revokedAt) ??
    null;

  return (
    <div className={`cc-ide-workspace ${inspectorOpen ? '' : 'dock-collapsed'}`}>
      {/* CENTER COLUMN: Unified Session Header + Markdown Feed + Active Bottom Composer */}
      <section className="cc-center-pane">
        {selection.kind === 'task' && activeTask && detail ? (
          <>
            {/* Compact Task Header Bar */}
            <header className="cc-session-bar">
              <div className="cc-session-bar-left">
                <HarnessBadge kind={activeTask.harness} />
                <h1 className="cc-session-title">{activeTask.title}</h1>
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
                <Button type="button" size="sm" variant="ghost" onClick={onOpenDiffReview}>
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

            {error && (
              <div style={{ padding: '8px 16px 0' }}>
                <Banner tone="error">{error}</Banner>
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

            {/* Task Conversation Feed */}
            <div className="cc-feed cc-ide-feed">
              {taskMessages.length === 0 ? (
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
                  ) : m.kind === 'tool_call' || m.kind === 'tool_result' ? (
                    <details key={m.id} className="cc-msg-tool">
                      <summary className="mono">
                        {m.kind === 'tool_call' ? '⚙ 工具调用' : '✓ 工具结果'}
                      </summary>
                      <pre className="mono">{m.text}</pre>
                    </details>
                  ) : m.kind === 'error' ? (
                    <Banner key={m.id} tone="error">{m.text}</Banner>
                  ) : (
                    <article key={m.id} className={`cc-msg ${m.role === 'user' ? 'user' : 'assistant'}`}>
                      <div className="cc-msg-role">
                        <span>{m.role === 'user' ? '你' : activeTask.harness.toUpperCase()}</span>
                        <span className="mono" style={{ opacity: 0.65 }}>{activeTask.model}</span>
                      </div>
                      <MarkdownContent text={m.text} onOpenFilePath={handleOpenFileFromChat} />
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
                <ApprovalCard key={ap.id} approval={ap} onDecide={onDecideApproval} />
              ))}
              <div ref={feedEndRef} />
            </div>

            {/* Bottom Task Composer (first textarea in DOM) */}
            <div className="cc-ide-composer">
              {attachments.length > 0 && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
                  {attachments.map((att, idx) => (
                    <Badge key={idx} tone="blue">{att.name}</Badge>
                  ))}
                </div>
              )}
              <textarea
                className="cc-composer-input"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={handleComposerKeyDown}
                placeholder={`向 ${activeTask.harness} 发送指令（Cmd/Ctrl + Enter 发送）…`}
              />
              <div className="cc-composer-bar">
                <div className="cc-composer-left">
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    style={{ display: 'none' }}
                    onChange={handleAttachFile}
                  />
                  <button type="button" className="cc-mini-btn" onClick={() => fileInputRef.current?.click()}>
                    + 附件
                  </button>
                  <span className="cc-composer-chip mono">{activeTask.model} · {activeTask.effort}</span>
                  <span className="cc-composer-chip">{activeTask.permissionLevel}</span>
                </div>
                <div className="cc-composer-right">
                  <span className="mono" style={{ fontSize: 11, color: 'var(--quiet)' }}>⌘↵</span>
                  {activeTask.status === 'running' && (
                    <Button type="button" size="sm" variant="danger" disabled={busy} onClick={handleInterrupt}>
                      中断
                    </Button>
                  )}
                  <Button type="button" size="sm" variant="primary" disabled={busy} onClick={handleSendTaskMessage}>
                    发送
                  </Button>
                </div>
              </div>
            </div>
          </>
        ) : selection.kind === 'external' && selectedExternal ? (
          <>
            {/* Compact External Local CLI Session Header */}
            <header className="cc-session-bar">
              <div className="cc-session-bar-left">
                <HarnessBadge kind={(extPreview?.item ?? selectedExternal).harness} />
                <h1 className="cc-session-title">{(extPreview?.item ?? selectedExternal).title}</h1>
                <Badge tone="default">本地历史</Badge>
                {(extPreview?.item ?? selectedExternal).activeWriting && (
                  <Badge tone="amber">活跃写入中</Badge>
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

            {/* External Conversation Stream with Full Markdown & Clickable File Chips */}
            <div className="cc-feed cc-ide-feed">
              {extLoading && (!extPreview || extPreview.messages.length === 0) ? (
                <div className="cc-feed-empty">正在从宿主机实时解析历史对话记录…</div>
              ) : !extPreview || extPreview.messages.length === 0 ? (
                <div className="cc-feed-empty">
                  暂未解析到可读历史消息（可能因本地会话文件格式特殊或宿主机离线）。你可以直接在下方输入框发送新指令，通过原生 Resume 接管此会话继续执行。
                </div>
              ) : (
                extPreview.messages.map((m, idx) =>
                  m.role === 'tool' || m.role === 'system' ? (
                    <details key={`${idx}-${m.role}`} className="cc-msg-tool">
                      <summary className="mono">
                        {m.role === 'tool' ? '⚙ 工具调用' : 'ℹ 系统上下文'}
                      </summary>
                      <pre className="mono">{m.text}</pre>
                    </details>
                  ) : (
                    <article key={`${idx}-${m.role}`} className={`cc-msg ${m.role === 'user' ? 'user' : 'assistant'}`}>
                      <div className="cc-msg-role">
                        <span>{m.role === 'user' ? '用户' : selectedExternal.harness.toUpperCase()}</span>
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
                      <MarkdownContent text={m.text} onOpenFilePath={handleOpenFileFromChat} />
                    </article>
                  ),
                )
              )}
            </div>

            {/* Bottom Seamless Resume-on-Send Composer */}
            <div className="cc-ide-composer">
              <textarea
                className="cc-composer-input"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={handleComposerKeyDown}
                placeholder={`继续向该 ${selectedExternal.harness} 历史会话发送指令——发送时将自动原生 Resume 接管到工作台（Cmd/Ctrl + Enter）…`}
              />
              <div className="cc-composer-bar">
                <div className="cc-composer-left">
                  <span className="cc-composer-chip">原生 Resume 接管</span>
                  <span className="cc-composer-chip mono">{selectedExternal.externalId.slice(0, 12)}</span>
                </div>
                <div className="cc-composer-right">
                  <span className="mono" style={{ fontSize: 11, color: 'var(--quiet)' }}>⌘↵</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    disabled={busy}
                    onClick={() => void handleResumeExternalWithPrompt()}
                  >
                    {busy ? '接管中…' : '接管并发送'}
                  </Button>
                </div>
              </div>
            </div>
          </>
        ) : (
          <>
            {/* INLINE NEW SESSION / PROJECT WORKSPACE MODE */}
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
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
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
                    ? `右侧已同步挂载 ${draftProject.repoPath} 的实时目录树；在下方直接选择执行器并输入指令即可启动，或从左侧任意历史会话点击进入预览并无缝接管。`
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

            {/* Bottom Inline New-Session Composer */}
            <div className="cc-ide-composer">
              <textarea
                className="cc-composer-input"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={handleComposerKeyDown}
                placeholder={
                  draftProject
                    ? `向 ${draftHarness} 下达针对 ${draftProject.name} 的指令（Cmd/Ctrl + Enter 创建并启动）…`
                    : '输入指令（Cmd/Ctrl + Enter 创建并启动）…'
                }
              />
              <div className="cc-composer-bar">
                <div className="cc-composer-left">
                  <select
                    className="cc-inline-select"
                    value={draftHarness}
                    onChange={(e) => {
                      const next = e.target.value as HarnessKind;
                      setDraftHarness(next);
                      setDraftModel(MODEL_DEFAULTS[next].model);
                      setDraftEffort(MODEL_DEFAULTS[next].effort);
                    }}
                    aria-label="选择执行器"
                  >
                    <option value="codex">Codex</option>
                    <option value="claude">Claude Code</option>
                    <option value="droid">Factory Droid</option>
                    <option value="antigravity">Antigravity</option>
                  </select>
                  <input
                    className="cc-inline-select mono"
                    style={{ width: 125 }}
                    value={draftModel}
                    onChange={(e) => setDraftModel(e.target.value)}
                    aria-label="模型名称"
                  />
                  <select
                    className="cc-inline-select"
                    value={draftEffort}
                    onChange={(e) => setDraftEffort(e.target.value)}
                    aria-label="推理强度"
                  >
                    <option value="xhigh">xhigh</option>
                    <option value="high">high</option>
                    <option value="medium">medium</option>
                    <option value="low">low</option>
                  </select>
                  <select
                    className="cc-inline-select"
                    value={draftMode}
                    onChange={(e) => setDraftMode(e.target.value as WorktreeMode)}
                    aria-label="目录模式"
                  >
                    <option value="worktree">隔离 Worktree</option>
                    <option value="main_dir">主目录直写</option>
                  </select>
                  <select
                    className="cc-inline-select"
                    value={draftPerm}
                    onChange={(e) => setDraftPerm(e.target.value as PermissionLevel)}
                    aria-label="权限档位"
                  >
                    <option value="auto_in_worktree">worktree 内自动</option>
                    <option value="approve_writes">写操作需审批</option>
                    <option value="read_only">只读模式</option>
                    <option value="full_auto">完全放开</option>
                  </select>
                </div>
                <div className="cc-composer-right">
                  <span className="mono" style={{ fontSize: 11, color: 'var(--quiet)' }}>⌘↵</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    disabled={busy || !draftProject}
                    onClick={() => void handleCreateInlineSession()}
                  >
                    {busy ? '创建中…' : '创建并发送'}
                  </Button>
                </div>
              </div>
            </div>
          </>
        )}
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
    </div>
  );
}
