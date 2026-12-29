import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { HarnessKind } from '@cc-agent/protocol';
import { AlertCircleIcon, ArrowRightIcon, CheckIcon, CloseIcon } from '../../components/ui/icons';
import { Button } from '../../components/ui/primitives';
import type { SwitchPreflightResponse, SwitchRecommendedAlternativeItem } from '../../lib/api';
import {
  acquireModelSheetBodyLock,
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  useBackDismiss,
} from '../../lib/mobileTouch';
import { useModalFocus } from '../../lib/useModalFocus';

const HARNESS_DISPLAY_LABELS: Record<HarnessKind, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  droid: 'Droid',
  antigravity: 'Antigravity',
  dsh: 'DSH',
  pty: 'Terminal',
};

export interface StagedSwitchBannerProps {
  fromHarness: string;
  targetHarness: HarnessKind;
  targetModel?: string;
  bridgeMcpNames: string[];
  bridgeSkillSlugs: string[];
  handoffSource?: 'explicit_skill' | 'auto_snapshot';
  wasPausedFromRunning?: boolean;
  willResumeNativeThread?: boolean;
  busy?: boolean;
  resuming?: boolean;
  resumeError?: string | null;
  onClearError?: () => void;
  onResumeNow: () => void;
  onForceFreshResume?: () => void;
  onCancel?: () => void;
}

export function StagedSwitchBanner({
  fromHarness,
  targetHarness,
  targetModel,
  bridgeMcpNames,
  bridgeSkillSlugs,
  handoffSource,
  wasPausedFromRunning,
  willResumeNativeThread,
  busy,
  resuming,
  resumeError,
  onClearError,
  onResumeNow,
  onForceFreshResume,
  onCancel,
}: StagedSwitchBannerProps) {
  const targetLabel = HARNESS_DISPLAY_LABELS[targetHarness] ?? targetHarness;
  const fromLabel =
    HARNESS_DISPLAY_LABELS[fromHarness as HarnessKind] ?? fromHarness;
  const hasBridges = bridgeMcpNames.length > 0 || bridgeSkillSlugs.length > 0;
  const isActionDisabled = Boolean(busy || resuming);
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const showResumeError = Boolean(!resuming && resumeError && dismissedError !== resumeError);
  const resumeBtnRef = useRef<HTMLButtonElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const focusRafRef = useRef<number | null>(null);

  useEffect(() => {
    if (!resumeError || resuming) setDismissedError(null);
  }, [resumeError, resuming]);

  useEffect(() => {
    return () => {
      if (focusRafRef.current !== null) {
        window.cancelAnimationFrame(focusRafRef.current);
        focusRafRef.current = null;
      }
    };
  }, []);

  const handleDismissError = () => {
    if (resumeError) {
      setDismissedError(resumeError);
    }
    onClearError?.();
    if (focusRafRef.current !== null) {
      window.cancelAnimationFrame(focusRafRef.current);
    }
    focusRafRef.current = window.requestAnimationFrame(() => {
      focusRafRef.current = null;
      const preferred =
        resumeBtnRef.current && !resumeBtnRef.current.disabled
          ? resumeBtnRef.current
          : cancelBtnRef.current && !cancelBtnRef.current.disabled
            ? cancelBtnRef.current
            : (resumeBtnRef.current ?? cancelBtnRef.current);
      preferred?.focus();
    });
  };

  const standbyTitle = wasPausedFromRunning
    ? `已暂停 ${fromLabel} 并携带 Handoff 切至 ${targetLabel}${targetModel ? ` · ${targetModel}` : ''} 待命`
    : `已携带 Worktree + Handoff 切至 ${targetLabel}${targetModel ? ` · ${targetModel}` : ''} 待命`;
  const standbySub =
    handoffSource === 'explicit_skill'
      ? '（沿用 /handoff 技能交接单，开启干净新会话）'
      : willResumeNativeThread
        ? `（自 ${fromLabel} · 将热恢复原生线程 + 离线磁盘对账）`
        : `（自 ${fromLabel} · 已生成最新 Handoff 快照，开启干净新会话）`;

  return (
    <div
      className={`cc-staged-switch-banner${resuming ? ' is-resuming' : ''}`}
      aria-busy={resuming ? true : undefined}
    >
      <div className="cc-staged-switch-meta">
        <div className="cc-staged-switch-status" role="status" aria-live="polite">
          <span className="cc-staged-switch-title">
            {resuming ? <span className="v3-spinner" aria-hidden="true" /> : <CheckIcon size={12} />}
            {resuming
              ? `正在启动 ${targetLabel}${targetModel ? ` · ${targetModel}` : ''}…`
              : standbyTitle}
          </span>
          <span className="cc-staged-switch-sub">
            {resuming
              ? '（正在连接宿主机注入 Worktree 与 Handoff 交接上下文…）'
              : standbySub}
          </span>
        </div>
        {hasBridges && (
          <span className="cc-staged-switch-bridges">
            {bridgeMcpNames.map((m) => (
              <span key={`mcp-${m}`} className="cc-staged-bridge-pill is-mcp">
                桥接 MCP: {m}
              </span>
            ))}
            {bridgeSkillSlugs.map((s) => (
              <span key={`skill-${s}`} className="cc-staged-bridge-pill is-skill">
                镜像 Skill: {s}
              </span>
            ))}
          </span>
        )}
        {showResumeError && resumeError && (
          <div className="cc-staged-switch-error" role="alert">
            <AlertCircleIcon size={12} />
            <span className="cc-staged-switch-error-text">切换启动失败：{resumeError}</span>
            <button
              type="button"
              className="cc-mini-btn cc-staged-switch-error-close"
              aria-label="忽略此错误提示"
              onClick={handleDismissError}
            >
              <CloseIcon size={10} />
            </button>
          </div>
        )}
      </div>

      <div className="cc-staged-switch-actions">
        <span className="cc-staged-switch-hint">
          {resuming ? '请稍候，无需重复点击' : '输入新任务回车即继续，或'}
        </span>
        <button
          ref={resumeBtnRef}
          type="button"
          className="cc-mini-btn cc-staged-switch-primary-btn"
          disabled={isActionDisabled}
          aria-busy={resuming ? true : undefined}
          onClick={onResumeNow}
        >
          {resuming ? <span className="v3-spinner" aria-hidden="true" /> : <ArrowRightIcon size={11} />}
          <span>
            {resuming
              ? `正在启动 ${targetLabel} 续跑…`
              : resumeError
                ? '重试续跑'
                : '直接续跑未完任务'}
          </span>
        </button>
        {!resuming && resumeError && onForceFreshResume && (
          <button
            type="button"
            className="cc-mini-btn"
            disabled={isActionDisabled}
            title="新建干净线程并携带完整 Handoff 与进度账本继续"
            onClick={onForceFreshResume}
          >
            新建清爽线程接力
          </button>
        )}
        {onCancel && (
          <button
            ref={cancelBtnRef}
            type="button"
            className="cc-mini-btn"
            disabled={isActionDisabled}
            title="取消待命切换，恢复原执行器"
            onClick={onCancel}
          >
            恢复原引擎
          </button>
        )}
      </div>
    </div>
  );
}

