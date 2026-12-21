import { useEffect, useRef } from 'react';

export function extractReasoningHeadline(text?: string | null): string {
  if (!text) return '等待模型响应…';
  const cleaned = text.trim();
  if (!cleaned) return '等待模型响应…';
  const boldMatch = cleaned.match(/\*\*([^*\n]{2,100})\*\*/);
  const candidate = (boldMatch?.[1] ?? cleaned.split(/\r?\n/)[0] ?? '').replace(/^[#>*\-\s]+/, '').trim();
  if (!candidate) return '等待模型响应…';
  return candidate.length > 80 ? `${candidate.slice(0, 80)}…` : candidate;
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
}: {
  isRunning: boolean;
  latestReasoningText?: string | null;
  turnStartedAt?: string | null;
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
      <span ref={timerRef} className="v3-working-timer mono" aria-live="off" aria-label="已耗时">
        00:00
      </span>
    </div>
  );
}
