import type { HarnessKind } from '@cc-agent/protocol';
import { useEffect, useState } from 'react';
import {
  teamsApi,
  workflowsApi,
  type HostItem,
  type ModelChannelItem,
  type ProjectItem,
  type RoleBindingItem,
  type StoredHarnessCatalogItem,
  type TeamTemplateItem,
  type WorkflowItem,
  type WorkflowRunItem,
} from '../../lib/api';
import { Badge, Banner, Button, Card, HarnessBadge, StudioSelect } from '../../components/ui/primitives';
import { resolveChannelModels, resolveHarnessModels } from '../../lib/modelCatalog';
import { ROLE_META } from '../board/KanbanBoardPage';

const WORKFLOW_PERMISSION_LABELS: Record<string, string> = {
  read_only: '只读独立会话',
  approve_writes: '写操作需审批',
  approve_each: '逐项审批',
  auto_in_worktree: 'Worktree 自动',
  full_auto: '全自动',
};

const WORKFLOW_RUN_STATUS_LABELS: Record<string, string> = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  paused: '已暂停',
  queued: '排队中',
};

interface WorkflowPageProps {
  projects: ProjectItem[];
  hosts?: HostItem[];
  modelCatalogs?: StoredHarnessCatalogItem[];
  modelChannels?: ModelChannelItem[];
  onOpenTask: (taskId: string) => void;
}

