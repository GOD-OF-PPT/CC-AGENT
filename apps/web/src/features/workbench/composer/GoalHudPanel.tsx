import { useEffect, useMemo, useRef, useState } from 'react';
import { hasActiveConfirmArm, useConfirmArm } from '../../../components/ui/ConfirmArm';
import { Banner, Button } from '../../../components/ui/primitives';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  PlayIcon,
  PlusIcon,
  StopSquareIcon,
} from '../../../components/ui/icons';
import {
  tasksApi,
  type GoalAcceptanceCriterion,
  type GoalActionPayload,
  type GoalConfigInput,
  type GoalModeStatus,
  type TaskGoalContract,
} from '../../../lib/api';
import { attachTouchScrollGuard, isFinePointerDevice } from '../../../lib/mobileTouch';
import { formatUiError } from '../../../lib/uiError';
import { CHILD_DISMISSIBLE_POPOVER_SELECTOR } from '../../../lib/useModalFocus';

const UPPER_OVERLAY_OR_POPOVER_SELECTOR = [
  '[aria-modal="true"]',
  '.v3-modal-backdrop',
  '.v3-approval-sheet-backdrop',
  '.v5-mobile-control-sheet',
  '.v3-model-sheet-backdrop',
  '.v3-mobile-sheet-backdrop',
  '.v3-overflow-popover',
  '.cc-composer-popover',
  '.v4-theme-preset-popover',
  '.v4-rail-popover',
  '.v3-snooze-menu',
  '.v3-thread-ctx-menu',
  CHILD_DISMISSIBLE_POPOVER_SELECTOR,
].join(', ');

export interface DraftGoalState {
  enabled: boolean;
  objective: string;
  acceptanceCriteria: Array<{ id: string; title: string; passes: boolean; evidence?: string }>;
  verifyCommand: string;
  maxIterations: number;
  autoRotateContext: boolean;
}

export const DEFAULT_DRAFT_GOAL_STATE: DraftGoalState = {
  enabled: false,
  objective: '',
  acceptanceCriteria: [],
  verifyCommand: '',
  maxIterations: 15,
  autoRotateContext: true,
};

interface GoalHudPanelProps {
  composerMode: 'new' | 'task' | 'external';
  taskId?: string | null;
  taskGoal: TaskGoalContract | null;
  draftGoal: DraftGoalState;
  busy?: boolean;
  openConfigurator?: boolean;
  onCloseConfigurator?: () => void;
  onChangeDraftGoal: (next: DraftGoalState) => void;
  onGoalAction?: (payload: GoalActionPayload) => Promise<void>;
}

const STATUS_META: Record<
  GoalModeStatus,
  { label: string; badgeClass: string; dotClass: string }
> = {
  active: { label: '目标推进中', badgeClass: 'is-active', dotClass: 'pulse' },
  verifying: { label: '验证门禁执行中…', badgeClass: 'is-verifying', dotClass: 'pulse' },
  paused: { label: '目标已暂停', badgeClass: 'is-paused', dotClass: '' },
  blocked: { label: '目标已熔断', badgeClass: 'is-blocked', dotClass: '' },
  completed: { label: '目标已达成', badgeClass: 'is-completed', dotClass: '' },
};

const MAX_ITER_PRESETS = [10, 15, 25, 50];

/**
 * Criteria can be removed from the middle of the list, so `length + 1` would collide with a
 * surviving id (e.g. `ac-1`, `ac-3` + new -> `ac-3`) and make toggle/remove hit two rows.
 */
export function allocateCriterionId(existing: ReadonlyArray<{ id: string }>): string {
  const used = new Set(existing.map((c) => c.id));
  let n = existing.length + 1;
  while (used.has(`ac-${n}`)) n++;
  return `ac-${n}`;
}

