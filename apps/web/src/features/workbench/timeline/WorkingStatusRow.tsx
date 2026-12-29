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
  const prevRunningRef = useRef<boolean>(false);
  const fallbackStartRef = useRef<number>(Date.now());

  if (isRunning && !prevRunningRef.current) {
    fallbackStartRef.current = Date.now();
  }
  prevRunningRef.current = isRunning;

  const parsed = turnStartedAt ? Date.parse(turnStartedAt) : Number.NaN;
  const baseMs = Number.isFinite(parsed) ? parsed : fallbackStartRef.current;
  const initialElapsed = formatMMSS(Math.max(0, (Date.now() - baseMs) / 1000));

  useEffect(() => {
    if (!isRunning) return;
    const parsedStart = turnStartedAt ? Date.parse(turnStartedAt) : Number.NaN;
    const effectiveBaseMs = Number.isFinite(parsedStart) ? parsedStart : fallbackStartRef.current;
    const update = () => {
      if (timerRef.current) {
        timerRef.current.textContent = formatMMSS(
          Math.max(0, (Date.now() - effectiveBaseMs) / 1000),
        );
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
    <div className="v3-working-status">
      <span className="v3-spinner" aria-hidden="true" />
      <span
        className="v3-working-headline"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        title={fullText.length > headline.length ? fullText.slice(0, 400) : undefined}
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
      <time className="v3-working-timer mono">
        <span className="cc-sr-only">已耗时 </span>
        <span ref={timerRef}>{initialElapsed}</span>
      </time>
    </div>
  );
}
