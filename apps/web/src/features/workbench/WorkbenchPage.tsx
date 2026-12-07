import type { ApprovalDecisionKind, HarnessKind } from '@cc-agent/protocol';
import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { projectsApi, tasksApi, type TaskDetailResponse } from '../../lib/api';
import { ApprovalCard } from '../approvals/ApprovalSheet';
import { DesignGalleryView } from '../artifacts/DesignGalleryView';
import { Badge, Banner, Button, Card, HarnessBadge } from '../../components/ui/primitives';

interface WorkbenchPageProps {
  taskId: string | null;
  detail: TaskDetailResponse | null;
  onRefreshDetail: () => Promise<void>;
  onDecideApproval: (id: string, decision: ApprovalDecisionKind, note?: string) => Promise<void>;
  onOpenDiffReview: () => void;
  onOpenPlanApproval?: () => void;
  onOpenTimeline?: () => void;
  onOpenNewTask: () => void;
}

export function WorkbenchPage({
  taskId,
  detail,
  onRefreshDetail,
  onDecideApproval,
  onOpenDiffReview,
  onOpenPlanApproval,
  onOpenTimeline,
  onOpenNewTask,
}: WorkbenchPageProps) {
  const [prompt, setPrompt] = useState('');
  const [attachments, setAttachments] = useState<Array<{ name: string; mimeType: string; dataBase64: string }>>([]);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<'diff' | 'files' | 'artifacts'>('diff');
  const [fileList, setFileList] = useState<Array<{ path: string; isDir: boolean; size: number }>>([]);
  const [previewFile, setPreviewFile] = useState<{ path: string; content: string } | null>(null);
  const [switchOpen, setSwitchOpen] = useState(false);
  const [switchTarget, setSwitchTarget] = useState<HarnessKind>('droid');
  const [crossReviewHarness, setCrossReviewHarness] = useState<HarnessKind>('droid');
  const [rulesSyncDiff, setRulesSyncDiff] = useState<{
    files: Array<{ targetFile: string; changed: boolean; unifiedDiff: string }>;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!taskId || !detail?.task.worktreePath) return;
    if (inspectorTab === 'files') {
      tasksApi
        .files(taskId)
        .then((res) => setFileList(res.items ?? []))
        .catch(() => {});
    }
  }, [taskId, detail?.task.worktreePath, inspectorTab]);

  if (!taskId || !detail) {
    return (
      <Card
        title="工作台"
        subtitle="从左侧选择一个任务，或创建新任务在隔离 Git Worktree 中启动编码代理。"
      >
        <Button type="button" variant="primary" onClick={onOpenNewTask}>
          + 新建任务
        </Button>
      </Card>
    );
  }

  const { task, events, approvals, comments, artifacts, switches } = detail;
  const unsentComments = comments.filter((c) => !c.sentToAgent).length;

  async function handleSend() {
    if (!prompt.trim() && attachments.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      await tasksApi.sendMessage(task.id, prompt.trim() || '请查看附件', attachments.length ? attachments : undefined);
      setPrompt('');
      setAttachments([]);
      await onRefreshDetail();
    } catch (err) {
      setError(err instanceof Error ? err.message : '发送指令失败');
    } finally {
      setBusy(false);
    }
  }

  function handleComposerKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void handleSend();
    }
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

  async function handleInterrupt() {
    setBusy(true);
    try {
      await tasksApi.interrupt(task.id);
      await onRefreshDetail();
    } finally {
      setBusy(false);
    }
  }

  async function openReadOnlyFile(relPath: string) {
    try {
      const res = await tasksApi.readFile(task.id, relPath);
      setPreviewFile({ path: res.path, content: res.content });
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取文件失败');
    }
  }

  // Group contiguous assistant delta events into readable bubbles
  const messages: Array<{ id: string; role: string; text: string; kind: string; raw?: Record<string, unknown> }> = [];
  for (const ev of events) {
    const p = ev.payload ?? {};
    if (ev.eventType === 'message') {
      const role = p.role === 'user' ? 'user' : 'assistant';
      const text = String(p.text ?? '');
      const last = messages[messages.length - 1];
      if (role === 'assistant' && p.delta && last && last.role === 'assistant' && last.kind === 'message') {
        last.text += text;
      } else {
        messages.push({ id: ev.id, role, text, kind: 'message' });
      }
    } else if (ev.eventType === 'reasoning') {
      const text = String(p.text ?? '');
      const last = messages[messages.length - 1];
      if (last && last.kind === 'reasoning') {
        last.text += text;
      } else {
        messages.push({ id: ev.id, role: 'assistant', text, kind: 'reasoning' });
      }
    } else if (ev.eventType === 'tool_call' || ev.eventType === 'tool_result' || ev.eventType === 'error') {
      messages.push({ id: ev.id, role: 'system', text: JSON.stringify(p), kind: ev.eventType, raw: p });
    }
  }

  return (
    <div className="cc-workarea">
      <section className="cc-thread">
        <header className="cc-card" style={{ padding: '12px 14px', display: 'grid', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="mono" style={{ fontSize: 12, color: 'var(--dim)' }}>
                {task.id}
              </span>
              <Badge
                tone={
                  task.status === 'waiting_approval'
                    ? 'amber'
                    : task.status === 'running'
                      ? 'blue'
                      : task.status === 'completed'
                        ? 'green'
                        : task.status === 'failed'
                          ? 'red'
                          : 'default'
                }
              >
                {task.status}
              </Badge>
              <HarnessBadge kind={task.harness} />
              <span className="mono" style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                {task.model} · {task.effort}
              </span>
            </div>

            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {onOpenPlanApproval && (task.status === 'plan_review' || task.teamTemplateId) && (
                <Button
                  type="button"
                  size="sm"
                  variant={task.status === 'plan_review' ? 'primary' : 'default'}
                  onClick={onOpenPlanApproval}
                >
                  {task.status === 'plan_review' ? '确认经理计划' : '执行计划'}
                </Button>
              )}
              {onOpenTimeline && (
                <Button type="button" size="sm" onClick={onOpenTimeline}>
                  时间线 / 监督者
                </Button>
              )}
              <Button type="button" size="sm" onClick={() => setSwitchOpen((v) => !v)}>
                切换执行器
              </Button>
              <a
                className="cc-btn cc-btn-sm"
                href={`/api/tasks/${encodeURIComponent(task.id)}/export.md`}
                style={{ textDecoration: 'none' }}
              >
                导出 MD
              </a>
              <Button type="button" size="sm" onClick={onOpenDiffReview}>
                Diff 审查
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setInspectorOpen((v) => !v)}>
                {inspectorOpen ? '收起右栏' : '展开右栏'}
              </Button>
            </div>
          </div>

          <h1 style={{ margin: 0, fontSize: 16, color: 'var(--ink)' }}>{task.title}</h1>
          <div style={{ fontSize: 12, color: 'var(--dim)' }} className="mono">
            分支：{task.branchName || '(离线排队中)'} → {task.baseBranch} · 权限：{task.permissionLevel}
          </div>
        </header>

        {error && <Banner tone="error">{error}</Banner>}
        {notice && <Banner tone="green">{notice}</Banner>}

        {switchOpen && (
          <div className="cc-card" style={{ padding: 12, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', borderColor: 'var(--amberline)', background: 'var(--amberwash)' }}>
            <strong style={{ color: 'var(--ink)' }}>同 worktree 一键切换执行器：</strong>
            <select
              className="cc-input"
              style={{ width: 170, height: 30 }}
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
                  await tasksApi.switchExecutor(task.id, { targetHarness: switchTarget, reason: '用户一键切换' });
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

        <div className="cc-feed">
          {messages.length === 0 ? (
            <div style={{ color: 'var(--dim)', padding: 14 }}>暂无对话事件，在下方输入框下达指令即可开始。</div>
          ) : (
            messages.map((m) =>
              m.kind === 'reasoning' ? (
                <details key={m.id} className="cc-card" style={{ padding: '8px 12px' }}>
                  <summary style={{ cursor: 'pointer', color: 'var(--dim)', fontSize: 12 }}>查看思考过程摘要</summary>
                  <pre style={{ margin: '8px 0 0', whiteSpace: 'pre-wrap', fontSize: 12, color: 'var(--text)' }}>
                    {m.text}
                  </pre>
                </details>
              ) : m.kind === 'tool_call' || m.kind === 'tool_result' ? (
                <details key={m.id} className="cc-card" style={{ padding: '8px 12px', background: 'var(--well)' }}>
                  <summary className="mono" style={{ cursor: 'pointer', fontSize: 12, color: 'var(--blue)' }}>
                    {m.kind === 'tool_call' ? '工具调用' : '工具结果'}
                  </summary>
                  <pre style={{ margin: '6px 0 0', whiteSpace: 'pre-wrap', fontSize: 11.5, color: 'var(--dim)' }}>
                    {m.text}
                  </pre>
                </details>
              ) : m.kind === 'error' ? (
                <Banner key={m.id} tone="error">
                  {m.text}
                </Banner>
              ) : (
                <article
                  key={m.id}
                  className="cc-card"
                  style={{
                    background: m.role === 'user' ? 'var(--bluewash)' : 'var(--surface)',
                    borderColor: m.role === 'user' ? 'var(--blueborder)' : 'var(--line)',
                  }}
                >
                  <div style={{ fontSize: 11.5, color: 'var(--dim)', marginBottom: 4 }}>
                    {m.role === 'user' ? '你' : task.harness}
                  </div>
                  <div style={{ whiteSpace: 'pre-wrap', color: 'var(--ink)' }}>{m.text}</div>
                </article>
              ),
            )
          )}

          {switches.map((sw) => (
            <div key={sw.id} className="cc-banner cc-banner-info">
              已从 <strong>{sw.fromHarness}</strong> 切换至 <strong>{sw.toHarness}</strong>（{sw.reason}）· 沿用同一 worktree 并已写入交接摘要
            </div>
          ))}

          {approvals.map((ap) => (
            <ApprovalCard key={ap.id} approval={ap} onDecide={onDecideApproval} />
          ))}
        </div>

        <div className="cc-composer cc-card">
          {attachments.length > 0 && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
              {attachments.map((att, idx) => (
                <Badge key={idx} tone="blue">
                  {att.name}
                </Badge>
              ))}
            </div>
          )}
          <textarea
            className="cc-input"
            style={{ height: 72, padding: 10, resize: 'vertical' }}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={handleComposerKeyDown}
            placeholder="继续给 Agent 下达指令（Cmd/Ctrl + Enter 发送）…"
          />
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 8, gap: 8, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                style={{ display: 'none' }}
                onChange={handleAttachFile}
              />
              <Button type="button" size="sm" onClick={() => fileInputRef.current?.click()}>
                + 附件
              </Button>
              <span style={{ fontSize: 11.5, color: 'var(--quiet)' }} className="mono">
                ⌘↵ 发送
              </span>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <Button type="button" size="sm" variant="danger" disabled={busy} onClick={handleInterrupt}>
                中断
              </Button>
              <Button type="button" size="sm" variant="primary" disabled={busy} onClick={handleSend}>
                发送指令
              </Button>
            </div>
          </div>
        </div>
      </section>

      {inspectorOpen && (
        <aside className="cc-inspector cc-card" style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="cc-segment" style={{ width: '100%' }}>
            <button
              type="button"
              className={inspectorTab === 'diff' ? 'active' : ''}
              style={{ flex: 1 }}
              onClick={() => setInspectorTab('diff')}
            >
              Diff ({unsentComments})
            </button>
            <button
              type="button"
              className={inspectorTab === 'files' ? 'active' : ''}
              style={{ flex: 1 }}
              onClick={() => setInspectorTab('files')}
            >
              文件
            </button>
            <button
              type="button"
              className={inspectorTab === 'artifacts' ? 'active' : ''}
              style={{ flex: 1 }}
              onClick={() => setInspectorTab('artifacts')}
            >
              产物 ({artifacts.length})
            </button>
          </div>

          <div style={{ flex: 1, overflowY: 'auto', display: 'grid', gap: 6, alignContent: 'start' }}>
            {inspectorTab === 'diff' ? (
              <>
                <p style={{ margin: 0, fontSize: 12, color: 'var(--dim)' }}>
                  待发回行内评论：{unsentComments} 条。点击下方按钮进入完整统一/分栏 Diff 审查。
                </p>
                <Button type="button" variant="primary" size="sm" block onClick={onOpenDiffReview}>
                  打开完整 Diff 审查
                </Button>
              </>
            ) : inspectorTab === 'files' ? (
              previewFile ? (
                <div style={{ display: 'grid', gap: 6 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <code style={{ fontSize: 11.5 }}>{previewFile.path}</code>
                    <Button type="button" size="sm" onClick={() => setPreviewFile(null)}>
                      返回列表
                    </Button>
                  </div>
                  <pre className="cc-code-block" style={{ maxHeight: 360, overflow: 'auto', margin: 0 }}>
                    {previewFile.content}
                  </pre>
                </div>
              ) : (
                fileList
                  .filter((f) => !f.isDir)
                  .map((f) => (
                    <button
                      key={f.path}
                      type="button"
                      className="cc-nav-item"
                      style={{ fontSize: 12 }}
                      onClick={() => openReadOnlyFile(f.path)}
                    >
                      <span className="mono">{f.path}</span>
                    </button>
                  ))
              )
            ) : (
              <div style={{ display: 'grid', gap: 8 }}>
                <DesignGalleryView taskId={task.id} artifacts={artifacts} onRefresh={onRefreshDetail} />
                <div style={{ padding: 8, borderRadius: 8, background: 'var(--well)', border: '1px solid var(--hair)', display: 'grid', gap: 6 }}>
                  <strong style={{ fontSize: 12, color: 'var(--ink)' }}>交叉审查与规范同步</strong>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <select
                      className="cc-input"
                      style={{ height: 28, flex: 1, fontSize: 11.5 }}
                      value={crossReviewHarness}
                      onChange={(e) => setCrossReviewHarness(e.target.value as HarnessKind)}
                    >
                      <option value="droid">Droid 审查</option>
                      <option value="claude">Claude 审查</option>
                      <option value="codex">Codex 审查</option>
                      <option value="antigravity">Antigravity 审查</option>
                    </select>
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        setError(null);
                        setNotice(null);
                        try {
                          await tasksApi.startCrossReview(task.id, { reviewerHarness: crossReviewHarness });
                          setNotice(`已启动 ${crossReviewHarness} 只读交叉审查，结果将写入 .agents/task/review.md`);
                          await onRefreshDetail();
                        } catch (err) {
                          setError(err instanceof Error ? err.message : '启动交叉审查失败');
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      交叉审查
                    </Button>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {artifacts.some((a) => a.kind === 'review') && (
                      <Button
                        type="button"
                        size="sm"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          setError(null);
                          try {
                            await tasksApi.applyCrossReview(task.id);
                            setNotice('已将 .agents/task/review.md 一键发回原执行器修复');
                            await onRefreshDetail();
                          } catch (err) {
                            setError(err instanceof Error ? err.message : '回传审查意见失败');
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        回传 review.md 修复
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        setError(null);
                        try {
                          const preview = await projectsApi.previewSyncRules(task.projectId);
                          setRulesSyncDiff({ files: preview.files });
                        } catch (err) {
                          setError(err instanceof Error ? err.message : '无法读取 AGENTS.md 预览同步');
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      同步 AGENTS.md
                    </Button>
                  </div>
                </div>

                {rulesSyncDiff && (
                  <div className="cc-card" style={{ padding: 8, display: 'grid', gap: 6, borderColor: 'var(--blueborder)' }}>
                    <strong style={{ fontSize: 12, color: 'var(--ink)' }}>AGENTS.md → CLAUDE.md Diff 预览</strong>
                    {rulesSyncDiff.files.map((f) => (
                      <div key={f.targetFile}>
                        <div className="mono" style={{ fontSize: 11, color: 'var(--blue)' }}>
                          {f.targetFile} ({f.changed ? '有变更' : '已一致'})
                        </div>
                        {f.unifiedDiff && (
                          <pre className="cc-code-block" style={{ maxHeight: 120, overflow: 'auto', margin: '4px 0 0', fontSize: 10.5 }}>
                            {f.unifiedDiff}
                          </pre>
                        )}
                      </div>
                    ))}
                    <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                      <Button type="button" size="sm" onClick={() => setRulesSyncDiff(null)}>
                        取消
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          try {
                            await projectsApi.applySyncRules(task.projectId);
                            setRulesSyncDiff(null);
                            setNotice('已确认并同步 AGENTS.md → CLAUDE.md');
                          } catch (err) {
                            setError(err instanceof Error ? err.message : '应用同步失败');
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        确认写入
                      </Button>
                    </div>
                  </div>
                )}

                {artifacts.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--dim)' }}>暂无任务产物。</div>
                ) : (
                  artifacts.map((art) => (
                    <div key={art.id} className="cc-code-block" style={{ display: 'grid', gap: 4 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <strong>{art.title}</strong>
                        <Badge>{art.kind}</Badge>
                      </div>
                      {art.filePath && (
                        <code style={{ fontSize: 10.5, color: 'var(--dim)' }}>{art.filePath}</code>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