export function GoalHudPanel({
  composerMode,
  taskId,
  taskGoal,
  draftGoal,
  busy = false,
  openConfigurator = false,
  onCloseConfigurator,
  onChangeDraftGoal,
  onGoalAction,
}: GoalHudPanelProps) {
  const [expanded, setExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showVerifyLog, setShowVerifyLog] = useState(false);
  const [suggestedCmds, setSuggestedCmds] = useState<string[]>([]);
  const [newAcText, setNewAcText] = useState('');
  const stopGoalConfirm = useConfirmArm(3500);

  // Local editable form state synced when expanded or taskGoal changes
  const [editObjective, setEditObjective] = useState('');
  const [editCriteria, setEditCriteria] = useState<GoalAcceptanceCriterion[]>([]);
  const [editVerifyCmd, setEditVerifyCmd] = useState('');
  const [editMaxIter, setEditMaxIter] = useState(15);
  const [editAutoRotate, setEditAutoRotate] = useState(true);
  const [isEditorDirty, setIsEditorDirty] = useState(false);

  const toggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const objectiveRef = useRef<HTMLTextAreaElement | null>(null);
  const fetchedSuggestionsForRef = useRef<string | null>(null);
  const prevTaskIdRef = useRef<string | null | undefined>(taskId);
  const prevDrawerOpenRef = useRef(false);
  const wasDrawerOpenForResetRef = useRef(false);

  const isDrawerOpen = expanded || openConfigurator;
  const isTaskWithGoal = composerMode === 'task' && Boolean(taskGoal);
  const isVisible = isTaskWithGoal || draftGoal.enabled || openConfigurator;
  const controlsDisabled = busy || saving;
  const controlsDisabledRef = useRef(controlsDisabled);
  controlsDisabledRef.current = controlsDisabled;
  const onCloseConfiguratorRef = useRef(onCloseConfigurator);
  onCloseConfiguratorRef.current = onCloseConfigurator;
  const taskIdRef = useRef(taskId);
  taskIdRef.current = taskId;

  useEffect(() => {
    setActionError(null);
    stopGoalConfirm.disarm();
  }, [taskId, stopGoalConfirm.disarm]);

  useEffect(() => {
    const prevOpen = wasDrawerOpenForResetRef.current;
    wasDrawerOpenForResetRef.current = isDrawerOpen;
    if (prevOpen && !isDrawerOpen) {
      setActionError(null);
      stopGoalConfirm.disarm();
    }
  }, [isDrawerOpen, stopGoalConfirm.disarm]);

  useEffect(() => {
    if (!openConfigurator) return;
    setExpanded(true);
    if (!isFinePointerDevice()) return;
    const timer = window.setTimeout(() => objectiveRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [openConfigurator]);

  useEffect(() => {
    if (!isVisible || !isDrawerOpen || !drawerRef.current) return;
    return attachTouchScrollGuard(drawerRef.current, {
      verticalScrollSelectors: ['.v3-goal-ac-list', '.v3-goal-verify-log'],
      allowSelfVerticalScroll: true,
    });
  }, [isVisible, isDrawerOpen]);

  useEffect(() => {
    if (!isVisible || !isDrawerOpen) return;
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape') return;
      if (e.defaultPrevented || hasActiveConfirmArm()) return;
      if (document.querySelector(UPPER_OVERLAY_OR_POPOVER_SELECTOR)) return;
      e.preventDefault();
      e.stopPropagation();
      if (controlsDisabledRef.current) return;
      setActionError(null);
      stopGoalConfirm.disarm();
      setIsEditorDirty(false);
      setExpanded(false);
      onCloseConfiguratorRef.current?.();
      toggleBtnRef.current?.focus();
    };
    window.addEventListener('keydown', onKeyCapture, true);
    return () => window.removeEventListener('keydown', onKeyCapture, true);
  }, [isVisible, isDrawerOpen, stopGoalConfirm.disarm]);

  // Sync editor state from active taskGoal or draftGoal when drawer opens or source updates,
  // while protecting unsaved user edits in an open dirty drawer from background WS turn updates.
  useEffect(() => {
    const taskChanged = prevTaskIdRef.current !== taskId;
    const justOpened = !prevDrawerOpenRef.current && isDrawerOpen;
    prevTaskIdRef.current = taskId;
    prevDrawerOpenRef.current = isDrawerOpen;

    const preserveDirtyEdits = isDrawerOpen && isEditorDirty && !taskChanged && !justOpened;
    if (preserveDirtyEdits) {
      if (composerMode === 'task' && taskGoal) {
        const remoteById = new Map(taskGoal.acceptanceCriteria.map((c) => [c.id, c]));
        setEditCriteria((prev) =>
          prev.map((local) => {
            const remote = remoteById.get(local.id);
            if (!remote || local.passes || !remote.passes) return local;
            return {
              ...local,
              passes: true,
              evidence: remote.evidence || local.evidence,
            };
          }),
        );
      }
      return;
    }

    if (taskChanged || justOpened) {
      setIsEditorDirty(false);
    }
    if (composerMode === 'task' && taskGoal) {
      setEditObjective(taskGoal.objective);
      setEditCriteria(taskGoal.acceptanceCriteria);
      setEditVerifyCmd(taskGoal.verifyCommand ?? '');
      setEditMaxIter(taskGoal.maxIterations);
      setEditAutoRotate(taskGoal.autoRotateContext);
    } else {
      setEditObjective(draftGoal.objective);
      setEditCriteria(draftGoal.acceptanceCriteria);
      setEditVerifyCmd(draftGoal.verifyCommand);
      setEditMaxIter(draftGoal.maxIterations);
      setEditAutoRotate(draftGoal.autoRotateContext);
    }
  }, [composerMode, taskId, taskGoal, draftGoal, isDrawerOpen, isEditorDirty]);

  // Lazily fetch suggested safe verify commands when drawer opens for a task
  useEffect(() => {
    if (!isDrawerOpen || composerMode !== 'task' || !taskId) return;
    if (fetchedSuggestionsForRef.current === taskId) return;
    fetchedSuggestionsForRef.current = taskId;
    let cancelled = false;
    void tasksApi
      .getGoal(taskId)
      .then((res) => {
        if (!cancelled && Array.isArray(res.suggestedVerifyCommands)) {
          setSuggestedCmds(res.suggestedVerifyCommands);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isDrawerOpen, composerMode, taskId]);

  const progress = useMemo(() => {
    const list = taskGoal ? taskGoal.acceptanceCriteria : draftGoal.acceptanceCriteria;
    const passed = list.filter((c) => c.passes).length;
    return { passed, total: list.length };
  }, [taskGoal, draftGoal.acceptanceCriteria]);

  if (!isVisible) return null;

  const verificationConfigured = Boolean(taskGoal?.verifyCommand?.trim());
  const verificationRunning = taskGoal?.status === 'verifying';
  const unverifiedCompletion = verificationConfigured && taskGoal?.status === 'completed' &&
    (taskGoal.lastVerifyOk !== true || taskGoal.history.at(-1)?.verifyExitCode !== 0);
  const statusMeta = taskGoal ? STATUS_META[unverifiedCompletion ? 'blocked' : taskGoal.status] : null;
  const showVerifyResult = verificationConfigured && !verificationRunning && !unverifiedCompletion;
  const lastVerifyOk = showVerifyResult ? taskGoal?.lastVerifyOk : null;
  const verifyOutput = showVerifyResult ? taskGoal?.lastVerifyOutput : null;
  const goalReason = unverifiedCompletion
    ? '当前目标缺少通过的验证结果，请重试验证'
    : taskGoal?.lastDecisionReason || taskGoal?.objective;

  async function runTaskAction(payload: GoalActionPayload): Promise<boolean> {
    if (!onGoalAction) return false;
    const reqTaskId = taskId;
    setSaving(true);
    setActionError(null);
    try {
      await onGoalAction(payload);
      return true;
    } catch (err) {
      if (taskIdRef.current === reqTaskId) {
        setActionError(formatUiError(err, '目标操作失败，请重试'));
      }
      return false;
    } finally {
      setSaving(false);
    }
  }

  function closeDrawer(restoreFocus = false) {
    setActionError(null);
    stopGoalConfirm.disarm();
    setIsEditorDirty(false);
    setExpanded(false);
    onCloseConfigurator?.();
    if (restoreFocus) {
      toggleBtnRef.current?.focus();
    }
  }

  function handleAddCriterion() {
    const title = newAcText.trim();
    if (!title) return;
    const nextId = allocateCriterionId(editCriteria);
    const nextList: GoalAcceptanceCriterion[] = [
      ...editCriteria,
      { id: nextId, title: title.slice(0, 280), passes: false, locked: false },
    ];
    setEditCriteria(nextList);
    setNewAcText('');
    setIsEditorDirty(true);
  }

  function handleToggleCriterion(id: string) {
    const reqTaskId = taskId;
    const prevList = editCriteria;
    const nextList = prevList.map((item) => {
      if (item.id !== id) return item;
      const nextPass = !item.passes;
      return {
        ...item,
        passes: nextPass,
        evidence: nextPass ? item.evidence || '人工确认通过' : item.evidence,
      };
    });
    setEditCriteria(nextList);
    if (isTaskWithGoal && onGoalAction) {
      void runTaskAction({
        action: 'update',
        acceptanceCriteria: nextList,
      }).then((ok) => {
        if (!ok && taskIdRef.current === reqTaskId) {
          setEditCriteria(prevList);
        }
      });
    }
  }

  function handleRemoveCriterion(id: string) {
    setEditCriteria((prev) => prev.filter((item) => item.id !== id));
    setIsEditorDirty(true);
  }

  async function handleSaveContract(reviveNow: boolean) {
    const reqTaskId = taskId;
    const cleanedObjective = editObjective.trim();
    const cleanedCmd = editVerifyCmd.trim() || null;
    const pendingAc = newAcText.trim();
    const mergedCriteria: GoalAcceptanceCriterion[] = pendingAc
      ? [
          ...editCriteria,
          {
            id: allocateCriterionId(editCriteria),
            title: pendingAc.slice(0, 280),
            passes: false,
            locked: false,
          },
        ]
      : editCriteria;

    if (composerMode === 'task' && onGoalAction) {
      const ok = await runTaskAction({
        action: taskGoal ? 'update' : 'arm',
        ...(cleanedObjective ? { objective: cleanedObjective } : {}),
        ...(taskGoal || mergedCriteria.length > 0 ? { acceptanceCriteria: mergedCriteria } : {}),
        verifyCommand: cleanedCmd,
        maxIterations: editMaxIter,
        autoRotateContext: editAutoRotate,
        reviveNow,
      });
      if (ok && taskIdRef.current === reqTaskId) {
        if (pendingAc) {
          setEditCriteria(mergedCriteria);
          setNewAcText('');
        }
        closeDrawer(true);
      }
      return;
    }

    if (pendingAc) {
      setEditCriteria(mergedCriteria);
      setNewAcText('');
    }
    onChangeDraftGoal({
      enabled: true,
      objective: cleanedObjective,
      acceptanceCriteria: mergedCriteria.map((c) => ({
        id: c.id,
        title: c.title,
        passes: c.passes,
        ...(c.evidence ? { evidence: c.evidence } : {}),
      })),
      verifyCommand: cleanedCmd ?? '',
      maxIterations: editMaxIter,
      autoRotateContext: editAutoRotate,
    });
    closeDrawer(true);
  }

  return (
    <div
      className={`v3-goal-hud ${statusMeta ? statusMeta.badgeClass : 'is-draft'}`}
      role="region"
      aria-label="目标模式控制台"
    >
      {/* Compact 1-Line Live HUD Header */}
      <div className="v3-goal-hud-bar">
        <button
          ref={toggleBtnRef}
          type="button"
          className="v3-goal-hud-toggle"
          onClick={() => (isDrawerOpen ? closeDrawer() : setExpanded(true))}
          aria-expanded={isDrawerOpen}
        >
          {isDrawerOpen ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
          <span className={`v3-goal-hud-pill ${statusMeta ? statusMeta.badgeClass : 'is-draft'}`}>
            {statusMeta?.dotClass ? <span className="v3-goal-hud-dot" aria-hidden="true" /> : null}
            <span>{statusMeta ? statusMeta.label : '目标模式已就绪'}</span>
          </span>

          {taskGoal ? (
            <>
              <span className="v3-goal-hud-metric mono">
                第 {taskGoal.currentIteration}/{taskGoal.maxIterations} 轮
              </span>
              <span className="v3-goal-hud-metric mono">
                验收 {progress.passed}/{progress.total}
              </span>
              {verificationConfigured && (
                <span
                  className={`v3-goal-hud-verify-chip mono ${
                    lastVerifyOk === true
                      ? 'ok'
                      : lastVerifyOk === false
                        ? 'fail'
                        : ''
                  }`}
                  title={`硬验证门禁：${taskGoal.verifyCommand}`}
                >
                  {lastVerifyOk === true
                    ? '✓ '
                    : lastVerifyOk === false
                      ? '✕ '
                      : '⌘ '}
                  {taskGoal.verifyCommand}
                </span>
              )}
              <span
                className="v3-goal-hud-reason"
                title={goalReason}
              >
                {goalReason}
              </span>
            </>
          ) : (
            <span className="v3-goal-hud-reason">
              {draftGoal.objective.trim()
                ? `${draftGoal.objective.trim().replace(/\s+/g, ' ')}${draftGoal.verifyCommand.trim() ? ` · 验证：${draftGoal.verifyCommand.trim()}` : ''}`
                : '发送下一条指令将立即进入长程自治推进（未达验收标准 0 延迟续跑）'}
            </span>
          )}
        </button>

        <div className="v3-goal-hud-actions">
          {taskGoal ? (
            <>
              {(taskGoal.status === 'active' || taskGoal.status === 'verifying') && (
                <button
                  type="button"
                  className="cc-mini-btn"
                  disabled={controlsDisabled}
                  onClick={() => void runTaskAction({ action: 'pause' })}
                >
                  <StopSquareIcon size={11} /> 暂停
                </button>
              )}
              {(taskGoal.status === 'paused' || taskGoal.status === 'blocked') && (
                <button
                  type="button"
                  className="cc-mini-btn v3-goal-resume-btn"
                  disabled={controlsDisabled}
                  onClick={() => void runTaskAction({ action: 'resume', reviveNow: true })}
                >
                  <PlayIcon size={11} /> 继续推进
                </button>
              )}
              {verificationConfigured && !verificationRunning && (
                <button
                  type="button"
                  className="cc-mini-btn"
                  disabled={controlsDisabled}
                  onClick={() => void runTaskAction({ action: 'verify_now' })}
                >
                  {lastVerifyOk === false || unverifiedCompletion ? '重试验证' : '立即验证'}
                </button>
              )}
              <button
                type="button"
                className="cc-mini-btn"
                disabled={controlsDisabled}
                onClick={() => (isDrawerOpen ? closeDrawer(true) : setExpanded(true))}
              >
                {isDrawerOpen ? '收起' : '清单/配置'}
              </button>
              {(() => {
                const needsStopConfirm =
                  taskGoal.status === 'active' || taskGoal.status === 'verifying';
                const isStopArmed = needsStopConfirm && stopGoalConfirm.armed;
                const executeStop = async () => {
                  const ok = await runTaskAction({ action: 'stop' });
                  if (ok) closeDrawer();
                };
                return (
                  <button
                    type="button"
                    className={`cc-mini-btn${isStopArmed ? ' v3-inline-confirm-danger' : ''}`}
                    title={isStopArmed ? '再次点击确认退出目标模式' : '退出目标模式'}
                    aria-label={isStopArmed ? '确认退出目标模式' : '退出目标模式'}
                    disabled={controlsDisabled}
                    onClick={() => {
                      if (needsStopConfirm) {
                        stopGoalConfirm.trigger(executeStop);
                      } else {
                        void executeStop();
                      }
                    }}
                  >
                    {isStopArmed ? <span>确认退出?</span> : <CloseIcon size={11} />}
                  </button>
                );
              })()}
            </>
          ) : (
            <>
              <button
                type="button"
                className="cc-mini-btn"
                onClick={() => (isDrawerOpen ? closeDrawer(true) : setExpanded(true))}
              >
                {isDrawerOpen ? '收起配置' : '配置契约'}
              </button>
              <button
                type="button"
                className="cc-mini-btn"
                title="关闭目标模式"
                aria-label="关闭目标模式"
                onClick={() => {
                  closeDrawer();
                  onChangeDraftGoal({ ...DEFAULT_DRAFT_GOAL_STATE });
                }}
              >
                <CloseIcon size={11} />
              </button>
            </>
          )}
        </div>
      </div>

      {actionError && (
        <div className="v3-goal-inline-error" role="alert">
          <span className="v3-goal-inline-error-text">{actionError}</span>
          <button
            type="button"
            className="cc-mini-btn v3-goal-inline-error-close"
            aria-label="关闭目标错误提示"
            onClick={() => setActionError(null)}
          >
            <CloseIcon size={10} />
          </button>
        </div>
      )}

      {/* Expandable Contract & Interactive Acceptance Checklist Drawer */}
      {isDrawerOpen && (
        <div
          ref={drawerRef}
          className="v3-goal-hud-drawer"
          data-escape-trap="true"
        >
          {goalReason && (lastVerifyOk === false || unverifiedCompletion) && (
            <Banner tone="amber">{goalReason}</Banner>
          )}
          <div className="v3-goal-hud-field">
            <label className="v3-goal-hud-label">目标总纲（留空时自动以发送的首条指令作为目标）</label>
            <textarea
              ref={objectiveRef}
              className="cc-input v3-goal-textarea"
              rows={2}
              value={editObjective}
              disabled={controlsDisabled}
              placeholder="例如：重构鉴权模块，补齐单测并确保 pnpm typecheck && pnpm test 全绿…"
              onChange={(e) => {
                setEditObjective(e.target.value);
                setIsEditorDirty(true);
              }}
            />
          </div>

          <div className="v3-goal-hud-field">
            <div className="v3-goal-hud-label-row">
              <span className="v3-goal-hud-label">
                验收标准清单（默认未通过，需客观证据方可勾选）
              </span>
              <span className="v3-goal-hud-count mono">
                {editCriteria.filter((c) => c.passes).length}/{editCriteria.length}
              </span>
            </div>

            {editCriteria.length > 0 && (
              <ul className="v3-goal-ac-list">
                {editCriteria.map((ac) => (
                  <li key={ac.id} className={`v3-goal-ac-item ${ac.passes ? 'passed' : ''}`}>
                    <label className="v3-goal-ac-check">
                      <input
                        type="checkbox"
                        checked={ac.passes}
                        disabled={controlsDisabled}
                        onChange={() => handleToggleCriterion(ac.id)}
                      />
                      <span className="v3-goal-ac-id mono">{ac.id}</span>
                      <span className="v3-goal-ac-title">{ac.title}</span>
                    </label>
                    {ac.evidence && (
                      <span className="v3-goal-ac-evidence" title={ac.evidence}>
                        <CheckIcon size={10} /> {ac.evidence}
                      </span>
                    )}
                    <button
                      type="button"
                      className="v3-goal-ac-del"
                      aria-label={`移除验收项 ${ac.id}`}
                      disabled={controlsDisabled}
                      onClick={() => handleRemoveCriterion(ac.id)}
                    >
                      <CloseIcon size={10} />
                    </button>
                  </li>
                ))}
              </ul>
            )}

            <div className="v3-goal-ac-add-row">
              <input
                type="text"
                className="cc-input v3-goal-ac-input"
                value={newAcText}
                disabled={controlsDisabled}
                placeholder="添加具体验收条件，按 Enter 加入清单…"
                onChange={(e) => {
                  setNewAcText(e.target.value);
                  setIsEditorDirty(true);
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    e.preventDefault();
                    handleAddCriterion();
                  }
                }}
              />
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={controlsDisabled || !newAcText.trim()}
                onClick={handleAddCriterion}
              >
                <PlusIcon size={12} /> 添加
              </Button>
            </div>
          </div>

          <div className="v3-goal-hud-grid">
            <div className="v3-goal-hud-field">
              <label className="v3-goal-hud-label">硬验证门禁命令（Exit 0 才允许完工）</label>
              <input
                type="text"
                className="cc-input mono v3-goal-verify-input"
                value={editVerifyCmd}
                disabled={controlsDisabled}
                placeholder="如：pnpm test 或 go test ./..."
                onChange={(e) => {
                  setEditVerifyCmd(e.target.value);
                  setIsEditorDirty(true);
                }}
              />
              {suggestedCmds.length > 0 && (
                <div className="v3-goal-suggest-chips">
                  {suggestedCmds.slice(0, 5).map((cmd) => (
                    <button
                      key={cmd}
                      type="button"
                      className={`v3-goal-suggest-chip mono ${editVerifyCmd === cmd ? 'active' : ''}`}
                      disabled={controlsDisabled}
                      aria-pressed={editVerifyCmd === cmd}
                      onClick={() => {
                        setEditVerifyCmd(cmd);
                        setIsEditorDirty(true);
                      }}
                    >
                      {cmd}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="v3-goal-hud-field">
              <label className="v3-goal-hud-label">自治保护护栏</label>
              <div className="v3-goal-guardrails">
                <div className="v3-goal-iter-presets">
                  <span>最大轮次</span>
                  {MAX_ITER_PRESETS.map((n) => (
                    <button
                      key={n}
                      type="button"
                      className={`v3-goal-suggest-chip mono ${editMaxIter === n ? 'active' : ''}`}
                      disabled={controlsDisabled}
                      aria-pressed={editMaxIter === n}
                      onClick={() => {
                        setEditMaxIter(n);
                        setIsEditorDirty(true);
                      }}
                    >
                      {n}
                    </button>
                  ))}
                </div>
                <label className="v3-goal-watchdog-check">
                  <input
                    type="checkbox"
                    checked={editAutoRotate}
                    disabled={controlsDisabled}
                    onChange={(e) => {
                      setEditAutoRotate(e.target.checked);
                      setIsEditorDirty(true);
                    }}
                  />
                  <span>上下文 ≥ 75% 自动换新会话接力（防上下文腐烂）</span>
                </label>
              </div>
            </div>
          </div>

          {verifyOutput && (
            <div className="v3-goal-verify-log-wrap">
              <button
                type="button"
                className="cc-mini-btn"
                onClick={() => setShowVerifyLog((v) => !v)}
              >
                {showVerifyLog ? '收起验证输出' : '查看最近验证命令输出'}
              </button>
              {showVerifyLog && (
                <pre className="v3-goal-verify-log mono">{verifyOutput}</pre>
              )}
            </div>
          )}

          <div className="v3-goal-editor-footer">
            <span className="v3-goal-editor-sub">
              {composerMode === 'task'
                ? '同步写入 .agents/task/goal.json；回合结束 0 延迟判定续跑，连续 3 轮无进展自动熔断'
                : '确认后在下方输入框输入需求并发送即可自动以目标模式启动'}
            </span>
            <div className="v3-goal-editor-actions">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={controlsDisabled}
                onClick={() => closeDrawer(true)}
              >
                取消
              </Button>
              {composerMode === 'task' && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={controlsDisabled || (!editObjective.trim() && !taskGoal)}
                  onClick={() => void handleSaveContract(false)}
                >
                  保存契约
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={controlsDisabled || (composerMode === 'task' && !editObjective.trim() && !taskGoal)}
                onClick={() => void handleSaveContract(true)}
              >
                {saving
                  ? '保存中…'
                  : composerMode === 'task'
                    ? '保存并立即推进'
                    : '启用目标模式'}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function buildGoalConfigFromDraft(
  draft: DraftGoalState,
  fallbackObjective: string,
): GoalConfigInput {
  return {
    enabled: true,
    objective: draft.objective.trim() || fallbackObjective.trim(),
    ...(draft.acceptanceCriteria.length > 0
      ? {
          acceptanceCriteria: draft.acceptanceCriteria.map((c) => ({
            id: c.id,
            title: c.title,
            passes: c.passes,
            ...(c.evidence ? { evidence: c.evidence } : {}),
          })),
        }
      : {}),
    ...(draft.verifyCommand.trim() ? { verifyCommand: draft.verifyCommand.trim() } : {}),
    maxIterations: draft.maxIterations,
    autoRotateContext: draft.autoRotateContext,
  };
}
