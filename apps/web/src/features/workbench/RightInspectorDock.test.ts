import { describe, expect, it } from 'vitest';
import { formatQuotaCountdown, normalizeLineRange } from './RightInspectorDock';

describe('M4 RightInspectorDock helpers: multi-line diff range & live quota countdown', () => {
  it('normalizes single-line and multi-line diff comment ranges in ascending order', () => {
    expect(normalizeLineRange(12, 12)).toEqual({ startLine: 12 });
    expect(normalizeLineRange(12, 20)).toEqual({ startLine: 12, endLine: 20 });
    expect(normalizeLineRange(25, 10)).toEqual({ startLine: 10, endLine: 25 });
  });

  it('formats quota reset countdowns cleanly across minutes, hours, days, and expired states', () => {
    const base = Date.parse('2026-12-08T10:00:00Z');
    expect(formatQuotaCountdown(null, base)).toBe('');
    expect(formatQuotaCountdown('invalid', base)).toBe('');
    expect(formatQuotaCountdown('2026-12-08T09:55:00Z', base)).toBe('即将重置');
    expect(formatQuotaCountdown('2026-12-08T10:42:00Z', base)).toBe('42m');
    expect(formatQuotaCountdown('2026-12-08T12:15:00Z', base)).toBe('2h 15m');
    expect(formatQuotaCountdown('2026-12-11T14:00:00Z', base)).toBe('3d 4h');
  });
});
