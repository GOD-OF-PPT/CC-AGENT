import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { CheckIcon, CloseIcon, CopyIcon, InfoIcon, RefreshIcon } from '../../components/ui/icons';
import { Badge } from '../../components/ui/primitives';
import {
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  copyTextToClipboard,
  useBackDismiss,
  useIsMobileTouch,
} from '../../lib/mobileTouch';
import type { ResolvedQuotaDisplay } from '../../lib/quotaDisplay';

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

export interface CodexQuotaInfoButtonProps {
  disp: ResolvedQuotaDisplay;
  hostName?: string;
  hostVersion?: string;
  hostCapabilities?: string[];
  onRefresh?: () => Promise<void>;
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
  const [copiedEmail, setCopiedEmail] = useState(false);
  const [posStyle, setPosStyle] = useState<CSSProperties | null>(null);
  const isMobile = useIsMobileTouch();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);

  useBackDismiss(open, () => setOpen(false), `codex-quota-info-${disp.quota.id}`);

  // Compute smart viewport-safe position on desktop
  useLayoutEffect(() => {
    if (!open || isMobile || !triggerRef.current) {
      setPosStyle(null);
      return;
    }
    const updatePosition = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const popWidth = Math.min(368, window.innerWidth - 24);
      const estHeight = popoverRef.current?.getBoundingClientRect().height || 360;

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

      setPosStyle({
        position: 'fixed',
        top,
        left,
        width: popWidth,
      });
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, isMobile]);

  // Capture-phase Escape + outside pointer click dismissal
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (popoverRef.current?.contains(t) || triggerRef.current?.contains(t)) return;
      setOpen(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [open]);

  // Mobile sheet touch lock & scroll guard
  useEffect(() => {
    if (!open || !isMobile) return;
    const cleanups: Array<() => void> = [];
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

  const content = (
    <div
      ref={popoverRef}
      role="dialog"
      aria-modal={isMobile ? 'true' : undefined}
      aria-label="Codex 订阅与重置卡详情"
      className={`v4-quota-info-popover ${isMobile ? 'is-mobile-sheet' : ''}`}
      style={isMobile ? undefined : (posStyle ?? { visibility: 'hidden' })}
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
          onClick={() => setOpen(false)}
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
                        title="复制邮箱"
                        aria-label="复制订阅账户邮箱"
                        onClick={async () => {
                          const ok = await copyTextToClipboard(meta.accountEmail!);
                          if (ok) {
                            setCopiedEmail(true);
                            window.setTimeout(() => setCopiedEmail(false), 1500);
                          }
                        }}
                      >
                        {copiedEmail ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                      </button>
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

            {(meta.subscriptionActiveStart || meta.subscriptionActiveUntil) && (
              <div className="v4-quota-info-kv">
                <span className="v4-quota-info-k">订阅有效期</span>
                <span className="v4-quota-info-v mono">
                  {meta.subscriptionActiveStart ? `${formatShortDate(meta.subscriptionActiveStart)} – ` : '至 '}
                  {meta.subscriptionActiveUntil ? formatShortDate(meta.subscriptionActiveUntil) : '—'}
                  {meta.subscriptionCountdownText ? `（余 ${meta.subscriptionCountdownText}）` : ''}
                </span>
              </div>
            )}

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
                  ? `当前主机${hostName ? ` ${hostName}` : ''} 运行旧版 cc-host (v${hostVersion})，不支持采集订阅邮箱、重置卡及自定义通道识别；升级至 v0.3.8+ 后自动生效。`
                  : '尚未通过宿主机 Codex RPC 采集重置卡与邮箱；点击刷新获取最新账户状态。'}
              </span>
              {onRefresh && (
                <button
                  type="button"
                  className="cc-mini-btn"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                  disabled={refreshing}
                  onClick={() => void onRefresh()}
                >
                  <RefreshIcon size={11} className={refreshing ? 'v3-spin-icon' : ''} />
                  {refreshing ? '采集中…' : '立即采集'}
                </button>
              )}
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
                  {(card.grantedAt || card.expiresAt) && (
                    <div className="v4-quota-reset-card-dates mono">
                      {[
                        card.grantedAt ? `发放：${formatShortDate(card.grantedAt)}` : '',
                        card.expiresAt ? `过期：${formatDateTime(card.expiresAt)}` : '长期有效',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                  )}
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
                  <span className="v4-quota-info-v mono">{meta.rateLimitReachedType}</span>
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

      <div className="v4-quota-info-foot">
        <span className="mono">
          {meta.accountMetaSampledAt
            ? `账户同步于 ${new Date(meta.accountMetaSampledAt).toLocaleTimeString()}`
            : `额度来源：${disp.sourceLabel}`}
        </span>
        {onRefresh && (
          <button
            type="button"
            className="cc-mini-btn"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
            disabled={refreshing}
            onClick={() => void onRefresh()}
          >
            <RefreshIcon size={11} className={refreshing ? 'v3-spin-icon' : ''} />
            <span>刷新</span>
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
                if (e.target === e.currentTarget) setOpen(false);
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
