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
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '8px',
        padding: '8px 12px',
        marginBottom: '6px',
        borderRadius: '10px',
        border: '1px solid var(--border-subtle, rgba(120,113,108,0.22))',
        background: 'var(--bg-elevated, rgba(250,247,240,0.92))',
        fontSize: '12px',
        lineHeight: 1.4,
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', minWidth: 0 }}>
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '4px',
            fontWeight: 600,
            color: 'var(--text-primary, inherit)',
          }}
        >
          <CheckIcon size={12} />
          已切至 {targetLabel}
          {targetModel ? ` · ${targetModel}` : ''} 待命
        </span>
        <span style={{ opacity: 0.72 }}>
          （自 {fromLabel} · {willResumeNativeThread ? '将热恢复原生线程 + 离线磁盘对账' : '将携带账本交接'}）
        </span>
        {hasBridges && (
          <span
            style={{
              display: 'inline-flex',
              flexWrap: 'wrap',
              gap: '4px',
            }}
          >
            {bridgeMcpNames.map((m) => (
              <span
                key={`mcp-${m}`}
                style={{
                  padding: '1px 6px',
                  borderRadius: '999px',
                  fontSize: '11px',
                  background: 'rgba(16,185,129,0.12)',
                  color: 'var(--accent-ok, #047857)',
                }}
              >
                桥接 MCP: {m}
              </span>
            ))}
            {bridgeSkillSlugs.map((s) => (
              <span
                key={`skill-${s}`}
                style={{
                  padding: '1px 6px',
                  borderRadius: '999px',
                  fontSize: '11px',
                  background: 'rgba(59,130,246,0.12)',
                  color: 'var(--accent-info, #1d4ed8)',
                }}
              >
                镜像 Skill: {s}
              </span>
            ))}
          </span>
        )}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
        <span style={{ opacity: 0.65, fontSize: '11px' }}>输入新指令发送，或</span>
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
            className="cc-icon-btn"
            disabled={busy}
            title="取消待命切换"
            aria-label="取消待命切换"
            onClick={onCancel}
            style={{ padding: '4px' }}
          >
            <CloseIcon size={13} />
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
        background: 'rgba(15, 23, 42, 0.42)',
        padding: '16px',
      }}
    >
      <div
        className="cc-modal-card"
        style={{
          width: '100%',
          maxWidth: '500px',
          borderRadius: '14px',
          background: 'var(--bg-surface, #fffdf9)',
          border: '1px solid var(--border-subtle, rgba(120,113,108,0.22))',
          boxShadow: '0 20px 50px rgba(0,0,0,0.18)',
          padding: '16px 18px',
          color: 'var(--text-primary, #1c1917)',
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
              background: 'rgba(16,185,129,0.08)',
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
            background: 'rgba(245,158,11,0.10)',
            border: '1px solid rgba(245,158,11,0.28)',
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
