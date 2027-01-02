import { useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { RoleBindingItem, TeamTemplateItem, WorkflowItem } from '../../../lib/api';
import {
  AlertCircleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  CloseIcon,
  CopyIcon,
  EditPenIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  SlidersIcon,
  WorkflowIcon,
} from '../../../components/ui/icons';
import { Badge, Button, HarnessBadge, StatePanel, StudioSelect } from '../../../components/ui/primitives';
import { ROLE_META } from '../../../lib/roleMeta';
import {
  libraryReadyTeams,
  libraryReadyWorkflows,
  libraryStressTeams,
  libraryStressWorkflows,
} from './workflowLibraryFixtureData';

const TEAM_PAGE_SIZE_A = 6;
const RAIL_PAGE_SIZE = 12;

const PERMISSION_LABELS: Record<string, string> = {
  read_only: '只读',
  approve_writes: '写前审批',
  auto_in_worktree: 'Worktree 自动',
  full_auto: '全自动',
};

const EFFORT_LABELS: Record<string, string> = {
  low: '推理·低',
  medium: '推理·中',
  high: '推理·高',
  xhigh: '推理·极高',
};

function shortenModel(m: string): string {
  return m.length <= 28 ? m : `${m.slice(0, 24)}…`;
}

function summarizeTeamHarnesses(roles: RoleBindingItem[]): string {
  const uniq = Array.from(new Set(roles.map((r) => r.harness)));
  return `${roles.length} 角色 · ${uniq.join(' / ')}`;
}

export interface WorkflowLibraryABProposalProps {
  variant: 'a' | 'b';
  dataset: 'ready' | 'stress' | 'empty';
  initialSubtab?: 'teams' | 'workflows';
  initialBuilderOpen?: boolean;
}

export function WorkflowLibraryABProposal({
  variant,
  dataset,
  initialSubtab = 'teams',
  initialBuilderOpen = false,
}: WorkflowLibraryABProposalProps) {
  const teams = useMemo<TeamTemplateItem[]>(() => {
    if (dataset === 'empty') return [];
    return dataset === 'stress' ? libraryStressTeams : libraryReadyTeams;
  }, [dataset]);

  const workflows = useMemo<WorkflowItem[]>(() => {
    if (dataset === 'empty') return [];
    return dataset === 'stress' ? libraryStressWorkflows : libraryReadyWorkflows;
  }, [dataset]);

  const [subtab, setSubtab] = useState<'teams' | 'workflows'>(initialSubtab);
  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(null);
  const [selectedWfId, setSelectedWfId] = useState<string | null>(null);
  const [showAllTeams, setShowAllTeams] = useState(false);
  const [showAllWfs, setShowAllWfs] = useState(false);
  const [builderOpen, setBuilderOpen] = useState(initialBuilderOpen);
  const subtabsRef = useRef<HTMLDivElement | null>(null);

  const activeTeam = useMemo(
    () => teams.find((t) => t.id === selectedTeamId) ?? teams[0] ?? null,
    [teams, selectedTeamId],
  );
  const activeWf = useMemo(
    () => workflows.find((w) => w.id === selectedWfId) ?? workflows[0] ?? null,
    [workflows, selectedWfId],
  );

  const visibleRailTeams = showAllTeams ? teams : teams.slice(0, RAIL_PAGE_SIZE);
  const visibleWfs = showAllWfs ? workflows : workflows.slice(0, RAIL_PAGE_SIZE);

  const handleSubtabKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const btns = subtabsRef.current
      ? Array.from(subtabsRef.current.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      : [];
    const idx = btns.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) return;
    e.preventDefault();
    const next =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? btns.length - 1
          : (idx + (e.key === 'ArrowRight' ? 1 : -1) + btns.length) % btns.length;
    btns[next]?.focus();
    btns[next]?.click();
  };

  const renderRoleCard = (rb: RoleBindingItem, idx: number) => {
    const meta = ROLE_META[rb.role];
    const isExhausted = dataset === 'stress' && idx === 0;
    const fallbacks = rb.fallbacks ?? [];
    return (
      <div
        key={rb.role}
        className={`cc-wfl-role-card${isExhausted ? ' is-warn' : ''}`}
        data-testid={`team-role-card-${rb.role}`}
      >
        <div className="cc-wfl-role-head">
          <div className="cc-wfl-role-id">
            <span className={`cc-role-avatar ${meta.className}`} aria-label={meta.label} title={meta.label}>
              {meta.short}
            </span>
            <span className="cc-wfl-role-name">{rb.label || meta.label}</span>
            <HarnessBadge kind={rb.harness} />
            {isExhausted && <Badge tone="red">已耗尽</Badge>}
          </div>
          <span className="cc-wfl-role-perm">{PERMISSION_LABELS[rb.permissionLevel] ?? rb.permissionLevel}</span>
        </div>

        <div className="cc-wfl-role-picker-row">
          <StudioSelect
            ariaLabel={`${rb.label || meta.label} 执行器`}
            variant="input"
            value={rb.harness}
            onChange={() => {}}
            options={[{ value: rb.harness, label: `${rb.harness} · 自动跟随宿主机` }]}
          />
          <StudioSelect
            ariaLabel={`${rb.label || meta.label} 模型`}
            variant="input"
            value={rb.model}
            onChange={() => {}}
            options={[{ value: rb.model, label: shortenModel(rb.model) }]}
          />
          <StudioSelect
            ariaLabel={`${rb.label || meta.label} 推理强度`}
            variant="input"
            value={rb.effort}
            onChange={() => {}}
            options={[{ value: rb.effort, label: EFFORT_LABELS[rb.effort] ?? rb.effort }]}
          />
        </div>

        {isExhausted && (
          <div className="cc-wfl-role-alert" role="status">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <AlertCircleIcon size={13} />
              主模型额度已耗尽，执行时自动降级至备选 #1
            </span>
            <button type="button" className="cc-mini-btn">
              直接改为该备选
            </button>
          </div>
        )}

        <div className="cc-wfl-fb-strip">
          <div className="cc-wfl-fb-head">
            <span>备选降级链 ({fallbacks.length})</span>
            <button type="button" className="cc-mini-btn">
              + 添加备选
            </button>
          </div>
          {fallbacks.length === 0 ? (
            <div className="cc-wfl-fb-empty">未单独指定，限流时沿用全局等效/兜底模型组</div>
          ) : (
            <div className="cc-wfl-fb-chips">
              {fallbacks.map((fb, fbIdx) => (
                <span key={`${fb.harness}-${fb.model}-${fbIdx}`} className="cc-wfl-fb-chip" title={`${fb.harness} / ${fb.model}`}>
                  <span className="cc-wfl-fb-text">
                    #{fbIdx + 1} {fb.harness} / {shortenModel(fb.model)}
                  </span>
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderStepBuilder = () => {
    const sampleSteps = (activeWf?.steps ?? libraryReadyWorkflows[0]!.steps).slice(0, 3);
    return (
      <section className="cc-wfl-panel" aria-label="自定义流水线步骤构建器">
        <div className="cc-wfl-panel-head">
          <div className="cc-wfl-panel-title-wrap">
            <h3 className="cc-wfl-panel-title">新建自定义流水线</h3>
            <p className="cc-wfl-panel-sub">
              支持顺序步骤、审查门禁与回跳修复循环；单屏仅保留唯一主提交按钮。
            </p>
          </div>
          <div className="cc-wfl-panel-actions">
            <Button type="button" size="sm" variant="ghost" onClick={() => setBuilderOpen(false)}>
              取消
            </Button>
            <Button type="button" size="sm" variant="primary" onClick={() => setBuilderOpen(false)}>
              创建流水线
            </Button>
          </div>
        </div>

        <div className="cc-wfl-builder-grid">
          <label className="cc-field">
            <span className="cc-label">流水线名称（必填）</span>
            <input
              className="cc-input"
              aria-label="自定义流水线名称"
              defaultValue="API 设计 → 实现 → 安全盲审"
            />
          </label>
          <label className="cc-field">
            <span className="cc-label">场景说明</span>
            <input
              className="cc-input"
              aria-label="自定义流水线说明"
              defaultValue="多模型异构盲审并验证边界单测"
            />
          </label>
        </div>

        {sampleSteps.map((s, idx) => (
          <div key={`b-step-${idx}`} className="cc-wfl-builder-step">
            <div className="cc-wfl-builder-step-head">
              <div className="cc-wfl-builder-step-title">
                <span className="cc-wfl-step-num">{String(idx + 1).padStart(2, '0')}</span>
                <input className="cc-input" aria-label={`步骤 ${idx + 1} 名称`} defaultValue={s.name} />
              </div>
              <div className="cc-wfl-panel-actions">
                <button type="button" className="cc-mini-btn" disabled={idx === 0} aria-label={`上移步骤 ${idx + 1}`}>
                  <ChevronUpIcon size={12} />
                </button>
                <button
                  type="button"
                  className="cc-mini-btn"
                  disabled={idx === sampleSteps.length - 1}
                  aria-label={`下移步骤 ${idx + 1}`}
                >
                  <ChevronDownIcon size={12} />
                </button>
                <button type="button" className="cc-mini-btn" aria-label={`删除步骤 ${idx + 1}`}>
                  <CloseIcon size={12} />
                </button>
              </div>
            </div>

            <div className="cc-wfl-role-picker-row">
              <StudioSelect
                ariaLabel={`模板步骤 ${idx + 1} 执行器`}
                variant="input"
                value={s.harness}
                onChange={() => {}}
                options={[{ value: s.harness, label: `${s.harness} · 自动跟随宿主机` }]}
              />
              <StudioSelect
                ariaLabel={`模板步骤 ${idx + 1} 模型`}
                variant="input"
                value={s.model}
                onChange={() => {}}
                options={[{ value: s.model, label: shortenModel(s.model) }]}
              />
              <StudioSelect
                ariaLabel={`模板步骤 ${idx + 1} 推理强度`}
                variant="input"
                value={s.effort}
                onChange={() => {}}
                options={[{ value: s.effort, label: EFFORT_LABELS[s.effort] ?? s.effort }]}
              />
            </div>

            <div className="cc-wfl-builder-meta">
              <StudioSelect
                ariaLabel={`模板步骤 ${idx + 1} 绑定角色`}
                variant="input"
                value={s.role || 'implementer'}
                onChange={() => {}}
                options={[{ value: s.role || 'implementer', label: `角色：${s.role || '实施者'}` }]}
              />
              <StudioSelect
                ariaLabel={`模板步骤 ${idx + 1} 权限级别`}
                variant="input"
                value={s.permissionLevel}
                onChange={() => {}}
                options={[
                  {
                    value: s.permissionLevel,
                    label: `权限：${PERMISSION_LABELS[s.permissionLevel] ?? s.permissionLevel}`,
                  },
                ]}
              />
              <StudioSelect
                ariaLabel={`模板步骤 ${idx + 1} 回跳目标`}
                variant="input"
                value={typeof s.loopBackToStep === 'number' ? String(s.loopBackToStep) : 'none'}
                onChange={() => {}}
                options={[
                  {
                    value: typeof s.loopBackToStep === 'number' ? String(s.loopBackToStep) : 'none',
                    label:
                      typeof s.loopBackToStep === 'number'
                        ? `回跳至步骤 0${s.loopBackToStep + 1} · 最多 ${s.maxLoops ?? 3} 轮`
                        : '顺序推进',
                  },
                ]}
              />
            </div>

            <div className="cc-wfl-prompt-vars">
              <button type="button" className="cc-mini-btn mono">
                + {'{{task_goal}}'}
              </button>
              <button type="button" className="cc-mini-btn mono">
                + {'{{prev_artifact}}'}
              </button>
            </div>
          </div>
        ))}

        <div className="cc-wfl-pager">
          <Button type="button" size="sm" variant="default">
            <PlusIcon size={12} />
            添加步骤 ({sampleSteps.length}/12)
          </Button>
          <span>修改完成后点击右上角主按钮保存</span>
        </div>
      </section>
    );
  };

  const renderPlanA = () => {
    if (subtab === 'teams') {
      if (!activeTeam) {
        return <StatePanel variant="empty" title="暂无团队预设" actionLabel="刷新列表" onAction={() => {}} />;
      }
      const primaryTeams = teams.slice(0, TEAM_PAGE_SIZE_A);
      const foldedTeams = teams.slice(TEAM_PAGE_SIZE_A);
      const selectedIndex = teams.findIndex((t) => t.id === activeTeam.id);
      return (
        <section className="cc-wfl-panel" aria-label="5 角色团队预设编辑器">
          <div className="cc-wfl-panel-head">
            <div className="cc-wfl-panel-title-wrap">
              <h3 className="cc-wfl-panel-title">5 角色团队预设 · {activeTeam.name}</h3>
              <p className="cc-wfl-panel-sub">
                为编排 / 设计 / 实施 / 审查 / 监督角色配置默认执行器、模型、推理强度与备选降级链。
              </p>
            </div>
            <div className="cc-wfl-panel-actions">
              <Button type="button" size="sm" variant="ghost">
                <PlusIcon size={12} />
                新建团队
              </Button>
              {!activeTeam.isDefault && (
                <Button type="button" size="sm" variant="danger">
                  删除团队
                </Button>
              )}
              <Button type="button" size="sm" variant="default">
                保存角色绑定
              </Button>
            </div>
          </div>

          {teams.length > 1 && (
            <div className="cc-wfl-a-team-tabs" role="tablist" aria-label="选择团队模板">
              <div className="cc-wfl-a-team-strip">
                {primaryTeams.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    role="tab"
                    tabIndex={tpl.id === activeTeam.id ? 0 : -1}
                    aria-selected={tpl.id === activeTeam.id}
                    className={`cc-wfl-team-pill${tpl.id === activeTeam.id ? ' active' : ''}`}
                    title={tpl.name}
                    onClick={() => setSelectedTeamId(tpl.id)}
                  >
                    {tpl.name}
                  </button>
                ))}
              </div>
              {foldedTeams.length > 0 && (
                <details className="cc-wfl-details" open={selectedIndex >= TEAM_PAGE_SIZE_A}>
                  <summary className="cc-wfl-details-summary">
                    显示其余 {foldedTeams.length} 个团队预设
                  </summary>
                  <div className="cc-wfl-a-team-strip" style={{ marginTop: 8 }}>
                    {foldedTeams.map((tpl) => (
                      <button
                        key={tpl.id}
                        type="button"
                        role="tab"
                        tabIndex={tpl.id === activeTeam.id ? 0 : -1}
                        aria-selected={tpl.id === activeTeam.id}
                        className={`cc-wfl-team-pill${tpl.id === activeTeam.id ? ' active' : ''}`}
                        title={tpl.name}
                        onClick={() => setSelectedTeamId(tpl.id)}
                      >
                        {tpl.name}
                      </button>
                    ))}
                  </div>
                </details>
              )}
            </div>
          )}

          <div className="cc-wfl-a-role-grid">
            {activeTeam.roles.map((rb, idx) => renderRoleCard(rb, idx))}
          </div>
        </section>
      );
    }

    return (
      <div style={{ display: 'grid', gap: 12 }}>
        <section className="cc-wfl-panel" aria-label="工作流模板管理">
          <div className="cc-wfl-panel-head">
            <div className="cc-wfl-panel-title-wrap">
              <h3 className="cc-wfl-panel-title">工作流模板管理 ({workflows.length})</h3>
              <p className="cc-wfl-panel-sub">
                内置模板可一键复制改编；自定义流水线支持自由编排步骤、角色、模型与审查循环上限。
              </p>
            </div>
            <div className="cc-wfl-panel-actions">
              <Button
                type="button"
                size="sm"
                variant={builderOpen ? 'default' : 'primary'}
                onClick={() => setBuilderOpen(true)}
              >
                <PlusIcon size={12} />
                新建自定义流水线
              </Button>
            </div>
          </div>

          {workflows.length === 0 ? (
            <StatePanel variant="empty" title="暂无工作流模板" actionLabel="新建自定义流水线" onAction={() => setBuilderOpen(true)} />
          ) : (
            <>
              <div className="cc-wfl-a-catalog">
                {visibleWfs.map((wf) => (
                  <div key={wf.id} className="cc-wfl-a-cat-row">
                    <div className="cc-wfl-a-cat-main">
                      <div className="cc-wfl-a-cat-head">
                        <WorkflowIcon size={13} />
                        <span className="cc-wfl-a-cat-name" title={wf.name}>
                          {wf.name}
                        </span>
                        {wf.isBuiltin ? <Badge tone="purple">内置模板</Badge> : <Badge>自定义</Badge>}
                        <span className="cc-wfl-subbar-meta">{wf.steps.length} 步</span>
                      </div>
                      {wf.description && (
                        <p className="cc-wfl-a-cat-desc" title={wf.description}>
                          {wf.description}
                        </p>
                      )}
                    </div>
                    <div className="cc-wfl-a-cat-actions">
                      <Button type="button" size="sm" variant="default">
                        去启动
                      </Button>
                      <Button type="button" size="sm" variant="ghost" onClick={() => setBuilderOpen(true)}>
                        <CopyIcon size={12} />
                        复制改编
                      </Button>
                      {!wf.isBuiltin && (
                        <>
                          <Button type="button" size="sm" variant="ghost" onClick={() => setBuilderOpen(true)}>
                            <EditPenIcon size={12} />
                            编辑
                          </Button>
                          <Button type="button" size="sm" variant="danger">
                            删除
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
              {workflows.length > RAIL_PAGE_SIZE && (
                <div className="cc-wfl-pager">
                  <span>
                    当前展示 {visibleWfs.length} / {workflows.length} 条模板
                  </span>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setShowAllWfs((v) => !v)}>
                    {showAllWfs
                      ? `仅展示前 ${RAIL_PAGE_SIZE} 条`
                      : `展开其余 ${workflows.length - RAIL_PAGE_SIZE} 条模板`}
                  </Button>
                </div>
              )}
            </>
          )}
        </section>

        {builderOpen && renderStepBuilder()}
      </div>
    );
  };

  const renderPlanB = () => {
    if (subtab === 'teams') {
      if (!activeTeam) {
        return <StatePanel variant="empty" title="暂无团队预设" actionLabel="刷新列表" onAction={() => {}} />;
      }
      return (
        <div className="cc-wfl-b-split">
          <aside className="cc-wfl-b-rail" aria-label="团队预设目录">
            <div className="cc-wfl-b-rail-head">
              <span>共 {teams.length} 个团队预设</span>
              <Button type="button" size="sm" variant="ghost">
                <PlusIcon size={12} />
                新建团队
              </Button>
            </div>
            <div className="cc-wfl-b-rail-list" role="tablist" aria-label="选择团队模板">
              {visibleRailTeams.map((tpl) => {
                const isSelected = tpl.id === activeTeam.id;
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    role="tab"
                    tabIndex={isSelected ? 0 : -1}
                    aria-selected={isSelected}
                    className={`cc-wfl-b-item${isSelected ? ' is-selected' : ''}`}
                    onClick={() => setSelectedTeamId(tpl.id)}
                  >
                    <div className="cc-wfl-b-item-top">
                      <span className="cc-wfl-b-item-title">{tpl.name}</span>
                      <span className="cc-wfl-b-item-tag">{tpl.isDefault ? '默认' : '自定义'}</span>
                    </div>
                    <span className="cc-wfl-b-item-sub">{summarizeTeamHarnesses(tpl.roles)}</span>
                  </button>
                );
              })}
            </div>
            {teams.length > RAIL_PAGE_SIZE && (
              <div className="cc-wfl-pager">
                <span>
                  {visibleRailTeams.length}/{teams.length}
                </span>
                <Button type="button" size="sm" variant="ghost" onClick={() => setShowAllTeams((v) => !v)}>
                  {showAllTeams
                    ? `收起至 ${RAIL_PAGE_SIZE} 个`
                    : `展开其余 ${teams.length - RAIL_PAGE_SIZE} 个团队`}
                </Button>
              </div>
            )}
          </aside>

          <section className="cc-wfl-panel cc-wfl-b-canvas" aria-label="5 角色团队配置画布">
            <div className="cc-wfl-panel-head">
              <div className="cc-wfl-panel-title-wrap">
                <h3 className="cc-wfl-panel-title">5 角色团队预设 · {activeTeam.name}</h3>
                <p className="cc-wfl-panel-sub">
                  横向三联选择执行器 / 模型 / 推理强度，自动跟随宿主机或绑定自定义渠道。
                </p>
              </div>
              <div className="cc-wfl-panel-actions">
                {!activeTeam.isDefault && (
                  <Button type="button" size="sm" variant="danger">
                    删除团队
                  </Button>
                )}
                <Button type="button" size="sm" variant="primary">
                  保存角色绑定
                </Button>
              </div>
            </div>
            <div className="cc-wfl-b-role-list">
              {activeTeam.roles.map((rb, idx) => renderRoleCard(rb, idx))}
            </div>
          </section>
        </div>
      );
    }

    if (workflows.length === 0 && !builderOpen) {
      return (
        <StatePanel
          variant="empty"
          title="暂无工作流模板"
          actionLabel="新建自定义流水线"
          onAction={() => setBuilderOpen(true)}
        />
      );
    }

    return (
      <div className="cc-wfl-b-split">
        <aside className="cc-wfl-b-rail" aria-label="流水线模板目录">
          <div className="cc-wfl-b-rail-head">
            <span>共 {workflows.length} 条模板</span>
            <Button
              type="button"
              size="sm"
              variant={builderOpen ? 'default' : 'ghost'}
              onClick={() => setBuilderOpen(true)}
            >
              <PlusIcon size={12} />
              新建自定义流水线
            </Button>
          </div>
          <div className="cc-wfl-b-rail-list">
            {visibleWfs.map((wf) => {
              const isSelected = !builderOpen && wf.id === activeWf?.id;
              const hasLoop = wf.steps.some((s) => typeof s.loopBackToStep === 'number');
              return (
                <button
                  key={wf.id}
                  type="button"
                  className={`cc-wfl-b-item${isSelected ? ' is-selected' : ''}`}
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={() => {
                    setSelectedWfId(wf.id);
                    setBuilderOpen(false);
                  }}
                >
                  <div className="cc-wfl-b-item-top">
                    <span className="cc-wfl-b-item-title">{wf.name}</span>
                    <span className="cc-wfl-b-item-tag">{wf.isBuiltin ? '内置' : '自定义'}</span>
                  </div>
                  <span className="cc-wfl-b-item-sub">
                    {wf.steps.length} 步{hasLoop ? ' · 审查修复循环' : ' · 顺序推进'}
                  </span>
                </button>
              );
            })}
          </div>
          {workflows.length > RAIL_PAGE_SIZE && (
            <div className="cc-wfl-pager">
              <span>
                {visibleWfs.length}/{workflows.length}
              </span>
              <Button type="button" size="sm" variant="ghost" onClick={() => setShowAllWfs((v) => !v)}>
                {showAllWfs
                  ? `收起至 ${RAIL_PAGE_SIZE} 条`
                  : `展开其余 ${workflows.length - RAIL_PAGE_SIZE} 条模板`}
              </Button>
            </div>
          )}
        </aside>

        <div className="cc-wfl-b-canvas">
          {builderOpen || !activeWf ? (
            renderStepBuilder()
          ) : (
            <section className="cc-wfl-panel" aria-label="流水线模板详情检视">
              <div className="cc-wfl-panel-head">
                <div className="cc-wfl-panel-title-wrap">
                  <div className="cc-wfl-a-cat-head">
                    <WorkflowIcon size={14} />
                    <h3 className="cc-wfl-panel-title">{activeWf.name}</h3>
                    {activeWf.isBuiltin ? <Badge tone="purple">内置模板</Badge> : <Badge>自定义</Badge>}
                  </div>
                  {activeWf.description && <p className="cc-wfl-panel-sub">{activeWf.description}</p>}
                </div>
                <div className="cc-wfl-panel-actions">
                  <Button type="button" size="sm" variant="primary">
                    去启动
                  </Button>
                  <Button type="button" size="sm" variant="default" onClick={() => setBuilderOpen(true)}>
                    <CopyIcon size={12} />
                    复制改编
                  </Button>
                  {!activeWf.isBuiltin && (
                    <>
                      <Button type="button" size="sm" variant="ghost" onClick={() => setBuilderOpen(true)}>
                        <EditPenIcon size={12} />
                        编辑
                      </Button>
                      <Button type="button" size="sm" variant="danger">
                        删除
                      </Button>
                    </>
                  )}
                </div>
              </div>

              <div className="cc-wfl-step-preview-list">
                {activeWf.steps.map((s, idx) => (
                  <div key={`pv-${idx}`} className="cc-wfl-step-preview-row">
                    <span className="cc-wfl-step-num">{String(idx + 1).padStart(2, '0')}</span>
                    <div className="cc-wfl-step-preview-body">
                      <div className="cc-wfl-step-preview-top">
                        <span className="cc-wfl-step-preview-name">{s.name}</span>
                        {s.reviewGate && <Badge tone="amber">审查门禁</Badge>}
                      </div>
                      <div className="cc-wfl-step-preview-meta">
                        <span className="mono" title={`${s.harness} / ${s.model}`}>
                          {s.harness} · {shortenModel(s.model)}
                        </span>
                        <span>{PERMISSION_LABELS[s.permissionLevel] ?? s.permissionLevel}</span>
                        {typeof s.loopBackToStep === 'number' && (
                          <span>
                            回跳步骤 0{s.loopBackToStep + 1}（上限 {s.maxLoops ?? 3} 轮）
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="cc-wfl-root" data-wfl-proposal={variant}>
      <div className="cc-wfl-topbar">
        <div className="cc-wfl-heading">
          <h2 className="cc-wfl-title">多 Agent 工作流与总控编排</h2>
        </div>
        <div className="cc-wfl-top-actions">
          <div className="v3-segmented" role="tablist" aria-label="工作流分区导航">
            <button type="button" role="tab" aria-selected={false} tabIndex={-1}>
              <PlayIcon size={12} />
              启动流水线
            </button>
            <button type="button" role="tab" aria-selected={false} tabIndex={-1}>
              <ClockIcon size={12} />
              执行记录 (2 运行中 / 3)
            </button>
            <button type="button" role="tab" aria-selected={true} tabIndex={0} className="active">
              <SlidersIcon size={12} />
              团队与流水线库
            </button>
          </div>
          <Button type="button" size="sm" variant="ghost">
            <RefreshIcon size={12} />
            刷新模型
          </Button>
          <Button type="button" size="sm" variant="default">
            <RefreshIcon size={12} />
            刷新列表
          </Button>
        </div>
      </div>

      <div className="cc-wfl-subbar">
        <div
          ref={subtabsRef}
          className="v3-segmented cc-wfl-subtabs"
          role="tablist"
          aria-label="预设库子分区"
          onKeyDown={handleSubtabKeyDown}
        >
          <button
            type="button"
            role="tab"
            tabIndex={subtab === 'teams' ? 0 : -1}
            aria-selected={subtab === 'teams'}
            className={subtab === 'teams' ? 'active' : ''}
            onClick={() => setSubtab('teams')}
          >
            5 角色团队预设 ({teams.length})
          </button>
          <button
            type="button"
            role="tab"
            tabIndex={subtab === 'workflows' ? 0 : -1}
            aria-selected={subtab === 'workflows'}
            className={subtab === 'workflows' ? 'active' : ''}
            onClick={() => setSubtab('workflows')}
          >
            流水线模板库 ({workflows.length})
          </button>
        </div>
        <span className="cc-wfl-subbar-meta">
          {subtab === 'teams'
            ? '修改角色配置后跨主机与项目全局复用'
            : '内置模板不可删可复制改编，自定义步骤最多 12 步'}
        </span>
      </div>

      {variant === 'a' ? renderPlanA() : renderPlanB()}
    </div>
  );
}
