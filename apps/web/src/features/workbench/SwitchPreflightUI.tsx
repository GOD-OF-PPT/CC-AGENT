import { useEffect, useRef, useState } from 'react';
import type { HarnessKind } from '@cc-agent/protocol';
import { AlertCircleIcon, ArrowRightIcon, CheckIcon, CloseIcon } from '../../components/ui/icons';
import type { SwitchPreflightResponse, SwitchRecommendedAlternativeItem } from '../../lib/api';
import { attachBackdropTouchLock, attachTouchScrollGuard, useBackDismiss } from '../../lib/mobileTouch';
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

  useEffect(() => {
    if (!resumeError) setDismissedError(null);
  }, [resumeError]);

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
        <div role="status" aria-live="polite" style={{ display: 'contents' }}>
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
          <div
            className="cc-staged-switch-error"
            role="alert"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              marginTop: '4px',
              padding: '4px 8px',
              borderRadius: '8px',
              fontSize: '12px',
              color: 'var(--red)',
              background: 'var(--redwash)',
              border: '1px solid color-mix(in srgb, var(--red) 32%, transparent)',
            }}
          >
            <AlertCircleIcon size={12} />
            <span>切换启动失败：{resumeError}</span>
            <button
              type="button"
              className="cc-mini-btn"
              aria-label="忽略此错误提示"
              style={{ padding: '0 4px', minHeight: 20, marginLeft: 2 }}
              onClick={() => setDismissedError(resumeError)}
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
          type="button"
          className="cc-mini-btn"
          disabled={isActionDisabled}
          aria-busy={resuming ? true : undefined}
          onClick={onResumeNow}
          style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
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
          className="cc-mini-btn"
          disabled={Boolean(busy)}
          onClick={onOpenSwitcher}
          style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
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
  onConfirmProceed: () => void;
  onForkToWorktree?: () => void;
  onSelectAlternative: (alt: SwitchRecommendedAlternativeItem) => void;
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
  const targetLabel = HARNESS_DISPLAY_LABELS[preflight.targetHarness] ?? preflight.targetHarness;
  const directoryConflicts = preflight.warnings.filter((w) => w.kind === 'directory_occupied');
  const capabilityWarnings = preflight.warnings.filter((w) => w.kind !== 'directory_occupied');
  const hasDirectoryConflict = directoryConflicts.length > 0;
  const effectiveActionLabel = hasDirectoryConflict ? '中断占用会话并继续' : actionLabel;
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

  useBackDismiss(true, () => {
    if (!busy) onClose();
  }, 'switch-preflight-modal');

  useModalFocus({
    open: true,
    containerRef: cardRef,
    canClose: !busy,
    onClose,
  });

  useEffect(() => {
    const d1 = backdropRef.current ? attachBackdropTouchLock(backdropRef.current) : undefined;
    const d2 = cardRef.current
      ? attachTouchScrollGuard(cardRef.current, { verticalScrollSelectors: ['.v3-switch-preflight-body'] })
      : undefined;
    return () => {
      d1?.();
      d2?.();
    };
  }, []);

  return (
    <div
      ref={backdropRef}
      className="v3-modal-backdrop v3-switch-preflight-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="跨平台切换能力预检"
      style={{ zIndex: 136 }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        ref={cardRef}
        tabIndex={-1}
        className="v3-modal-card v3-switch-preflight-card"
        style={{
          width: '100%',
          maxWidth: '500px',
          maxHeight: 'calc(var(--vvh, 100dvh) - 32px)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <div className="v3-modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600, fontSize: '14px', minWidth: 0 }}>
            <AlertCircleIcon size={16} />
            <span>切换至 {targetLabel} 前的环境预检</span>
          </div>
          <button
            type="button"
            className="v3-modal-close-btn"
            aria-label="关闭"
            title="关闭"
            disabled={busy}
            onClick={onClose}
          >
            <CloseIcon size={15} />
          </button>
        </div>

        <div className="v3-switch-preflight-body" style={{ padding: '14px 16px', overflowY: 'auto', flex: '1 1 auto', minHeight: 0 }}>
          {(preflight.autoBridgeMcps.length > 0 ||
            preflight.autoBridgeSkills.length > 0 ||
            preflight.ruleFilesToAnchor.length > 0) && (
            <div
              style={{
                padding: '8px 10px',
                borderRadius: '8px',
                background: 'var(--greenwash)',
                border: '1px solid color-mix(in srgb, var(--green) 26%, transparent)',
                marginBottom: '10px',
                fontSize: '12px',
              }}
            >
              <div style={{ fontWeight: 600, marginBottom: '4px' }}>以下能力已自动准备随会话零污染桥接：</div>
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
            <div
              role="alert"
              style={{
                padding: '10px',
                borderRadius: '8px',
                background: 'var(--redwash)',
                border: '1px solid var(--redline)',
                color: 'var(--red)',
                marginBottom: '12px',
                fontSize: '12px',
              }}
            >
              <div style={{ fontWeight: 600, marginBottom: '6px' }}>
                工作目录写入冲突（继续将中断占用会话，建议分叉到独立 Worktree）：
              </div>
              <ul style={{ margin: 0, paddingLeft: '18px', display: 'grid', gap: '4px' }}>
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
            <div
              style={{
                padding: '10px',
                borderRadius: '8px',
                background: 'var(--amberwash)',
                border: '1px solid var(--amberline)',
                marginBottom: '12px',
                fontSize: '12px',
              }}
            >
              <div style={{ fontWeight: 600, marginBottom: '6px' }}>
                发现 {capabilityWarnings.length} 项无法自动迁移的环境差异：
              </div>
              <ul style={{ margin: 0, paddingLeft: '18px', display: 'grid', gap: '4px' }}>
                {capabilityWarnings.map((w, i) => (
                  <li key={`${w.kind}-${w.name}-${i}`}>{w.message}</li>
                ))}
              </ul>
            </div>
          )}

          {preflight.recommendedAlternatives.some((a) => a.compatible && a.harness !== preflight.targetHarness) && (
            <div style={{ marginBottom: '4px', fontSize: '12px' }}>
              <div style={{ opacity: 0.78, marginBottom: '6px' }}>同宿主机完全兼容的替代引擎：</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                {preflight.recommendedAlternatives
                  .filter((a) => a.compatible && a.harness !== preflight.targetHarness)
                  .slice(0, 3)
                  .map((alt) => (
                    <button
                      key={alt.harness}
                      type="button"
                      className="cc-mini-btn"
                      disabled={busy}
                      onClick={() => onSelectAlternative(alt)}
                    >
                      改选 {HARNESS_DISPLAY_LABELS[alt.harness] ?? alt.harness}
                      {alt.remainingPercent !== null ? ` (剩余 ${alt.remainingPercent}%)` : ''}
                    </button>
                  ))}
              </div>
            </div>
          )}
        </div>

        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            justifyContent: 'flex-end',
            gap: '8px',
            padding: '12px 16px max(12px, env(safe-area-inset-bottom, 12px))',
            borderTop: '1px solid var(--hair)',
            flexShrink: 0,
            background: 'var(--surface)',
          }}
        >
          <button type="button" className="cc-mini-btn" disabled={busy} onClick={onClose}>
            取消
          </button>
          {hasDirectoryConflict && onForkToWorktree && (
            <button
              type="button"
              className="cc-mini-btn"
              disabled={busy}
              onClick={onForkToWorktree}
            >
              分叉到独立 Worktree 继续
            </button>
          )}
          <button
            type="button"
            className="cc-mini-btn v3-error-primary-btn"
            disabled={busy}
            aria-busy={busy ? true : undefined}
            onClick={onConfirmProceed}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
          >
            {busy && <span className="v3-spinner" aria-hidden="true" />}
            <span>{busy ? '切换处理中…' : effectiveActionLabel}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
