import type { HarnessKind } from '@cc-agent/protocol';
import { useState } from 'react';
import {
  AlertCircleIcon,
  ClockIcon,
  CloseIcon,
  CopyIcon,
  FolderIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  ServerIcon,
  SlidersIcon,
  StopSquareIcon,
} from '../../../components/ui/icons';
import { HarnessBadge, StatePanel, StudioSelect } from '../../../components/ui/primitives';
import type { TeamTemplateItem, WorkflowItem, WorkflowRunItem } from '../../../lib/api';
import {
  readyTeamTemplates,
  readyWorkflowRuns,
  readyWorkflows,
  stressTeamTemplates,
  stressWorkflowRuns,
  stressWorkflows,
  workflowFixtureHosts,
  workflowFixtureProjects,
} from './workflowFixtureData';

export interface WorkflowProposalProps {
  variant: 'a' | 'b';
  dataset: 'ready' | 'stress' | 'empty';
  initialLaunchMode?: 'pipeline' | 'orchestrator';
}

const ROLE_LABELS: Record<string, { short: string; label: string }> = {
  orchestrator: { short: '编', label: '编排者' },
  designer: { short: '设', label: '设计者' },
  implementer: { short: '实', label: '实施者' },
  reviewer: { short: '审', label: '审查者' },
  supervisor: { short: '监', label: '监督者' },
};

const HARNESS_OPTIONS = [
  { value: 'codex', label: 'OpenAI Codex (订阅)' },
  { value: 'claude', label: 'Claude Code (订阅)' },
  { value: 'antigravity', label: 'Antigravity (订阅)' },
  { value: 'ch_or_prod', label: 'OpenRouter BYOK' },
];

const EFFORT_OPTIONS = [
  { value: 'low', label: '低推理' },
  { value: 'medium', label: '中推理' },
  { value: 'high', label: '高推理' },
  { value: 'xhigh', label: '极高推理' },
];

const SCENARIO_PAGE_SIZE = 6;

