import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { hasActiveConfirmArm } from '../../components/ui/ConfirmArm';
import { CheckIcon, CloseIcon, CopyIcon, InfoIcon, RefreshIcon } from '../../components/ui/icons';
import { Badge } from '../../components/ui/primitives';
import {
  acquireModelSheetBodyLock,
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  useBackDismiss,
  useIsMobileTouch,
} from '../../lib/mobileTouch';
import { useCopyFeedback } from '../../lib/shortcuts';
import { formatUiError } from '../../lib/uiError';
import { isTopmostModalContainer } from '../../lib/useModalFocus';
import type { ResolvedQuotaDisplay } from '../../lib/quotaDisplay';

const POPOVER_HIGHER_OVERLAY_SELECTOR =
  '.v3-confirm-modal-backdrop, .v3-takeover-backdrop, .v3-approval-sheet-backdrop, .cc-feedback-backdrop, .cc-feedback-lightbox, .cc-lightbox-backdrop, .v3-jump-backdrop, .v3-shortcuts-backdrop';

const RATE_LIMIT_TYPE_LABELS: Record<string, string> = {
  primary_window: '主窗口配额已耗尽',
  secondary_window: '周配额窗口已耗尽',
  weekly_limit: '已触及周配额上限',
  five_hour_limit: '已触及 5 小时窗口上限',
  spend_limit: '已触及消费控制上限',
  workspace_limit: '已触及工作区配额上限',
  credits_exhausted: '额外积分已耗尽',
  plan_limit: '已触及当前订阅方案上限',
};

function getExpiryUrgency(iso?: string | null): 'expired' | 'soon' | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  const diff = ts - Date.now();
  if (diff <= 0) return 'expired';
  if (diff <= 3 * 24 * 3600 * 1000) return 'soon';
  return null;
}

function formatShortDate(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString();
}