export interface PreparedHandoffBannerProps {
  fromHarness: string;
  focusArgs?: string;
  tempPath?: string;
  path?: string;
  busy?: boolean;
  onOpenSwitcher: () => void;
}

export function PreparedHandoffBanner({
  fromHarness,
  focusArgs,
  tempPath,
  path,
  busy,
  onOpenSwitcher,
}: PreparedHandoffBannerProps) {
  const fromLabel = HARNESS_DISPLAY_LABELS[fromHarness as HarnessKind] ?? fromHarness;
  const displayPath = tempPath || path || '.agents/task/handoff.md';
  return (
    <div className="cc-staged-switch-banner" role="status" aria-live="polite">
      <div className="cc-staged-switch-meta">
        <span className="cc-staged-switch-title">
          <CheckIcon size={12} />
          /handoff 技能交接单已就绪
        </span>
        <span className="cc-staged-switch-sub" title={displayPath}>
          （来自 {fromLabel}
          {focusArgs ? ` · 聚焦：${focusArgs}` : ''} · 切换任意引擎并发送新任务时将原样带入）
        </span>
      </div>
      <div className="cc-staged-switch-actions">
        <button
          type="button"
          className="cc-mini-btn cc-staged-switch-primary-btn"
          disabled={Boolean(busy)}
          onClick={onOpenSwitcher}
        >
          <ArrowRightIcon size={11} />
          <span>切换引擎接力</span>
        </button>
      </div>
    </div>
  );
}

export interface SwitchPreflightModalProps {
  preflight: SwitchPreflightResponse;
  actionLabel: string;
  busy?: boolean;
  onConfirmProceed: () => void | Promise<unknown>;
  onForkToWorktree?: () => void | Promise<unknown>;
  onSelectAlternative: (alt: SwitchRecommendedAlternativeItem) => void | Promise<unknown>;
  onClose: () => void;
}