export function WorkflowPage({
  projects,
  hosts = [],
  modelCatalogs = [],
  modelChannels = [],
  onOpenTask,
}: WorkflowPageProps) {
  const [items, setItems] = useState<WorkflowItem[]>([]);
  const [runs, setRuns] = useState<WorkflowRunItem[]>([]);
  const [teamTemplates, setTeamTemplates] = useState<TeamTemplateItem[]>([]);
  const [selectedTeamId, setSelectedTeamId] = useState<string>('');
  const [editingRoles, setEditingRoles] = useState<RoleBindingItem[] | null>(null);
  const [selectedWfId, setSelectedWfId] = useState<string>('');
  const [projectId, setProjectId] = useState(projects[0]?.id || '');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [useTeamBindings, setUseTeamBindings] = useState(true);
  const [autoSwitch, setAutoSwitch] = useState(true);
  const [safeReturn, setSafeReturn] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    try {
      const [wfRes, runRes, teamRes] = await Promise.all([
        workflowsApi.list(),
        workflowsApi.listRuns(),
        teamsApi.list(),
      ]);
      setItems(wfRes.items);
      setRuns(runRes.items);
      setTeamTemplates(teamRes.items);
      if (!selectedWfId && wfRes.items[0]) {
        setSelectedWfId(wfRes.items[0].id);
      }
      if (!selectedTeamId && teamRes.items[0]) {
        setSelectedTeamId(teamRes.items[0].id);
        setEditingRoles(teamRes.items[0].roles);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载工作流失败');
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  useEffect(() => {
    if (!projectId && projects[0]) setProjectId(projects[0].id);
  }, [projects, projectId]);

  const activeWf = items.find((w) => w.id === selectedWfId) ?? items[0] ?? null;
  const activeTeam = teamTemplates.find((t) => t.id === selectedTeamId) ?? teamTemplates[0] ?? null;
  const rolesDraft = editingRoles ?? activeTeam?.roles ?? [];
  const enabledChannels = modelChannels.filter((c) => c.enabled);
  const channelById = new Map(modelChannels.map((c) => [c.id, c]));
  const selectedProject = projects.find((p) => p.id === projectId) ?? projects[0] ?? null;
  const targetHostId = selectedProject?.hostId ?? hosts.find((h) => h.online && !h.revokedAt)?.id ?? null;
  const targetHost = targetHostId ? hosts.find((h) => h.id === targetHostId) ?? null : null;
  const hostNeedsMcpUpgrade =
    Boolean(targetHost?.online) &&
    Array.isArray(targetHost?.capabilities) &&
    !targetHost!.capabilities!.includes('mcp.inject');
  const roleBindingByRole = new Map(rolesDraft.map((r) => [r.role, r]));

  function handleSelectTeam(tpl: TeamTemplateItem) {
    setSelectedTeamId(tpl.id);
    setEditingRoles(tpl.roles.map((r) => ({ ...r, fallbacks: [...(r.fallbacks ?? [])] })));
  }

  function updateRoleField(idx: number, patch: Partial<RoleBindingItem>) {
    setEditingRoles((prev) => {
      const base = prev ?? activeTeam?.roles ?? [];
      return base.map((r, i) => (i === idx ? { ...r, ...patch } : r));
    });
  }

  async function handleSaveTeamTemplate() {
    if (!activeTeam) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await teamsApi.update(activeTeam.id, { roles: rolesDraft });
      setNotice(`已更新团队模板「${activeTeam.name}」的 5 角色执行器绑定`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存团队模板失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleRunWorkflow() {
    if (!activeWf) return;
    const pid = projectId || projects[0]?.id;
    if (!pid) {
      setError('请先在「+ 新建任务」中登记至少一个项目');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await workflowsApi.run(activeWf.id, {
        projectId: pid,
        title: title.trim() || `${activeWf.name} 任务`,
        description: description.trim() || title.trim() || '按标准工作流执行研发任务',
        teamTemplateId: useTeamBindings && activeTeam ? activeTeam.id : null,
        autoSwitchEnabled: autoSwitch,
        safeReturnEnabled: safeReturn,
      });
      setNotice(
        `已启动工作流运行 ${res.runId}（任务 ${res.taskId}），各步骤将共享同一 worktree${useTeamBindings && activeTeam ? ` 并按团队模板「${activeTeam.name}」调度` : ''}`,
      );
      setTitle('');
      setDescription('');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '启动工作流失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14, minWidth: 0 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <div style={{ minWidth: 0, flex: '1 1 200px' }}>
          <h1 style={{ margin: 0, fontSize: 17, color: 'var(--ink)' }}>多 Agent 确定性工作流</h1>
          <p style={{ margin: '3px 0 0', fontSize: 12, color: 'var(--dim)' }}>
            有序步骤共享同一 worktree · 支持审查修复循环与额度自动切换
          </p>
        </div>
        <Button type="button" size="sm" onClick={() => void refresh()}>
          刷新列表
        </Button>
      </div>

      {error && <Banner tone="error">{error}</Banner>}
      {notice && <Banner tone="green">{notice}</Banner>}
      {hostNeedsMcpUpgrade && targetHost && (
        <Banner tone="amber">
          宿主机「{targetHost.name}」当前版本（v{targetHost.version}）尚未启用{' '}
          <code className="mono">mcp.inject</code> 自动注入，升级至 <code className="mono">cc-host v0.4.1+</code>{' '}
          后所有 CLI（Claude / Codex / Droid / Antigravity）将自动挂载 <code className="mono">cc_agent</code> MCP 编排与只读监督工具。
        </Banner>
      )}

      {activeWf && (
        <Card
          title={activeWf.name}
          subtitle={(() => {
            if (!useTeamBindings || activeWf.steps.length === 0) return activeWf.description;
            const HARNESS_DISPLAY: Record<string, string> = {
              claude: 'Claude',
              codex: 'Codex',
              droid: 'Droid',
              antigravity: 'Antigravity',
              dsh: 'DSH',
            };
            const flow = activeWf.steps
              .map((step) => {
                const roleBind =
                  step.role && !step.channelId
                    ? roleBindingByRole.get(step.role as RoleBindingItem['role'])
                    : undefined;
                const effChId = roleBind ? (roleBind.channelId ?? null) : (step.channelId ?? null);
                const effCh = effChId ? modelChannels.find((c) => c.id === effChId) : null;
                const effH = roleBind?.harness ?? step.harness;
                const label = effCh ? effCh.name : (HARNESS_DISPLAY[effH] ?? effH);
                return `${label} ${step.name}`;
              })
              .join(' → ');
            return `${flow}（已应用当前团队角色绑定）`;
          })()}
          action={
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              {items.length > 1 && (
                <div className="v3-segmented" role="tablist" aria-label="切换工作流模板">
                  {items.map((wf) => (
                    <button
                      key={wf.id}
                      type="button"
                      role="tab"
                      aria-selected={wf.id === activeWf.id}
                      className={wf.id === activeWf.id ? 'active' : ''}
                      onClick={() => setSelectedWfId(wf.id)}
                    >
                      {wf.name}
                    </button>
                  ))}
                </div>
              )}
              {activeWf.isBuiltin ? <Badge tone="purple">内置模板</Badge> : <Badge>自定义</Badge>}
            </div>
          }
        >
          <div className="cc-wf-steps-flow">
            {activeWf.steps.map((step, idx) => {
              const roleBind =
                useTeamBindings && step.role && !step.channelId
                  ? roleBindingByRole.get(step.role as RoleBindingItem['role'])
                  : undefined;
              const effHarness = (roleBind?.harness ?? step.harness) as HarnessKind;
              const effChannelId = roleBind ? (roleBind.channelId ?? null) : (step.channelId ?? null);
              const effModel = roleBind?.model || step.model || 'default';
              return (
                <div key={`${step.name}-${idx}`} className="cc-wf-step-item">
                  {idx > 0 && (
                    <span className="cc-wf-step-arrow" aria-hidden="true">
                      <span className="cc-wf-arrow-h">→</span>
                      <span className="cc-wf-arrow-v">↓</span>
                    </span>
                  )}
                  <div
                    data-testid={`workflow-step-${idx}`}
                    className="cc-wf-step-card"
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                      <strong style={{ color: 'var(--ink)', fontSize: 13 }}>
                        {String(idx + 1).padStart(2, '0')} {step.name}
                      </strong>
                      {step.reviewGate && <Badge tone="blue">审查门禁</Badge>}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <HarnessBadge kind={effHarness} />
                      {effChannelId && (
                        <Badge tone="purple">{channelById.get(effChannelId)?.name ?? effChannelId}</Badge>
                      )}
                      <span className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>
                        {effModel}
                      </span>
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--quiet)' }}>
                      {step.outputArtifact
                        ? `产物：.agents/task/${step.outputArtifact}`
                        : typeof step.loopBackToStep === 'number'
                          ? `循环回到步骤 ${String(step.loopBackToStep + 1).padStart(2, '0')}`
                          : `权限：${WORKFLOW_PERMISSION_LABELS[step.permissionLevel] ?? step.permissionLevel}`}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {activeWf.steps.some((s) => typeof s.loopBackToStep === 'number' || s.reviewGate) && (
            <div
              style={{
                marginTop: 8,
                padding: '6px 10px',
                borderRadius: 8,
                background: 'var(--bluewash)',
                border: '1px solid var(--blueborder)',
                fontSize: 12,
                color: 'var(--blue)',
                display: 'inline-block',
              }}
            >
              ↺ 修复后重新审查 · 审查通过（VERDICT: PASS）自动结束循环
            </div>
          )}

          <div
            style={{
              marginTop: 14,
              paddingTop: 12,
              borderTop: '1px solid var(--hair)',
              display: 'grid',
              gap: 10,
            }}
          >
            <div className="cc-wf-launch-grid">
              <div className="cc-field">
                <span className="cc-label">目标项目</span>
                <StudioSelect
                  ariaLabel="选择目标项目"
                  value={projectId}
                  onChange={setProjectId}
                  placeholder="暂无已登记项目（请先新建项目）"
                  options={projects.map((p) => ({ value: p.id, label: p.name }))}
                />
              </div>
              <label className="cc-field">
                <span className="cc-label">任务标题</span>
                <input
                  className="cc-input"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="例如：实现通知中心分页并补充单元测试"
                />
              </label>
            </div>
            <textarea
              className="cc-input"
              style={{ minHeight: 68, padding: 8, resize: 'vertical' }}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="输入详细任务目标（将注入 {{task_goal}} 供规划步骤使用）…"
            />
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
              <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 12, color: 'var(--text)' }}>
                {activeTeam && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={useTeamBindings}
                      onChange={(e) => setUseTeamBindings(e.target.checked)}
                    />
                    使用团队模板「{activeTeam.name}」角色绑定
                  </label>
                )}
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input type="checkbox" checked={autoSwitch} onChange={(e) => setAutoSwitch(e.target.checked)} />
                  限流/故障自动切换执行器
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input type="checkbox" checked={safeReturn} onChange={(e) => setSafeReturn(e.target.checked)} />
                  额度恢复后安全点切回
                </label>
              </div>
              <Button type="button" variant="primary" size="sm" disabled={busy} onClick={() => void handleRunWorkflow()}>
                {busy ? '正在启动…' : '运行此工作流'}
              </Button>
            </div>
          </div>
        </Card>
      )}

      <Card title={`工作流执行记录 (${runs.length})`}>
        {runs.length === 0 ? (
          <div style={{ fontSize: 12.5, color: 'var(--dim)' }}>尚未运行过工作流。</div>
        ) : (
          <div style={{ display: 'grid', gap: 6 }}>
            {runs.map((r) => {
              const wfName = items.find((w) => w.id === r.workflowId)?.name ?? '工作流';
              return (
                <div
                  key={r.id}
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '8px 10px',
                    borderRadius: 8,
                    background: 'var(--well)',
                    border: '1px solid var(--hair)',
                    minWidth: 0,
                  }}
                >
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0, flex: '1 1 200px' }}>
                    <Badge tone={r.status === 'completed' ? 'green' : r.status === 'failed' ? 'red' : 'blue'}>
                      {WORKFLOW_RUN_STATUS_LABELS[r.status] ?? r.status}
                    </Badge>
                    <strong style={{ fontSize: 12.5, color: 'var(--ink)' }}>{wfName}</strong>
                    <span style={{ fontSize: 12, color: 'var(--dim)' }}>
                      步骤 {r.currentStepIndex + 1} · 循环 {r.loopCount} 次
                    </span>
                    <span className="mono" style={{ fontSize: 11, color: 'var(--quiet)' }}>
                      {r.id}
                    </span>
                  </div>
                  <Button type="button" size="sm" variant="ghost" onClick={() => onOpenTask(r.taskId)}>
                    查看任务 →
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {activeTeam && (
        <details
          className="cc-card cc-auto-create-details"
          open={typeof window === 'undefined' ? false : window.innerWidth > 900}
        >
          <summary className="cc-auto-create-summary">
            <div>
              <strong>5 角色团队模板配置（{activeTeam.name}）</strong>
              <span>映射编排 / 设计 / 实施 / 审查 / 监督角色至各 CLI 与自定义渠道</span>
            </div>
            <span className="cc-auto-create-toggle-pill">展开配置</span>
          </summary>
          <div style={{ display: 'grid', gap: 12, marginTop: 12 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
              {teamTemplates.length > 1 ? (
                <div className="v3-segmented" role="tablist" aria-label="选择团队模板">
                  {teamTemplates.map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      role="tab"
                      aria-selected={tpl.id === activeTeam.id}
                      className={tpl.id === activeTeam.id ? 'active' : ''}
                      onClick={() => handleSelectTeam(tpl)}
                    >
                      {tpl.name}
                    </button>
                  ))}
                </div>
              ) : (
                <span style={{ fontSize: 12, color: 'var(--dim)' }}>当前模板：{activeTeam.name}</span>
              )}
              <Button type="button" size="sm" variant="default" disabled={busy} onClick={() => void handleSaveTeamTemplate()}>
                保存角色绑定
              </Button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(228px, 1fr))', gap: 10 }}>
              {rolesDraft.map((rb, idx) => {
                const meta = ROLE_META[rb.role];
                return (
                  <div
                    key={rb.role}
                    style={{
                      padding: 10,
                      borderRadius: 10,
                      background: 'var(--well)',
                      border: '1px solid var(--hair)',
                      display: 'grid',
                      gap: 8,
                    }}
                  >
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                        <span className={`cc-role-avatar ${meta.className}`}>
                          {meta.short}
                        </span>
                        <strong style={{ fontSize: 13, color: 'var(--ink)' }}>{rb.label || meta.label}</strong>
                      </div>
                      <Badge tone={rb.permissionLevel === 'read_only' ? 'green' : 'blue'}>
                        {WORKFLOW_PERMISSION_LABELS[rb.permissionLevel] ?? rb.permissionLevel}
                      </Badge>
                    </div>

                    <div className="cc-wf-role-grid">
                      <StudioSelect
                        ariaLabel={`选择 ${rb.label || meta.label} 的执行器或渠道`}
                        value={rb.channelId ? `channel:${rb.channelId}` : `builtin:${rb.harness}`}
                        onChange={(raw) => {
                          if (raw.startsWith('channel:')) {
                            const cid = raw.slice('channel:'.length);
                            const ch = channelById.get(cid);
                            if (!ch) return;
                            const cat = resolveChannelModels(ch);
                            updateRoleField(idx, {
                              harness: ch.carrierHarness,
                              channelId: ch.id,
                              ...(cat.defaultModel ? { model: cat.defaultModel } : {}),
                            });
                          } else {
                            const nextH = (raw.replace(/^builtin:/, '') || 'claude') as HarnessKind;
                            const liveCat = resolveHarnessModels(modelCatalogs, targetHostId, nextH);
                            updateRoleField(idx, {
                              harness: nextH,
                              channelId: null,
                              ...(liveCat.defaultModel ? { model: liveCat.defaultModel } : {}),
                            });
                          }
                        }}
                        options={[
                          { value: 'builtin:claude', label: 'Claude Code', group: '内置订阅 CLI' },
                          { value: 'builtin:codex', label: 'Codex', group: '内置订阅 CLI' },
                          { value: 'builtin:droid', label: 'Factory Droid', group: '内置订阅 CLI' },
                          { value: 'builtin:antigravity', label: 'Antigravity', group: '内置订阅 CLI' },
                          { value: 'builtin:dsh', label: 'DeepSeek (dsh)', group: '内置订阅 CLI' },
                          ...enabledChannels.map((ch) => ({
                            value: `channel:${ch.id}`,
                            label: `${ch.name} (${ch.carrierHarness})`,
                            group: '自定义模型渠道',
                          })),
                        ]}
                      />
                      <input
                        className="cc-input mono"
                        list={`cc-role-models-${rb.role}`}
                        value={rb.model}
                        onChange={(e) => updateRoleField(idx, { model: e.target.value })}
                      />
                      <datalist id={`cc-role-models-${rb.role}`}>
                        {(rb.channelId && channelById.get(rb.channelId)
                          ? resolveChannelModels(channelById.get(rb.channelId)!, rb.model).models
                          : resolveHarnessModels(modelCatalogs, targetHostId, rb.harness, rb.model).models
                        ).map((m) => (
                          <option key={m.id} value={m.id} />
                        ))}
                      </datalist>
                    </div>

                    <div style={{ fontSize: 11, color: 'var(--dim)', overflowWrap: 'anywhere' }}>
                      备选链：
                      {rb.fallbacks && rb.fallbacks.length > 0
                        ? rb.fallbacks.map((f) => `${f.harness}/${f.model}`).join(' → ')
                        : '使用全局等效/兜底链'}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </details>
      )}
    </div>
  );
}