export function WorkflowABProposal({
  variant,
  dataset,
  initialLaunchMode = 'pipeline',
}: WorkflowProposalProps) {
  const workflows: WorkflowItem[] =
    dataset === 'empty' ? [] : dataset === 'stress' ? stressWorkflows : readyWorkflows;
  const teams: TeamTemplateItem[] =
    dataset === 'empty' ? [] : dataset === 'stress' ? stressTeamTemplates : readyTeamTemplates;
  const runs: WorkflowRunItem[] =
    dataset === 'empty' ? [] : dataset === 'stress' ? stressWorkflowRuns : readyWorkflowRuns;

  const [launchMode, setLaunchMode] = useState<'pipeline' | 'orchestrator'>(initialLaunchMode);
  const [selectedHostId, setSelectedHostId] = useState(workflowFixtureHosts[0]!.id);
  const [selectedWfId, setSelectedWfId] = useState(workflows[0]?.id ?? '');
  const [selectedTeamId, setSelectedTeamId] = useState(teams[0]?.id ?? '');
  const [projectId, setProjectId] = useState(workflowFixtureProjects[0]!.id);
  const [isolation, setIsolation] = useState('worktree');
  const [goalText, setGoalText] = useState('');
  const [titleText, setTitleText] = useState('');
  const [autoSwitch, setAutoSwitch] = useState(dataset !== 'stress');
  const [safeReturn, setSafeReturn] = useState(true);
  const [autoJump, setAutoJump] = useState(true);
  const [showAllScenarios, setShowAllScenarios] = useState(false);

  const activeRuns = runs.filter((r) => r.status === 'running' || r.status === 'paused' || r.status === 'queued');
  const activeWf = workflows.find((w) => w.id === selectedWfId) ?? workflows[0] ?? null;
  const activeTeam = teams.find((t) => t.id === selectedTeamId) ?? teams[0] ?? null;
  const selectedProj = workflowFixtureProjects.find((p) => p.id === projectId) ?? workflowFixtureProjects[0]!;
  const isStress = dataset === 'stress';

  const visibleScenarios = showAllScenarios
    ? workflows
    : workflows.slice(0, variant === 'a' ? 8 : SCENARIO_PAGE_SIZE);

  const topbar = (
    <div className="cc-wfab-topbar">
      <h1 className="cc-wfab-title">多 Agent 工作流与总控编排</h1>
      <div className="cc-wfab-top-right">
        <div className="cc-wfab-nav-tabs" role="tablist" aria-label="工作流分区导航">
          <button type="button" role="tab" aria-selected={true} className="cc-wfab-nav-tab is-active">
            <PlayIcon size={12} />
            <span>启动流水线</span>
          </button>
          <button type="button" role="tab" aria-selected={false} className="cc-wfab-nav-tab">
            <ClockIcon size={12} />
            <span>
              执行记录 ({activeRuns.length > 0 ? `${activeRuns.length} 运行中 / ` : ''}
              {runs.length})
            </span>
          </button>
          <button type="button" role="tab" aria-selected={false} className="cc-wfab-nav-tab">
            <SlidersIcon size={12} />
            <span>团队与流水线库</span>
          </button>
        </div>
        <button type="button" className="cc-wfab-btn is-ghost">
          <RefreshIcon size={12} />
          <span>刷新模型</span>
        </button>
        <button type="button" className="cc-wfab-btn">
          <RefreshIcon size={12} />
          <span>刷新列表</span>
        </button>
      </div>
    </div>
  );

  const activeStrip = activeRuns.length > 0 && (
    <div className="cc-wfab-active-strip" role="status" aria-label="运行中的工作流">
      {activeRuns.slice(0, 1).map((r) => (
        <div key={r.id} className="cc-wfab-active-row">
          <div className="cc-wfab-active-meta">
            <span className={`cc-wfab-tag ${r.status === 'paused' ? 'is-warn' : 'is-live'}`}>
              {r.status === 'paused' ? '已暂停' : '运行中'}
            </span>
            <span className="cc-wfab-active-title">{r.taskTitle || r.workflowName}</span>
            <span className="cc-wfab-active-sub mono">
              步骤 {r.currentStepIndex + 1}/{r.totalSteps || 4}
              {r.loopCount > 0 ? ` · 第 ${r.loopCount} 轮修复` : ''}
            </span>
          </div>
          <div className="cc-wfab-active-actions">
            {activeRuns.length > 1 && (
              <button type="button" className="cc-wfab-btn is-ghost">
                全部 {activeRuns.length} 个运行中 →
              </button>
            )}
            <button type="button" className="cc-wfab-btn is-ghost">
              查看会话 →
            </button>
            <button type="button" className="cc-wfab-btn is-danger">
              <StopSquareIcon size={11} />
              <span>终止工作流</span>
            </button>
          </div>
        </div>
      ))}
    </div>
  );

  const hostBar = (
    <div className="cc-wfab-host-bar">
      <div className="cc-wfab-host-left">
        <span className="cc-wfab-host-label">
          <ServerIcon size={12} />
          <span>本次落盘</span>
        </span>
        <div className="cc-wfab-host-pills" role="group" aria-label="选择工作流运行落盘宿主机">
          {workflowFixtureHosts.map((h) => {
            const active = selectedHostId === h.id;
            return (
              <button
                key={h.id}
                type="button"
                aria-pressed={active}
                className={`cc-wfab-host-pill${active ? ' is-active' : ''}`}
                onClick={() => setSelectedHostId(h.id)}
              >
                <span className={`cc-wfab-dot${h.online ? ' is-online' : ''}`} />
                <span className="cc-wfab-host-name">{h.name}</span>
                <span className="cc-wfab-host-os mono">
                  {h.os === 'win32' ? 'Windows' : h.os === 'darwin' ? 'macOS' : 'Linux'}
                </span>
              </button>
            );
          })}
        </div>
      </div>
      <span className="cc-wfab-host-proj">
        <FolderIcon size={12} />
        <span>当前项目：</span>
        <strong>{selectedProj.name}</strong>
      </span>
    </div>
  );

  const modeSwitch = (
    <div className="cc-wfab-mode-switch" role="tablist" aria-label="选择多 Agent 协作模式">
      <button
        type="button"
        role="tab"
        aria-selected={launchMode === 'pipeline'}
        className={`cc-wfab-mode-card${launchMode === 'pipeline' ? ' is-active' : ''}`}
        onClick={() => setLaunchMode('pipeline')}
      >
        <div className="cc-wfab-mode-head">
          <span className="cc-wfab-mode-title">全自动按步流水线</span>
          <span className="cc-wfab-tag">无人值守</span>
        </div>
        <span className="cc-wfab-mode-desc">按「规划 → 实现 → 独立盲审 → 修复」固定工序自动接力完成</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={launchMode === 'orchestrator'}
        className={`cc-wfab-mode-card${launchMode === 'orchestrator' ? ' is-active' : ''}`}
        onClick={() => setLaunchMode('orchestrator')}
      >
        <div className="cc-wfab-mode-head">
          <span className="cc-wfab-mode-title">总控沟通会话</span>
          <span className="cc-wfab-tag">5 角色协同</span>
        </div>
        <span className="cc-wfab-mode-desc">先与「编排者」对话对齐方案，审批计划后再按 5 角色派单</span>
      </button>
    </div>
  );

  const renderStepOrRoleCards = () => {
    if (launchMode === 'orchestrator' && activeTeam) {
      return (
        <section className="cc-wfab-section" aria-label="总控与 5 角色分工配置">
          <div className="cc-wfab-section-head">
            <div className="cc-wfab-section-title-col">
              <h2 className="cc-wfab-section-title">总控与 5 角色分工（{activeTeam.name}）</h2>
              <p className="cc-wfab-section-sub">
                编排者为直接对话总控主会话，其余角色按需经 MCP 派单
              </p>
            </div>
            <div className="cc-wfab-head-actions">
              <button type="button" className="cc-wfab-btn is-ghost">
                管理团队预设库 →
              </button>
              <button type="button" className="cc-wfab-btn" disabled>
                保存 5 角色配置
              </button>
            </div>
          </div>

          <div className={variant === 'a' ? 'cc-wfab-steps-grid-a' : 'cc-wfab-steps-stream-b'}>
            {activeTeam.roles.map((rb, idx) => {
              const meta = ROLE_LABELS[rb.role] ?? { short: '角', label: rb.label };
              const exhausted = isStress && rb.harness === 'codex';
              const tight = rb.harness === 'claude' && !rb.channelId;
              return (
                <div
                  key={rb.role}
                  className={`cc-wfab-step-card${exhausted ? ' is-error' : tight ? ' is-warn' : ''}`}
                >
                  <div className="cc-wfab-step-head">
                    <div className="cc-wfab-step-ident">
                      <span className="cc-wfab-step-num">{meta.short}</span>
                      <span className="cc-wfab-step-name">{rb.label || meta.label}</span>
                      {rb.role === 'orchestrator' && <span className="cc-wfab-tag is-live">总控主会话</span>}
                    </div>
                    <div className="cc-wfab-step-meta">
                      <HarnessBadge kind={(rb.harness as HarnessKind) || 'codex'} />
                      {exhausted ? (
                        <span className="cc-wfab-tag is-alert">已耗尽 0%</span>
                      ) : tight ? (
                        <span className="cc-wfab-tag is-warn">余量 9%</span>
                      ) : (
                        <span className="cc-wfab-tag">余量充足</span>
                      )}
                      <span className="cc-wfab-tag">{rb.permissionLevel === 'read_only' ? '只读' : '标准读写'}</span>
                    </div>
                  </div>

                  <div className="cc-wfab-picker-row">
                    <StudioSelect
                      ariaLabel={`总控角色 ${rb.label} 执行器`}
                      className="cc-wfab-select"
                      value={rb.channelId || rb.harness}
                      onChange={() => {}}
                      options={HARNESS_OPTIONS}
                    />
                    <StudioSelect
                      ariaLabel={`总控角色 ${rb.label} 模型`}
                      className="cc-wfab-select"
                      value={rb.model}
                      onChange={() => {}}
                      options={[{ value: rb.model, label: rb.model }]}
                    />
                    <StudioSelect
                      ariaLabel={`总控角色 ${rb.label} 推理`}
                      className="cc-wfab-select"
                      value={rb.effort}
                      onChange={() => {}}
                      options={EFFORT_OPTIONS}
                    />
                  </div>

                  {exhausted && (
                    <div className="cc-wfab-alert-bar is-error" role="alert">
                      <span className="cc-wfab-alert-msg">
                        <AlertCircleIcon size={13} />
                        <span>DESKTOP-Q6CO5U9 的 Codex 额度已耗尽，建议切换备选或开启自动切换</span>
                      </span>
                      <button type="button" className="cc-wfab-btn">
                        切换至备选
                      </button>
                    </div>
                  )}

                  <div className="cc-wfab-fb-row">
                    <div className="cc-wfab-fb-chips">
                      <span>备选链：</span>
                      {rb.fallbacks.length === 0 ? (
                        <span>未配置</span>
                      ) : (
                        rb.fallbacks.map((fb, fi) => (
                          <span key={`${rb.role}-${fi}`} className="cc-wfab-fb-chip">
                            <span className="cc-wfab-fb-model mono">{fb.model}</span>
                            {isStress && idx === 0 && fi === 1 && (
                              <span className="cc-wfab-fb-status">· 不可用</span>
                            )}
                            <button type="button" className="cc-wfab-fb-del" aria-label="移除备选">
                              <CloseIcon size={11} />
                            </button>
                          </span>
                        ))
                      )}
                    </div>
                    <button type="button" className="cc-wfab-btn is-ghost">
                      + 备选模型
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      );
    }

    if (!activeWf) return null;

    return (
      <>
        <section className="cc-wfab-section" aria-label="选择场景流水线与团队预设">
          <div className="cc-wfab-section-head">
            <div className="cc-wfab-section-title-col">
              <h2 className="cc-wfab-section-title">场景流水线（{workflows.length}）</h2>
              <p className="cc-wfab-section-sub">{activeWf.description}</p>
            </div>
            <div className="cc-wfab-head-actions">
              <button type="button" className="cc-wfab-btn is-ghost">
                <CopyIcon size={12} />
                <span>复制改编</span>
              </button>
              <button type="button" className="cc-wfab-btn">
                <PlusIcon size={12} />
                <span>自定义流水线</span>
              </button>
            </div>
          </div>

          <div className="cc-wfab-scenario-grid" role="tablist" aria-label="切换工作流场景模板">
            {visibleScenarios.map((wf) => {
              const selected = wf.id === activeWf.id;
              const hasLoop = wf.steps.some((s) => typeof s.loopBackToStep === 'number');
              return (
                <button
                  key={wf.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`cc-wfab-scenario-card${selected ? ' is-active' : ''}`}
                  onClick={() => setSelectedWfId(wf.id)}
                >
                  <div className="cc-wfab-scenario-head">
                    <span className="cc-wfab-scenario-name" title={wf.name}>
                      {wf.name}
                    </span>
                    <span className="cc-wfab-tag">{wf.isBuiltin ? '内置' : '自定义'}</span>
                  </div>
                  <div className="cc-wfab-scenario-meta mono">
                    <span>{wf.steps.length} 步</span>
                    {hasLoop && <span>· 审查修复循环</span>}
                  </div>
                </button>
              );
            })}
          </div>

          {workflows.length > (variant === 'a' ? 8 : SCENARIO_PAGE_SIZE) && (
            <div>
              <button
                type="button"
                className="cc-wfab-btn is-ghost"
                onClick={() => setShowAllScenarios((v) => !v)}
              >
                {showAllScenarios
                  ? '收起场景列表'
                  : `显示全部 ${workflows.length} 个场景模板（剩余 ${workflows.length - visibleScenarios.length} 个）`}
              </button>
            </div>
          )}

          <div className="cc-wfab-preset-bar">
            <div className="cc-wfab-preset-left">
              <span className="cc-wfab-host-label">团队预设</span>
              <div className="cc-wfab-preset-select-wrap">
                <StudioSelect
                  ariaLabel="选择团队预设"
                  className="cc-wfab-select"
                  value={selectedTeamId}
                  onChange={setSelectedTeamId}
                  options={teams.map((t) => ({ value: t.id, label: `套用：${t.name}` }))}
                />
              </div>
            </div>
            <button type="button" className="cc-wfab-btn is-ghost">
              管理 5 角色与降级链 →
            </button>
          </div>
        </section>

        <section className="cc-wfab-section" aria-label="步骤模型编排">
          <div className="cc-wfab-section-head">
            <div className="cc-wfab-section-title-col">
              <h2 className="cc-wfab-section-title">步骤模型编排（{activeWf.steps.length} 步 · 所见即所跑）</h2>
              <p className="cc-wfab-section-sub">直选每步执行器、模型、推理强度与备选降级链</p>
            </div>
            <div className="cc-wfab-head-actions">
              <button type="button" className="cc-wfab-btn" disabled>
                保存步骤编排
              </button>
            </div>
          </div>

          <div className={variant === 'a' ? 'cc-wfab-steps-grid-a' : 'cc-wfab-steps-stream-b'}>
            {activeWf.steps.map((step, idx) => {
              const exhausted = isStress && step.harness === 'codex';
              const tight = step.harness === 'claude' && !step.channelId;
              return (
                <div
                  key={`${step.name}-${idx}`}
                  className={`cc-wfab-step-card${exhausted ? ' is-error' : tight ? ' is-warn' : ''}`}
                >
                  <div className="cc-wfab-step-head">
                    <div className="cc-wfab-step-ident">
                      <span className="cc-wfab-step-num mono">{String(idx + 1).padStart(2, '0')}</span>
                      <span className="cc-wfab-step-name" title={step.name}>
                        {step.name}
                      </span>
                    </div>
                    <div className="cc-wfab-step-meta">
                      <HarnessBadge kind={(step.harness as HarnessKind) || 'codex'} />
                      {step.reviewGate && <span className="cc-wfab-tag is-live">审查门禁</span>}
                      {typeof step.loopBackToStep === 'number' && (
                        <span className="cc-wfab-tag is-warn">
                          ↺ 回 {String(step.loopBackToStep + 1).padStart(2, '0')}
                        </span>
                      )}
                      {exhausted ? (
                        <span className="cc-wfab-tag is-alert">已耗尽</span>
                      ) : tight ? (
                        <span className="cc-wfab-tag is-warn">余量 9%</span>
                      ) : null}
                      <button type="button" className="cc-wfab-btn is-ghost">
                        高级
                      </button>
                    </div>
                  </div>

                  <div className="cc-wfab-picker-row">
                    <StudioSelect
                      ariaLabel={`步骤 ${idx + 1} 执行器`}
                      className="cc-wfab-select"
                      value={step.channelId || step.harness}
                      onChange={() => {}}
                      options={HARNESS_OPTIONS}
                    />
                    <StudioSelect
                      ariaLabel={`步骤 ${idx + 1} 模型`}
                      className="cc-wfab-select"
                      value={step.model}
                      onChange={() => {}}
                      options={[{ value: step.model, label: step.model }]}
                    />
                    <StudioSelect
                      ariaLabel={`步骤 ${idx + 1} 推理强度`}
                      className="cc-wfab-select"
                      value={step.effort}
                      onChange={() => {}}
                      options={EFFORT_OPTIONS}
                    />
                  </div>

                  {exhausted && (
                    <div className="cc-wfab-alert-bar is-error" role="alert">
                      <span className="cc-wfab-alert-msg">
                        <AlertCircleIcon size={13} />
                        <span>Codex 额度已耗尽，可一键切至备选通道或开启自动切换</span>
                      </span>
                      <button type="button" className="cc-wfab-btn">
                        切换至备选
                      </button>
                    </div>
                  )}

                  <div className="cc-wfab-fb-row">
                    <div className="cc-wfab-fb-chips">
                      <span>备选链：</span>
                      {(step.fallbacks ?? []).length === 0 ? (
                        <span>{step.outputArtifact ? `产物 ${step.outputArtifact}` : '按默认顺序'}</span>
                      ) : (
                        (step.fallbacks ?? []).map((fb, fi) => (
                          <span key={`${idx}-${fi}`} className="cc-wfab-fb-chip">
                            <span className="cc-wfab-fb-model mono">{fb.model}</span>
                            {isStress && idx === 0 && fi === 1 && (
                              <span className="cc-wfab-fb-status">· 不可用</span>
                            )}
                            <button type="button" className="cc-wfab-fb-del" aria-label="移除备选">
                              <CloseIcon size={11} />
                            </button>
                          </span>
                        ))
                      )}
                    </div>
                    <button type="button" className="cc-wfab-btn is-ghost">
                      + 备选模型
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      </>
    );
  };

  const launchpadBody = (
    <>
      <div className="cc-wfab-form-grid">
        <div className="cc-wfab-field">
          <div className="cc-wfab-label">
            <span>目标项目</span>
            <button type="button" className="cc-wfab-btn is-ghost">
              <PlusIcon size={11} />
              <span>新建项目</span>
            </button>
          </div>
          <StudioSelect
            ariaLabel="选择目标项目"
            className="cc-wfab-select"
            value={projectId}
            onChange={setProjectId}
            options={workflowFixtureProjects.map((p) => ({ value: p.id, label: p.name }))}
          />
        </div>

        <div className="cc-wfab-field">
          <span className="cc-wfab-label">执行隔离模式</span>
          <StudioSelect
            ariaLabel="选择执行隔离模式"
            className="cc-wfab-select"
            value={isolation}
            onChange={setIsolation}
            options={[
              { value: 'worktree', label: 'Worktree 独立分支（推荐）' },
              { value: 'main_dir', label: '当前目录原地执行' },
            ]}
          />
        </div>
      </div>

      <label className="cc-wfab-field">
        <span className="cc-wfab-label">
          <span>{launchMode === 'orchestrator' ? '首条沟通指令（选填）' : '任务目标（必填）'}</span>
          <span className="cc-wfab-active-sub">Ctrl+Enter 快捷启动</span>
        </span>
        <textarea
          className="cc-wfab-textarea"
          value={goalText}
          onChange={(e) => setGoalText(e.target.value)}
          placeholder={
            launchMode === 'orchestrator'
              ? '留空直接进入总控对话窗口边聊边定；或写下初步需求…'
              : '描述需求背景、验收标准与关注边界…'
          }
        />
      </label>

      <label className="cc-wfab-field">
        <span className="cc-wfab-label">
          <span>{launchMode === 'orchestrator' ? '会话标题（选填）' : '任务标题（选填）'}</span>
        </span>
        <input
          className="cc-wfab-input"
          value={titleText}
          onChange={(e) => setTitleText(e.target.value)}
          placeholder="留空自动提取首行"
        />
      </label>

      <div className="cc-wfab-launch-footer">
        <div className="cc-wfab-checks">
          <label className="cc-wfab-check">
            <input type="checkbox" checked={autoSwitch} onChange={(e) => setAutoSwitch(e.target.checked)} />
            <span>限流自动切换</span>
          </label>
          <label className="cc-wfab-check">
            <input type="checkbox" checked={safeReturn} onChange={(e) => setSafeReturn(e.target.checked)} />
            <span>恢复后安全切回</span>
          </label>
          <label className="cc-wfab-check">
            <input type="checkbox" checked={autoJump} onChange={(e) => setAutoJump(e.target.checked)} />
            <span>启动即进入会话</span>
          </label>
        </div>

        <div className="cc-wfab-cta-wrap">
          {isStress && !autoSwitch && (
            <span className="cc-wfab-blocker" role="alert">
              存在额度耗尽步骤，请切换备选或开启自动切换
            </span>
          )}
          <button
            type="button"
            className="cc-wfab-btn is-primary"
            disabled={isStress && !autoSwitch}
          >
            <PlayIcon size={12} />
            <span>{launchMode === 'orchestrator' ? '创建并进入总控会话 →' : '运行此工作流'}</span>
          </button>
        </div>
      </div>
    </>
  );

  if (dataset === 'empty') {
    return (
      <div className="cc-wfab-root" data-proposal={variant}>
        {topbar}
        <StatePanel
          variant="empty"
          title="暂无可用工作流模板"
          description="云端尚未初始化工作流模板，可点击「刷新列表」或新建一条自定义流水线。"
          actionLabel="新建自定义流水线"
          onAction={() => {}}
        />
      </div>
    );
  }

  /* ── Plan A: Single-Column Editorial Launchpad ── */
  if (variant === 'a') {
    return (
      <div className="cc-wfab-root" data-proposal="a">
        {topbar}
        {activeStrip}
        {hostBar}
        {modeSwitch}
        {renderStepOrRoleCards()}
        <section className="cc-wfab-section" aria-label="绑定项目与任务目标">
          <div className="cc-wfab-section-head">
            <h2 className="cc-wfab-section-title">绑定项目、护栏与任务目标</h2>
          </div>
          {launchpadBody}
        </section>
      </div>
    );
  }

  /* ── Plan B: Split Launch Workbench (Left Sticky Launchpad + Right Orchestration Stream) ── */
  return (
    <div className="cc-wfab-root" data-proposal="b">
      {topbar}
      {activeStrip}
      {hostBar}

      <div className="cc-wfab-b-shell">
        <aside className="cc-wfab-b-launch" aria-label="任务起飞台">
          <div className="cc-wfab-section-title-col">
            <h2 className="cc-wfab-section-title">任务起飞台</h2>
            <p className="cc-wfab-section-sub">选定模式与目标即可立即起飞，右侧同步微调模型编排</p>
          </div>
          {modeSwitch}
          {launchpadBody}
        </aside>

        <div className="cc-wfab-b-orch">{renderStepOrRoleCards()}</div>
      </div>
    </div>
  );
}