export function SwitchPreflightModal({
  preflight,
  actionLabel,
  busy,
  onConfirmProceed,
  onForkToWorktree,
  onSelectAlternative,
  onClose,
}: SwitchPreflightModalProps) {
  const titleId = useId();
  const targetLabel = HARNESS_DISPLAY_LABELS[preflight.targetHarness] ?? preflight.targetHarness;
  const directoryConflicts = preflight.warnings.filter((w) => w.kind === 'directory_occupied');
  const capabilityWarnings = preflight.warnings.filter((w) => w.kind !== 'directory_occupied');
  const hasDirectoryConflict = directoryConflicts.length > 0;
  const effectiveActionLabel = hasDirectoryConflict ? '中断占用会话并继续' : actionLabel;
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const actionSeqRef = useRef(0);
  const actionInFlightRef = useRef(false);
  const syncTickLockRef = useRef(false);
  const mountedRef = useRef(true);
  const busyPropRef = useRef(Boolean(busy));
  busyPropRef.current = Boolean(busy);
  const [pendingAction, setPendingAction] = useState<'confirm' | 'fork' | 'alt' | null>(null);
  const [syncLockSeq, setSyncLockSeq] = useState(0);

  const effectiveBusy = Boolean(busy || pendingAction !== null);
  const busyRef = useRef(effectiveBusy);
  busyRef.current = effectiveBusy;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actionSeqRef.current += 1;
      actionInFlightRef.current = false;
      syncTickLockRef.current = false;
    };
  }, []);

  useEffect(() => {
    actionSeqRef.current += 1;
    actionInFlightRef.current = false;
    syncTickLockRef.current = false;
    setPendingAction(null);
  }, [preflight]);

  useEffect(() => {
    if (!busy) {
      actionSeqRef.current += 1;
      actionInFlightRef.current = false;
      syncTickLockRef.current = false;
      setPendingAction(null);
    }
  }, [busy]);

  useEffect(() => {
    if (syncTickLockRef.current) {
      syncTickLockRef.current = false;
      actionInFlightRef.current = false;
    }
  }, [syncLockSeq]);

  const runGuardedAction = useCallback(
    (kind: 'confirm' | 'fork' | 'alt', fn?: () => void | Promise<unknown>) => {
      if (!fn || busyRef.current || actionInFlightRef.current) return;
      const seq = ++actionSeqRef.current;
      actionInFlightRef.current = true;
      let result: void | Promise<unknown>;
      try {
        result = fn();
      } catch (err) {
        if (actionSeqRef.current === seq) {
          actionInFlightRef.current = false;
          syncTickLockRef.current = false;
          busyRef.current = busyPropRef.current;
          if (mountedRef.current) setPendingAction(null);
        }
        throw err;
      }
      if (
        result !== null &&
        (typeof result === 'object' || typeof result === 'function') &&
        typeof (result as PromiseLike<unknown>).then === 'function'
      ) {
        syncTickLockRef.current = false;
        busyRef.current = true;
        if (mountedRef.current) setPendingAction(kind);
        const unlock = () => {
          if (actionSeqRef.current !== seq) return;
          actionInFlightRef.current = false;
          busyRef.current = busyPropRef.current;
          if (mountedRef.current) setPendingAction(null);
        };
        Promise.resolve(result).then(unlock, unlock);
      } else {
        syncTickLockRef.current = true;
        if (mountedRef.current) setSyncLockSeq((n) => n + 1);
        queueMicrotask(() => {
          if (actionSeqRef.current === seq && syncTickLockRef.current) {
            syncTickLockRef.current = false;
            actionInFlightRef.current = false;
          }
        });
      }
    },
    [],
  );

  useBackDismiss(
    Boolean(preflight),
    () => {
      if (busyRef.current) return false;
      onClose();
      return true;
    },
    'switch-preflight-modal',
  );

  useModalFocus({
    open: Boolean(preflight),
    containerRef: cardRef,
    canClose: !effectiveBusy,
    initialFocusSelector: '.v3-switch-preflight-foot button:not([disabled])',
    onClose,
  });

  useEffect(() => {
    const releaseBodyLock = acquireModelSheetBodyLock();
    const d1 = backdropRef.current ? attachBackdropTouchLock(backdropRef.current) : undefined;
    const d2 = cardRef.current
      ? attachTouchScrollGuard(cardRef.current, { verticalScrollSelectors: ['.v3-switch-preflight-body'] })
      : undefined;
    return () => {
      d1?.();
      d2?.();
      releaseBodyLock();
    };
  }, []);

  return (
    <div
      ref={backdropRef}
      className="v3-modal-backdrop v3-switch-preflight-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-busy={effectiveBusy ? true : undefined}
      style={{ zIndex: 136 }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !effectiveBusy) onClose();
      }}
    >
      <div ref={cardRef} tabIndex={-1} className="v3-modal-card v3-switch-preflight-card">
        <div className="v3-modal-head">
          <h2 id={titleId} className="v3-switch-preflight-title">
            <AlertCircleIcon size={16} />
            <span>切换至 {targetLabel} 前的环境预检</span>
          </h2>
          <button
            type="button"
            className="v3-modal-close-btn"
            aria-label="关闭"
            title="关闭"
            disabled={effectiveBusy}
            onClick={onClose}
          >
            <CloseIcon size={15} />
          </button>
        </div>

        <div className="v3-switch-preflight-body">
          {(preflight.autoBridgeMcps.length > 0 ||
            preflight.autoBridgeSkills.length > 0 ||
            preflight.ruleFilesToAnchor.length > 0) && (
            <div className="v3-switch-preflight-box is-bridge">
              <div className="v3-switch-preflight-box-title">以下能力已自动准备随会话零污染桥接：</div>
              {preflight.autoBridgeMcps.length > 0 && (
                <div>• MCP Server：{preflight.autoBridgeMcps.join('、')}</div>
              )}
              {preflight.autoBridgeSkills.length > 0 && (
                <div>• Skill 镜像：{preflight.autoBridgeSkills.join('、')}</div>
              )}
              {preflight.ruleFilesToAnchor.length > 0 && (
                <div>• 规范锚点：{preflight.ruleFilesToAnchor.join('、')}</div>
              )}
            </div>
          )}

          {directoryConflicts.length > 0 && (
            <div className="v3-switch-preflight-box is-conflict" role="alert">
              <div className="v3-switch-preflight-box-title">
                工作目录写入冲突（继续将中断占用会话，建议分叉到独立 Worktree）：
              </div>
              <ul className="v3-switch-preflight-list">
                {directoryConflicts.map((w, i) => (
                  <li key={`dir-${w.name}-${i}`}>
                    {w.name ? <strong>{w.name}：</strong> : null}
                    {w.message}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {capabilityWarnings.length > 0 && (
            <div className="v3-switch-preflight-box is-warn">
              <div className="v3-switch-preflight-box-title">
                发现 {capabilityWarnings.length} 项无法自动迁移的环境差异：
              </div>
              <ul className="v3-switch-preflight-list">
                {capabilityWarnings.map((w, i) => (
                  <li key={`${w.kind}-${w.name}-${i}`}>{w.message}</li>
                ))}
              </ul>
            </div>
          )}

          {preflight.recommendedAlternatives.some((a) => a.compatible && a.harness !== preflight.targetHarness) && (
            <div className="v3-switch-preflight-alts-section">
              <div className="v3-switch-preflight-alts-label">同宿主机完全兼容的替代引擎：</div>
              <div className="v3-switch-preflight-alts">
                {preflight.recommendedAlternatives
                  .filter((a) => a.compatible && a.harness !== preflight.targetHarness)
                  .slice(0, 3)
                  .map((alt) => (
                    <button
                      key={alt.harness}
                      type="button"
                      className="cc-mini-btn"
                      disabled={effectiveBusy}
                      onClick={() => runGuardedAction('alt', () => onSelectAlternative(alt))}
                    >
                      改选 {HARNESS_DISPLAY_LABELS[alt.harness] ?? alt.harness}
                      {alt.remainingPercent !== null ? ` (剩余 ${alt.remainingPercent}%)` : ''}
                    </button>
                  ))}
              </div>
            </div>
          )}
        </div>

        <div className="v3-switch-preflight-foot">
          <Button type="button" size="sm" variant="ghost" disabled={effectiveBusy} onClick={onClose}>
            取消
          </Button>
          {hasDirectoryConflict && onForkToWorktree && (
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={effectiveBusy}
              loading={pendingAction === 'fork'}
              loadingLabel="分叉处理中…"
              onClick={() => runGuardedAction('fork', onForkToWorktree)}
            >
              分叉到独立 Worktree 继续
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant={hasDirectoryConflict ? 'danger' : 'primary'}
            disabled={effectiveBusy}
            loading={Boolean(busy || pendingAction === 'confirm')}
            loadingLabel="切换处理中…"
            onClick={() => runGuardedAction('confirm', onConfirmProceed)}
          >
            {effectiveActionLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