function formatDateTime(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

function formatSampledTime(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}`;
}

export interface CodexQuotaInfoButtonProps {
  disp: ResolvedQuotaDisplay;
  hostName?: string;
  hostVersion?: string;
  hostCapabilities?: string[];
  onRefresh?: () => Promise<void | { ok: boolean; polledHosts?: number; message?: string }>;
  refreshing?: boolean;
}

export function CodexQuotaInfoButton({
  disp,
  hostName,
  hostVersion,
  hostCapabilities,
  onRefresh,
  refreshing = false,
}: CodexQuotaInfoButtonProps) {
  const meta = disp.codexMeta;
  const [open, setOpen] = useState(false);
  const emailCopy = useCopyFeedback(1800);
  const [localRefreshing, setLocalRefreshing] = useState(false);
  const [refreshStatus, setRefreshStatus] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [posStyle, setPosStyle] = useState<CSSProperties | null>(null);
  const isMobile = useIsMobileTouch();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const prevUpdatedAtRef = useRef(disp.quota.updatedAt);

  const closePopover = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      window.requestAnimationFrame(() => triggerRef.current?.focus());
    }
  };

  useBackDismiss(open, () => closePopover(false), `codex-quota-info-${disp.quota.id}`);

  useEffect(() => {
    if (prevUpdatedAtRef.current !== disp.quota.updatedAt) {
      prevUpdatedAtRef.current = disp.quota.updatedAt;
      if (open && refreshStatus) {
        setRefreshStatus('账户与额度数据已更新');
      }
    }
  }, [disp.quota.updatedAt, open, refreshStatus]);

  // Compute smart viewport-safe position on desktop, honoring scrolling ancestor clipping rect
  useLayoutEffect(() => {
    if (!open || isMobile || !triggerRef.current) {
      setPosStyle(null);
      return;
    }
    const updatePosition = (e?: Event) => {
      // Ignore inner scroll inside the popover body itself
      if (e?.type === 'scroll' && popoverRef.current && e.target instanceof Node && popoverRef.current.contains(e.target)) {
        return;
      }
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      // Auto-close if trigger scrolled out of viewport or out of its scrolling ancestor (e.g. .v3-settings-content)
      if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) {
        const hadFocus = Boolean(popoverRef.current?.contains(document.activeElement));
        closePopover(hadFocus);
        return;
      }
      if (e?.type === 'scroll' && e.target instanceof HTMLElement && e.target.contains(trigger)) {
        const sr = e.target.getBoundingClientRect();
        if (rect.bottom < sr.top + 4 || rect.top > sr.bottom - 4) {
          const hadFocus = Boolean(popoverRef.current?.contains(document.activeElement));
          closePopover(hadFocus);
          return;
        }
      }
      const popWidth = Math.min(368, window.innerWidth - 24);
      const measuredHeight = popoverRef.current?.getBoundingClientRect().height ?? 0;
      const estHeight = measuredHeight > 40 ? measuredHeight : 360;

      let left = rect.left;
      if (left + popWidth > window.innerWidth - 12) {
        left = Math.max(12, window.innerWidth - popWidth - 12);
      }
      if (left < 12) left = 12;

      const spaceBelow = window.innerHeight - rect.bottom - 12;
      const spaceAbove = rect.top - 12;
      let top = rect.bottom + 8;
      if (spaceBelow < estHeight && spaceAbove > spaceBelow) {
        top = Math.max(12, rect.top - estHeight - 8);
      } else if (top + estHeight > window.innerHeight - 12) {
        top = Math.max(12, window.innerHeight - estHeight - 12);
      }

      setPosStyle((prev) => {
        if (
          prev &&
          prev.top === top &&
          prev.left === left &&
          prev.width === popWidth
        ) {
          return prev;
        }
        return {
          position: 'fixed',
          top,
          left,
          width: popWidth,
        };
      });
    };

    updatePosition();
    const rafId = window.requestAnimationFrame(() => updatePosition());
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && popoverRef.current) {
      ro = new ResizeObserver(() => updatePosition());
      ro.observe(popoverRef.current);
    }
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.cancelAnimationFrame(rafId);
      ro?.disconnect();
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, isMobile, disp.quota.updatedAt]);

  // Initial focus into dialog, Tab focus trap (mobile modal), capture Escape & desktop outside click
  useEffect(() => {
    if (!open) return;
    setRefreshStatus(null);
    setRefreshError(null);
    const focusRaf = window.requestAnimationFrame(() => {
      popoverRef.current?.focus();
    });
    const isPopoverTopmost = (): boolean => {
      const el = popoverRef.current;
      if (!el || typeof document === 'undefined') return false;
      const isVisible = (node: HTMLElement) => {
        const st = window.getComputedStyle(node);
        return st.display !== 'none' && st.visibility !== 'hidden';
      };
      const higherOverlays = Array.from(
        document.querySelectorAll<HTMLElement>(POPOVER_HIGHER_OVERLAY_SELECTOR),
      ).filter((node) => !node.contains(el) && !el.contains(node) && isVisible(node));
      if (higherOverlays.length > 0) return false;
      if (isMobile) {
        return isTopmostModalContainer(el);
      }
      const trigger = triggerRef.current;
      const triggerLayer = trigger?.closest<HTMLElement>(
        '.v3-settings-backdrop, .v3-modal-backdrop, [aria-modal="true"]',
      );
      if (trigger && triggerLayer) {
        if (!isTopmostModalContainer(trigger)) return false;
        const foreignModals = Array.from(
          document.querySelectorAll<HTMLElement>('[aria-modal="true"]'),
        ).filter(
          (node) =>
            node !== triggerLayer &&
            node !== el &&
            !triggerLayer.contains(node) &&
            !node.contains(triggerLayer) &&
            !el.contains(node) &&
            isVisible(node),
        );
        if (foreignModals.length > 0) {
          const ownZ = Number.parseInt(window.getComputedStyle(triggerLayer).zIndex, 10) || 0;
          const hasHigher = foreignModals.some((m) => {
            const z = Number.parseInt(window.getComputedStyle(m).zIndex, 10) || 0;
            if (z > ownZ) return true;
            if (z === ownZ) {
              return Boolean(
                triggerLayer.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING,
              );
            }
            return false;
          });
          if (hasHigher) return false;
        }
        return true;
      }
      const anyModals = Array.from(
        document.querySelectorAll<HTMLElement>('[aria-modal="true"], .v3-modal-backdrop'),
      ).filter((node) => node !== el && !el.contains(node) && !node.contains(el) && isVisible(node));
      return anyModals.length === 0;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (e.defaultPrevented || hasActiveConfirmArm() || !isPopoverTopmost()) return;
        e.preventDefault();
        e.stopPropagation();
        closePopover(true);
        return;
      }
      if (e.key === 'Tab' && popoverRef.current) {
        if (!isPopoverTopmost()) return;
        const focusables = Array.from(
          popoverRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => {
          if (el.getAttribute('aria-hidden') === 'true') return false;
          if (el.closest('[aria-hidden="true"], [inert]')) return false;
          const st = window.getComputedStyle(el);
          return st.display !== 'none' && st.visibility !== 'hidden';
        });
        if (focusables.length === 0) {
          e.preventDefault();
          popoverRef.current.focus();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (!active || !popoverRef.current.contains(active) || active === popoverRef.current) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      // On mobile, backdrop onClick handles dismissal without causing click-through onto SettingsModal
      if (isMobile) return;
      const t = e.target as Element | null;
      if (!t) return;
      if (popoverRef.current?.contains(t) || triggerRef.current?.contains(t)) return;
      setOpen(false);
      // If user clicked directly on parent modal backdrop scrim, swallow the trailing click so SettingsModal stays open
      if (t.classList?.contains('v3-modal-backdrop')) {
        const swallowOnce = (ev: MouseEvent) => {
          ev.preventDefault();
          ev.stopPropagation();
        };
        document.addEventListener('click', swallowOnce, { capture: true, once: true });
        window.setTimeout(() => document.removeEventListener('click', swallowOnce, true), 400);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.cancelAnimationFrame(focusRaf);
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [open, isMobile]);

  // Mobile sheet body scroll lock, backdrop touch lock & scroll guard
  useEffect(() => {
    if (!open || !isMobile) return;
    const cleanups: Array<() => void> = [acquireModelSheetBodyLock()];
    if (backdropRef.current) {
      cleanups.push(attachBackdropTouchLock(backdropRef.current));
    }
    if (popoverRef.current) {
      cleanups.push(
        attachTouchScrollGuard(popoverRef.current, {
          verticalScrollSelectors: ['.v4-quota-info-body'],
          allowSelfVerticalScroll: true,
        }),
      );
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [open, isMobile]);

  if (!meta) return null;

  const availResetCards = meta.resetCredits?.availableCount ?? 0;
  const isCustomProvider = Boolean(meta.customProvider || meta.providerMode === 'custom');
  const hostSupportsCodexMeta =
    Boolean(hostCapabilities?.includes('quota.codex_meta')) || Boolean(meta.accountMetaSampledAt);
  const isLegacyHost = !hostSupportsCodexMeta && Boolean(hostVersion);

  const unmeasuredDesktopStyle: CSSProperties = {
    position: 'fixed',
    width: typeof window !== 'undefined' ? Math.min(368, window.innerWidth - 24) : 368,
    top: -9999,
    left: -9999,
    visibility: 'hidden',
  };

  const isBusy = refreshing || localRefreshing;

  const content = (
    <div
      ref={popoverRef}
      tabIndex={-1}
      role="dialog"
      aria-modal={isMobile ? 'true' : undefined}
      aria-label="Codex 订阅与额度详情"
      className={`v4-quota-info-popover ${isMobile ? 'is-mobile-sheet' : ''}`}
      style={isMobile ? undefined : (posStyle ?? unmeasuredDesktopStyle)}
    >
      <div className="v4-quota-info-head">
        <div className="v4-quota-info-title-group">
          <InfoIcon size={14} />
          <strong>Codex 订阅与额度详情</strong>
          {hostName && <span className="v4-quota-info-host mono">{hostName}</span>}
        </div>
        <button
          type="button"
          className="v4-quota-info-close"
          aria-label="关闭详情"
          title="关闭 (Esc)"
          onClick={() => closePopover(true)}
        >
          <CloseIcon size={13} />
        </button>
      </div>

      <div className="v4-quota-info-body">
        {meta.rpcMismatch && (
          <div className="v4-quota-info-warn-box" role="status">
            <strong>已拦截不一致的 Free 账户上报</strong>
            <span>
              宿主机官方接口返回了 {meta.rpcMismatch.ignoredPlanLabel}
              {meta.rpcMismatch.ignoredAccountEmail ? ` (${meta.rpcMismatch.ignoredAccountEmail})` : ''}
              ，与当前活跃的 {meta.planLabel} 会话冲突（通常因为 Codex 配置了自定义网关/中转通道，而本机
              auth.json 登录的是另一个 Free 账号）；系统已自动保留真实付费配额。
            </span>
          </div>
        )}

        {meta.customProvider && (
          <section className="v4-quota-info-section">
            <div className="v4-quota-info-sec-head">
              <span className="v4-quota-info-sec-title">自定义通道（Custom Provider）</span>
              <Badge tone="default">{meta.customProvider.id}</Badge>
            </div>
            <div className="v4-quota-info-kv-list">
              {meta.customProvider.baseUrlHost && (
                <div className="v4-quota-info-kv">
                  <span className="v4-quota-info-k">网关域名</span>
                  <span className="v4-quota-info-v mono">{meta.customProvider.baseUrlHost}</span>
                </div>
              )}
              {meta.customProvider.wireApi && (
                <div className="v4-quota-info-kv">
                  <span className="v4-quota-info-k">接口协议</span>
                  <span className="v4-quota-info-v mono">{meta.customProvider.wireApi}</span>
                </div>
              )}
            </div>
            <div className="v4-quota-info-muted" style={{ fontSize: 11.5, lineHeight: 1.5 }}>
              当前 Codex 对话与配额由自定义网关实时响应头透传，OpenAI 官方 /wham/usage 无法查询该通道的订阅邮箱与重置卡。
            </div>
          </section>
        )}

        {/* Section 1: Subscription & Account */}
        <section className="v4-quota-info-section">
          <div className="v4-quota-info-sec-title">订阅账户</div>
          <div className="v4-quota-info-kv-list">
            {!isCustomProvider && (
              <div className="v4-quota-info-kv">
                <span className="v4-quota-info-k">账户邮箱</span>
                <span className="v4-quota-info-v">
                  {meta.accountEmail ? (
                    <span className="v4-quota-info-email-row">
                      <span className="mono">{meta.accountEmail}</span>
                      <button
                        type="button"
                        className="v4-quota-info-copy-btn"
                        title={
                          emailCopy.state === 'ok'
                            ? '已复制'
                            : emailCopy.state === 'fail'
                              ? '复制失败，请手动选中'
                              : '复制邮箱'
                        }
                        aria-label="复制订阅账户邮箱"
                        onClick={() => void emailCopy.copy(meta.accountEmail!)}
                      >
                        {emailCopy.state === 'ok' ? (
                          <CheckIcon size={11} />
                        ) : emailCopy.state === 'fail' ? (
                          <span style={{ fontSize: 10, color: 'var(--red)' }}>!</span>
                        ) : (
                          <CopyIcon size={11} />
                        )}
                      </button>
                      <span
                        className="v4-quota-info-copy-status"
                        aria-live="polite"
                        style={{
                          color: emailCopy.state === 'fail' ? 'var(--red)' : 'var(--green)',
                        }}
                      >
                        {emailCopy.state === 'ok'
                          ? '已复制'
                          : emailCopy.state === 'fail'
                            ? '复制失败，请长按手动复制'
                            : ''}
                      </span>
                    </span>
                  ) : (
                    <span className="v4-quota-info-muted">
                      {isLegacyHost ? `需升级 cc-host (当前 v${hostVersion})` : '暂未采集'}
                    </span>
                  )}
                </span>
              </div>
            )}

            <div className="v4-quota-info-kv">
              <span className="v4-quota-info-k">订阅方案</span>
              <span className="v4-quota-info-v">
                {meta.planLabel}
                {meta.planType ? <span className="v4-quota-info-code mono"> ({meta.planType})</span> : null}
              </span>
            </div>

            {meta.workspaceName && (
              <div className="v4-quota-info-kv">
                <span className="v4-quota-info-k">工作区</span>
                <span className="v4-quota-info-v">{meta.workspaceName}</span>
              </div>
            )}

            {meta.accountTypeLabel && (
              <div className="v4-quota-info-kv">
                <span className="v4-quota-info-k">登录方式</span>
                <span className="v4-quota-info-v">{meta.accountTypeLabel}</span>
              </div>
            )}

            {(meta.subscriptionActiveStart || meta.subscriptionActiveUntil) && (() => {
              const subUrgency = getExpiryUrgency(meta.subscriptionActiveUntil);
              return (
                <div className="v4-quota-info-kv">
                  <span className="v4-quota-info-k">订阅有效期</span>
                  <span
                    className="v4-quota-info-v mono"
                    style={
                      subUrgency === 'expired'
                        ? { color: 'var(--red)' }
                        : subUrgency === 'soon'
                          ? { color: 'var(--amber)' }
                          : undefined
                    }
                  >
                    {meta.subscriptionActiveStart ? `${formatShortDate(meta.subscriptionActiveStart)} – ` : '至 '}
                    {meta.subscriptionActiveUntil ? formatShortDate(meta.subscriptionActiveUntil) : '—'}
                    {meta.subscriptionCountdownText
                      ? meta.subscriptionCountdownText === '已到期'
                        ? '（已到期）'
                        : `（余 ${meta.subscriptionCountdownText}）`
                      : ''}
                  </span>
                </div>
              );
            })()}

            {isCustomProvider && meta.localChatgptAuth && (
              <div className="v4-quota-info-kv">
                <span className="v4-quota-info-k">本机 ChatGPT 登录</span>
                <span className="v4-quota-info-v v4-quota-info-muted">
                  {meta.localChatgptAuth.email ? <span className="mono">{meta.localChatgptAuth.email}</span> : null}
                  {meta.localChatgptAuth.planLabel
                    ? `${meta.localChatgptAuth.email ? ' · ' : ''}${meta.localChatgptAuth.planLabel}`
                    : ''}
                  （未用于当前通道）
                </span>
              </div>
            )}
          </div>
        </section>

        {/* Section 2: Rate-Limit Reset Cards */}
        <section className="v4-quota-info-section">
          <div className="v4-quota-info-sec-head">
            <span className="v4-quota-info-sec-title">重置卡（Reset Credits）</span>
            {isCustomProvider ? (
              <Badge tone="default">自定义通道不适用</Badge>
            ) : meta.resetCredits !== null ? (
              <Badge tone={meta.resetCredits.availableCount > 0 ? 'green' : 'default'}>
                可用 {meta.resetCredits.availableCount} 张
              </Badge>
            ) : (
              <Badge tone="default">未采集</Badge>
            )}
          </div>

          {isCustomProvider ? (
            <div className="v4-quota-info-muted" style={{ fontSize: 12 }}>
              仅原生 ChatGPT 订阅直连支持查询重置卡；当前主机使用自定义网关通道，已跳过官方账号覆盖。
            </div>
          ) : meta.resetCredits === null ? (
            <div className="v4-quota-info-empty-hint">
              <span>
                {isLegacyHost
                  ? `当前主机${hostName ? ` ${hostName}` : ''} 运行旧版 cc-host (v${hostVersion})，不支持采集订阅邮箱、重置卡及自定义通道识别；升级至 v0.3.9+ 后自动生效。`
                  : '尚未通过宿主机 Codex RPC 采集重置卡与邮箱；点击底部「刷新」即可重新采集最新账户状态。'}
              </span>
            </div>
          ) : meta.resetCredits.credits.length > 0 ? (
            <div className="v4-quota-reset-cards">
              {meta.resetCredits.credits.map((card) => (
                <div key={card.id} className="v4-quota-reset-card-item">
                  <div className="v4-quota-reset-card-top">
                    <strong>{card.title}</strong>
                    <Badge
                      tone={
                        card.status === 'available'
                          ? 'green'
                          : card.status === 'redeeming'
                            ? 'amber'
                            : 'default'
                      }
                    >
                      {card.statusLabel}
                    </Badge>
                  </div>
                  {card.description && (
                    <div className="v4-quota-reset-card-desc">{card.description}</div>
                  )}
                  {(card.grantedAt || card.expiresAt) && (() => {
                    const cardUrgency = getExpiryUrgency(card.expiresAt);
                    return (
                      <div
                        className="v4-quota-reset-card-dates mono"
                        style={
                          cardUrgency === 'expired'
                            ? { color: 'var(--red)' }
                            : cardUrgency === 'soon'
                              ? { color: 'var(--amber)' }
                              : undefined
                        }
                      >
                        {[
                          card.grantedAt ? `发放：${formatShortDate(card.grantedAt)}` : '',
                          card.expiresAt
                            ? `过期：${formatDateTime(card.expiresAt)}${cardUrgency === 'expired' ? '（已过期）' : cardUrgency === 'soon' ? '（即将过期）' : ''}`
                            : '长期有效',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </div>
                    );
                  })()}
                </div>
              ))}
            </div>
          ) : (
            <div className="v4-quota-info-muted" style={{ fontSize: 12 }}>
              {meta.resetCredits.availableCount > 0
                ? `当前可用 ${meta.resetCredits.availableCount} 张重置卡（暂无明细条目）。`
                : '当前账户暂无可用重置卡。'}
            </div>
          )}
        </section>

        {/* Section 3: Extra Credits, Spend Controls & Multi-Bucket Limits */}
        {(meta.credits ||
          meta.individualLimit ||
          meta.ordinaryUsageAllowed !== null ||
          meta.spendControlReached !== null ||
          meta.rateLimitReachedType ||
          meta.extraBuckets.length > 0) && (
          <section className="v4-quota-info-section">
            <div className="v4-quota-info-sec-title">积分与限额明细</div>
            <div className="v4-quota-info-kv-list">
              {meta.credits && (
                <div className="v4-quota-info-kv">
                  <span className="v4-quota-info-k">额外积分</span>
                  <span className="v4-quota-info-v mono">
                    {meta.credits.unlimited
                      ? '无限制'
                      : meta.credits.hasCredits
                        ? meta.credits.balance
                          ? `余额 ${meta.credits.balance}`
                          : '已开通'
                        : meta.credits.balance && meta.credits.balance !== '0'
                          ? `余额 ${meta.credits.balance}`
                          : '未开通'}
                  </span>
                </div>
              )}

              {meta.individualLimit && (
                <div className="v4-quota-info-kv">
                  <span className="v4-quota-info-k">个人消费限额</span>
                  <span className="v4-quota-info-v mono">
                    已用 {meta.individualLimit.used || '—'} / {meta.individualLimit.limit || '—'}
                    （余 {meta.individualLimit.remainingPercent}%）
                  </span>
                </div>
              )}

              {meta.ordinaryUsageAllowed !== null && (
                <div className="v4-quota-info-kv">
                  <span className="v4-quota-info-k">常规包含额度</span>
                  <span className="v4-quota-info-v">
                    {meta.ordinaryUsageAllowed ? '正常可用' : '当前已受限'}
                  </span>
                </div>
              )}

              {meta.spendControlReached === true && (
                <div className="v4-quota-info-kv">
                  <span className="v4-quota-info-k">消费上限</span>
                  <span className="v4-quota-info-v" style={{ color: 'var(--red)' }}>
                    已触及消费控制上限
                  </span>
                </div>
              )}

              {meta.rateLimitReachedType && (
                <div className="v4-quota-info-kv">
                  <span className="v4-quota-info-k">限流原因</span>
                  <span className="v4-quota-info-v">
                    {RATE_LIMIT_TYPE_LABELS[meta.rateLimitReachedType] ?? meta.rateLimitReachedType}
                  </span>
                </div>
              )}

              {meta.extraBuckets.map((bucket) => (
                <div key={bucket.limitId} className="v4-quota-info-kv">
                  <span className="v4-quota-info-k">{bucket.label}</span>
                  <span className="v4-quota-info-v mono">
                    {bucket.primaryWindowLabel} 余 {bucket.primaryRemainingPct ?? '—'}%
                    {bucket.primaryResetText ? ` · ${bucket.primaryResetText}` : ''}
                    {bucket.secondaryRemainingPct !== null
                      ? ` / 周余 ${bucket.secondaryRemainingPct}%`
                      : ''}
                  </span>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>

      {(refreshError || refreshStatus) && (
        <div
          className="v4-quota-info-inline-status"
          role={refreshError ? 'alert' : 'status'}
          style={{
            padding: '6px 12px',
            fontSize: 11.5,
            color: refreshError ? 'var(--red)' : 'var(--dim)',
            borderTop: '1px solid var(--hair)',
            background: refreshError ? 'var(--redwash)' : 'var(--well)',
          }}
        >
          {refreshError || refreshStatus}
        </div>
      )}

      <div className="v4-quota-info-foot">
        <span className="mono">
          {meta.accountMetaSampledAt
            ? `账户同步于 ${formatSampledTime(meta.accountMetaSampledAt)}`
            : `额度来源：${disp.sourceLabel}`}
        </span>
        {onRefresh && (
          <button
            type="button"
            className="cc-mini-btn"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
            disabled={isBusy}
            onClick={async () => {
              setLocalRefreshing(true);
              setRefreshError(null);
              setRefreshStatus('正在发起采集，等待宿主机上报…');
              try {
                const outcome = await onRefresh();
                if (outcome && (!outcome.ok || outcome.polledHosts === 0)) {
                  setRefreshStatus(null);
                  setRefreshError(outcome.message || '当前没有在线宿主机，无法采集实时额度');
                } else {
                  setRefreshStatus('已发起采集，数据将在数秒内自动更新');
                }
              } catch (err) {
                setRefreshStatus(null);
                setRefreshError(formatUiError(err, '发起额度采集失败'));
              } finally {
                setLocalRefreshing(false);
              }
            }}
          >
            <RefreshIcon size={11} className={isBusy ? 'v3-spin-icon' : ''} />
            <span>{isBusy ? '采集中…' : meta.resetCredits === null && !isCustomProvider ? '立即采集' : '刷新'}</span>
          </button>
        )}
      </div>
    </div>
  );

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`v4-quota-info-btn ${open ? 'active' : ''} ${availResetCards > 0 ? 'has-reset-cards' : ''}`}
        aria-label="查看 Codex 订阅账户与重置卡详情"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={
          meta.customProvider
            ? `自定义通道：${meta.customProvider.baseUrlHost || meta.customProvider.id}（点击查看详情）`
            : meta.accountEmail
              ? `订阅账户：${meta.accountEmail}${meta.resetCredits ? ` · 重置卡 ${meta.resetCredits.availableCount} 张` : ''}（点击查看详情）`
              : '查看 Codex 订阅账户邮箱、重置卡与额外积分详情'
        }
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
      >
        <InfoIcon size={13.5} />
        {availResetCards > 0 ? (
          <span className="v4-quota-info-card-badge mono">重置卡 ×{availResetCards}</span>
        ) : meta.customProvider ? (
          <span className="v4-quota-info-provider-badge">自定义通道</span>
        ) : null}
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          isMobile ? (
            <div
              ref={backdropRef}
              className="v4-quota-info-sheet-backdrop"
              onClick={(e) => {
                if (e.target === e.currentTarget) closePopover(true);
              }}
            >
              {content}
            </div>
          ) : (
            content
          ),
          document.body,
        )}
    </>
  );
}
