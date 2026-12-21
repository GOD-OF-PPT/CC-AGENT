import { useEffect, useRef } from 'react';
import { formatTpsNumber, type ModelTpsSnapshot } from '../../../lib/modelTps';
import { extractReasoningSummary } from './reasoningFormat';

export function extractReasoningHeadline(
  text?: string | null,
  fallback = '等待模型响应…',
): string {
  return extractReasoningSummary(text).latestHeadline ?? fallback;
}

function formatMMSS(elapsedSec: number): string {
  const safe = Math.max(0, Math.floor(elapsedSec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function WorkingStatusRow({
  isRunning,
  latestReasoningText,
  turnStartedAt,
  liveTps = null,
}: {
  isRunning: boolean;
  latestReasoningText?: string | null;
  turnStartedAt?: string | null;
  liveTps?: ModelTpsSnapshot | null;
}) {
  const timerRef = useRef<HTMLSpanElement | null>(null);
  const mountStartRef = useRef<number>(Date.now());

  useEffect(() => {
    if (!isRunning) return;
    const parsedStart = turnStartedAt ? Date.parse(turnStartedAt) : Number.NaN;
    const baseMs = Number.isFinite(parsedStart) ? parsedStart : mountStartRef.current;
    const update = () => {
      if (timerRef.current) {
        timerRef.current.textContent = formatMMSS((Date.now() - baseMs) / 1000);
      }
    };
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [isRunning, turnStartedAt]);

  if (!isRunning) return null;

  const fullText = (latestReasoningText ?? '').trim();
  const headline = extractReasoningHeadline(latestReasoningText);

  return (
    <div className="v3-working-status" role="status" aria-atomic="false">
      <span className="v3-spinner" aria-hidden="true" />
      <span
        className="v3-working-headline"
        aria-live="polite"
        title={fullText.length > headline.length ? fullText.slice(0, 400) : headline}
      >
        {headline}
      </span>
      <span
        className={`v3-working-tps mono ${
          liveTps?.currentTps && liveTps.currentTps > 0
            ? liveTps.phase === 'streaming'
              ? 'is-streaming'
              : ''
            : 'is-waiting'
        }`}
        aria-live="off"
        title={
          liveTps?.currentTps && liveTps.currentTps > 0
            ? liveTps.phase === 'tool'
              ? `工具执行中 · 保留本轮模型解码速率 ${formatTpsNumber(liveTps.currentTps)} tok/s`
              : `当前会话实时吞吐 ${formatTpsNumber(liveTps.currentTps)} tok/s`
            : '等待模型输出首字，生成开始后实时计算 TPS'
        }
      >
        {liveTps?.currentTps && liveTps.currentTps > 0
          ? `TPS ${formatTpsNumber(liveTps.currentTps)} tok/s${
              liveTps.outputTokens > 0
                ? ` · ${liveTps.exactTokens ? '' : '~'}${liveTps.outputTokens} tok`
                : ''
            }`
          : 'TPS 等待首字…'}
      </span>
      <span ref={timerRef} className="v3-working-timer mono" aria-live="off" aria-label="已耗时">
        00:00
      </span>
    </div>
  );
}
