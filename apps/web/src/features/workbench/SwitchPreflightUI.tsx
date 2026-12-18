import type { HarnessKind } from '@cc-agent/protocol';
import { AlertCircleIcon, ArrowRightIcon, CheckIcon, CloseIcon } from '../../components/ui/icons';
import type { SwitchPreflightResponse, SwitchRecommendedAlternativeItem } from '../../lib/api';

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
  willResumeNativeThread?: boolean;
  busy?: boolean;
  onResumeNow: () => void;
  onCancel?: () => void;
}

export function StagedSwitchBanner({
  fromHarness,
  targetHarness,
  targetModel,
  bridgeMcpNames,
  bridgeSkillSlugs,
  willResumeNativeThread,
  busy,
  onResumeNow,
  onCancel,
}: StagedSwitchBannerProps) {
  const targetLabel = HARNESS_DISPLAY_LABELS[targetHarness] ?? targetHarness;
  const fromLabel =
    HARNESS_DISPLAY_LABELS[fromHarness as HarnessKind] ?? fromHarness;
  const hasBridges = bridgeMcpNames.length > 0 || bridgeSkillSlugs.length > 0;

  return (
    <div
      className="cc-staged-switch-banner"
      role="status"
      aria-live="polite"
    >
      <div className="cc-staged-switch-meta">
        <span className="cc-staged-switch-title">
          <CheckIcon size={12} />
          已切至 {targetLabel}
          {targetModel ? ` · ${targetModel}` : ''} 待命
        </span>
        <span className="cc-staged-switch-sub">
          （自 {fromLabel} · {willResumeNativeThread ? '将热恢复原生线程 + 离线磁盘对账' : '将携带账本交接'}）
        </span>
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
      </div>

      <div className="cc-staged-switch-actions">
        <span className="cc-staged-switch-hint">输入新指令发送，或</span>
        <button
          type="button"
          className="cc-mini-btn v3-error-primary-btn"
          disabled={busy}
          onClick={onResumeNow}
          style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
        >
          <ArrowRightIcon size={11} />
          <span>立即从断点继续执行</span>
        </button>
        {onCancel && (
          <button
            type="button"
            className="cc-mini-btn"
            disabled={busy}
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
  const hasDirectoryConflict = preflight.warnings.some((w) => w.kind === 'directory_occupied');
  const effectiveActionLabel = hasDirectoryConflict ? '中断占用会话并继续' : actionLabel;

  return (
    <div
      className="cc-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="跨平台切换能力预检"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 80,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'var(--scrim)',
        padding: '16px',
      }}
    >
      <div
        className="cc-modal-card"
        style={{
          width: '100%',
          maxWidth: '500px',
          borderRadius: '14px',
          background: 'var(--surface)',
          border: '1px solid var(--line-strong)',
          boxShadow: 'var(--shadow-floating)',
          padding: '16px 18px',
          color: 'var(--ink)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: '10px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600, fontSize: '14px' }}>
            <AlertCircleIcon size={16} />
            <span>切换至 {targetLabel} 前的环境预检</span>
          </div>
          <button
            type="button"
            className="cc-icon-btn"
            aria-label="关闭"
            title="关闭"
            onClick={onClose}
          >
            <CloseIcon size={15} />
          </button>
        </div>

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
          <div style={{ fontWeight: 600, marginBottom: '6px' }}>发现 {preflight.warnings.length} 项无法自动迁移的环境差异：</div>
          <ul style={{ margin: 0, paddingLeft: '18px', display: 'grid', gap: '4px' }}>
            {preflight.warnings.map((w, i) => (
              <li key={`${w.kind}-${w.name}-${i}`}>{w.message}</li>
            ))}
          </ul>
        </div>

        {preflight.recommendedAlternatives.some((a) => a.compatible && a.harness !== preflight.targetHarness) && (
          <div style={{ marginBottom: '14px', fontSize: '12px' }}>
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
                    {alt.remainingPercent !== null ? ` (${alt.remainingPercent}%)` : ''}
                  </button>
                ))}
            </div>
          </div>
        )}

        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: '8px' }}>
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
            onClick={onConfirmProceed}
          >
            {effectiveActionLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
