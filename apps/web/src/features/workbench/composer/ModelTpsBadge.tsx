import type { HarnessKind } from '@cc-agent/protocol';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { hasActiveConfirmArm } from '../../../components/ui/ConfirmArm';
import { CloseIcon, ZapIcon } from '../../../components/ui/icons';
import { attachTouchScrollGuard, VISUAL_VIEWPORT_EVENT, useBackDismiss } from '../../../lib/mobileTouch';
import { formatTpsNumber, type ModelTpsSnapshot } from '../../../lib/modelTps';
import { isTopmostModalContainer } from '../../../lib/useModalFocus';

const HARNESS_LABELS: Record<HarnessKind, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  droid: 'Factory Droid',
  antigravity: 'Antigravity',
  dsh: 'DeepSeek (dsh)',
  pty: 'Terminal',
};

function resolvePhaseLabel(tps: ModelTpsSnapshot, hasNumericTps: boolean): string {
  if (tps.phase === 'streaming') return '实时输出中';
  if (tps.phase === 'tool') return '工具执行中';
  if (tps.phase === 'waiting') return hasNumericTps ? '等待续写' : '等待首字';
  if (!hasNumericTps) return '待输出';
  return tps.isHistorical ? '历史估算' : '本轮已结算';
}

export function ModelTpsBadge({
  tps,
  compact = false,
  alwaysVisible = false,
  showLabel = true,
}: {
  tps: ModelTpsSnapshot | null;
  compact?: boolean;
  alwaysVisible?: boolean;
  showLabel?: boolean;
}) {
  const popoverId = useId();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const backdropSwallowCleanupRef = useRef<(() => void) | null>(null);
  const [popPos, setPopPos] = useState<{
    left: number;
    top: number;
    openBelow: boolean;
    maxHeight: number;
  } | null>(null);

  const closePopover = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  const armBackdropClickSwallow = useCallback((armedBackdrop: Element) => {
    backdropSwallowCleanupRef.current?.();
    let timer: number | null = null;
    const cleanup = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      document.removeEventListener('click', onClickCapture, true);
      if (backdropSwallowCleanupRef.current === cleanup) {
        backdropSwallowCleanupRef.current = null;
      }
    };
    const onClickCapture = (clickEv: MouseEvent) => {
      cleanup();
      if (clickEv.target === armedBackdrop) {
        clickEv.preventDefault();
        clickEv.stopPropagation();
      }
    };
    document.addEventListener('click', onClickCapture, true);
    timer = window.setTimeout(cleanup, 400);
    backdropSwallowCleanupRef.current = cleanup;
  }, []);

  useEffect(() => {
    return () => {
      backdropSwallowCleanupRef.current?.();
    };
  }, []);

  useBackDismiss(open, () => closePopover(false), 'model-tps-popover');

  const hasNumericTps = Boolean(
    tps && typeof tps.currentTps === 'number' && Number.isFinite(tps.currentTps) && tps.currentTps > 0,
  );
  const hasVisibleBadge = Boolean(
    tps && (alwaysVisible || tps.phase !== 'idle' || hasNumericTps),
  );

  useEffect(() => {
    if (!hasVisibleBadge && open) {
      setOpen(false);
    }
  }, [hasVisibleBadge, open]);

  useLayoutEffect(() => {
    if (!open || !wrapRef.current || typeof window === 'undefined') {
      setPopPos(null);
      return;
    }
    const update = (e?: Event) => {
      if (
        e?.type === 'scroll' &&
        popoverRef.current &&
        e.target instanceof Node &&
        popoverRef.current.contains(e.target)
      ) {
        return;
      }
      if (!wrapRef.current) return;
      const rect = wrapRef.current.getBoundingClientRect();
      const vv = window.visualViewport;
      const vw =
        vv && typeof vv.width === 'number' && Number.isFinite(vv.width) && vv.width > 0
          ? Math.round(vv.width)
          : window.innerWidth || 1280;
      const vh =
        vv && typeof vv.height === 'number' && Number.isFinite(vv.height) && vv.height > 0
          ? Math.round(vv.height)
          : window.innerHeight || 800;
      const offsetLeft =
        vv && typeof vv.offsetLeft === 'number' && Number.isFinite(vv.offsetLeft)
          ? Math.round(vv.offsetLeft)
          : 0;
      const offsetTop =
        vv && typeof vv.offsetTop === 'number' && Number.isFinite(vv.offsetTop)
          ? Math.round(vv.offsetTop)
          : 0;
      const margin = 10;
      const maxHeight = Math.max(120, vh - margin * 2);
      const popRect = popoverRef.current?.getBoundingClientRect();
      const popW = Math.min(264, Math.max(120, vw - margin * 2));
      const rawH = popRect && popRect.height > 20 ? Math.ceil(popRect.height) : 176;
      const popH = Math.min(maxHeight, rawH);
      const left = Math.max(
        offsetLeft + margin,
        Math.min(offsetLeft + vw - popW - margin, rect.left),
      );
      const spaceAbove = rect.top - (offsetTop + margin) - 6;
      const spaceBelow = offsetTop + vh - margin - rect.bottom - 6;
      const openBelow = spaceBelow >= popH || spaceBelow >= spaceAbove;
      const top = openBelow
        ? Math.max(offsetTop + margin, Math.min(offsetTop + vh - margin - popH, rect.bottom + 6))
        : Math.min(offsetTop + vh - margin, Math.max(offsetTop + margin + popH, rect.top - 6));
      setPopPos({ left, top, openBelow, maxHeight });
    };
    update();
    const raf = window.requestAnimationFrame(() => update());
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && popoverRef.current) {
      ro = new ResizeObserver(() => update());
      ro.observe(popoverRef.current);
    }
    window.addEventListener('resize', update);
    window.addEventListener(VISUAL_VIEWPORT_EVENT, update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener(VISUAL_VIEWPORT_EVENT, update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open, tps?.phase, tps?.ttftMs, tps?.peakTps]);

  useEffect(() => {
    if (!open) return;
    const raf = window.requestAnimationFrame(() => {
      popoverRef.current?.focus();
    });
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (
        wrapRef.current &&
        !wrapRef.current.contains(target) &&
        (!popoverRef.current || !popoverRef.current.contains(target))
      ) {
        if (target instanceof Element && target.matches('.v3-modal-backdrop')) {
          armBackdropClickSwallow(target);
        }
        closePopover(false);
      }
    };
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape') return;
      if (e.defaultPrevented || hasActiveConfirmArm()) return;
      if (!isTopmostModalContainer(triggerRef.current ?? popoverRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      closePopover(true);
    };
    const detachTouch = popoverRef.current
      ? attachTouchScrollGuard(popoverRef.current, { allowSelfVerticalScroll: true })
      : undefined;
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyCapture, true);
    return () => {
      window.cancelAnimationFrame(raf);
      detachTouch?.();
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyCapture, true);
    };
  }, [open, closePopover, armBackdropClickSwallow]);

  if (!hasVisibleBadge || !tps) return null;

  const safeAverageTps =
    typeof tps.averageTps === 'number' && Number.isFinite(tps.averageTps) && tps.averageTps > 0
      ? tps.averageTps
      : null;
  const safeEffectiveTps =
    typeof tps.effectiveTps === 'number' && Number.isFinite(tps.effectiveTps) && tps.effectiveTps > 0
      ? tps.effectiveTps
      : null;
  const safePeakTps =
    typeof tps.peakTps === 'number' && Number.isFinite(tps.peakTps) && tps.peakTps > 0
      ? tps.peakTps
      : null;
  const safeOutputTokens =
    typeof tps.outputTokens === 'number' && Number.isFinite(tps.outputTokens) && tps.outputTokens > 0
      ? Math.round(tps.outputTokens)
      : 0;
  const safeTtftMs =
    typeof tps.ttftMs === 'number' && Number.isFinite(tps.ttftMs) && tps.ttftMs >= 0
      ? tps.ttftMs
      : null;
  const safeActiveDecodeMs =
    typeof tps.activeDecodeMs === 'number' && Number.isFinite(tps.activeDecodeMs) && tps.activeDecodeMs > 0
      ? tps.activeDecodeMs
      : 0;

  const labelPrefix = showLabel ? 'TPS ' : '';
  const unit = compact ? 't/s' : 'tok/s';
  const valueText = hasNumericTps
    ? `${labelPrefix}${formatTpsNumber(tps.currentTps)} ${unit}`
    : tps.phase !== 'idle'
      ? `${labelPrefix}${compact ? '…' : '等待首字…'}`
      : `${labelPrefix}—`;

  const isStreaming = tps.phase === 'streaming';
  const isWaiting = tps.phase === 'waiting' && !hasNumericTps;
  const isPaused = tps.phase === 'tool' || (tps.phase === 'waiting' && hasNumericTps);
  const isEmpty = tps.phase === 'idle' && !hasNumericTps;
  const harnessName = HARNESS_LABELS[tps.harness] ?? tps.harness;
  const modelDisplay = `${harnessName} · ${tps.model || '默认模型'}`;
  const phaseLabel = resolvePhaseLabel(tps, hasNumericTps);
  const tooltipText = hasNumericTps
    ? `${modelDisplay} · ${phaseLabel} ${formatTpsNumber(tps.currentTps)} tok/s（点击查看会话吞吐详情）`
    : `${modelDisplay} · ${phaseLabel}（点击查看会话吞吐详情）`;

  return (
    <div ref={wrapRef} className="v3-tps-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={`v3-tps-pill-btn ${
          isStreaming
            ? 'is-streaming'
            : isWaiting
              ? 'is-waiting'
              : isPaused
                ? 'is-paused'
                : isEmpty
                  ? 'is-empty'
                  : ''
        }`}
        aria-label={
          hasNumericTps
            ? `当前会话实时 TPS ${formatTpsNumber(tps.currentTps)} tok/s`
            : tps.phase !== 'idle'
              ? '当前会话实时 TPS 等待首字输出'
              : '当前会话实时 TPS 暂无输出记录'
        }
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        title={tooltipText}
        onClick={() => setOpen((v) => !v)}
      >
        <ZapIcon size={11} className="v3-tps-icon" />
        <span className="mono v3-tps-val">{valueText}</span>
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            id={popoverId}
            tabIndex={-1}
            className="v3-tps-popover is-fixed-portal"
            role="dialog"
            aria-label="当前会话实时吞吐详情"
            style={
              popPos
                ? {
                    left: popPos.left,
                    top: popPos.top,
                    maxHeight: popPos.maxHeight,
                    transform: popPos.openBelow ? undefined : 'translateY(-100%)',
                  }
                : { visibility: 'hidden' }
            }
          >
            <div className="v3-tps-pop-head">
              <div className="v3-tps-pop-title-group">
                <span className="v3-tps-pop-title">当前会话实时 TPS</span>
                <span className={`v3-tps-phase-tag ${isStreaming ? 'is-streaming' : ''}`}>
                  {phaseLabel}
                </span>
              </div>
              <button
                type="button"
                className="cc-mini-btn v3-tps-pop-close"
                aria-label="关闭吞吐详情"
                onClick={() => closePopover(true)}
              >
                <CloseIcon size={11} />
              </button>
            </div>

            <div className="v3-tps-model-line mono" title={modelDisplay}>
              {modelDisplay}
            </div>

            {!hasNumericTps && tps.phase === 'idle' ? (
              <div className="v3-tps-empty-note">
                当前会话暂无输出速率记录，模型开始生成后将实时刷新。
              </div>
            ) : (
              <div className="v3-tps-stats-grid mono">
                <div className="v3-tps-stat-row">
                  <span className="v3-tps-stat-label">
                    {isStreaming ? '实时解码速率' : '解码均速 (不含首字)'}
                  </span>
                  <span className="v3-tps-stat-val">
                    {hasNumericTps ? `${formatTpsNumber(tps.currentTps)} tok/s` : '等待首字…'}
                  </span>
                </div>
                {isStreaming && safeAverageTps !== null && (
                  <div className="v3-tps-stat-row">
                    <span className="v3-tps-stat-label">解码均速 (不含首字)</span>
                    <span className="v3-tps-stat-val">{formatTpsNumber(safeAverageTps)} tok/s</span>
                  </div>
                )}
                {safeEffectiveTps !== null &&
                  (safeAverageTps === null ||
                    Math.abs(safeEffectiveTps - safeAverageTps) >= 0.5) && (
                    <div className="v3-tps-stat-row">
                      <span className="v3-tps-stat-label">端到端吞吐 (含首字)</span>
                      <span className="v3-tps-stat-val">
                        {formatTpsNumber(safeEffectiveTps)} tok/s
                      </span>
                    </div>
                  )}
                {safePeakTps !== null && (
                  <div className="v3-tps-stat-row">
                    <span className="v3-tps-stat-label">峰值速率</span>
                    <span className="v3-tps-stat-val">{formatTpsNumber(safePeakTps)} tok/s</span>
                  </div>
                )}
                {safeOutputTokens > 0 && (
                  <div className="v3-tps-stat-row">
                    <span className="v3-tps-stat-label">本轮输出</span>
                    <span className="v3-tps-stat-val">
                      {tps.exactTokens ? '' : '~'}
                      {safeOutputTokens.toLocaleString()} tok{tps.exactTokens ? ' (精确)' : ' (BPE估算)'}
                    </span>
                  </div>
                )}
                {safeTtftMs !== null && (
                  <div className="v3-tps-stat-row">
                    <span className="v3-tps-stat-label">首字延迟 (TTFT)</span>
                    <span className="v3-tps-stat-val">{(safeTtftMs / 1000).toFixed(2)}s</span>
                  </div>
                )}
                {safeActiveDecodeMs > 0 && (
                  <div className="v3-tps-stat-row">
                    <span className="v3-tps-stat-label">纯解码耗时</span>
                    <span className="v3-tps-stat-val">{(safeActiveDecodeMs / 1000).toFixed(1)}s</span>
                  </div>
                )}
              </div>
            )}
            <div className="v3-tps-pop-foot">
              <button
                type="button"
                className="v3-tps-board-link"
                onClick={() => {
                  closePopover(false);
                  if (typeof window !== 'undefined') {
                    window.dispatchEvent(new CustomEvent('cc-agent:open-subscriptions'));
                  }
                }}
              >
                <ZapIcon size={11} />
                <span>查看 5h / 周订阅额度看板 →</span>
              </button>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
