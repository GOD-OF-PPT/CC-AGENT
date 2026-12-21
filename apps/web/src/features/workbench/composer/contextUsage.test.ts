import { describe, expect, it } from 'vitest';
import { extractContextUsage } from './ContextUsageRing';

describe('Stage 7 ContextUsageRing extractContextUsage', () => {
  it('parses Codex tokenUsage.last & modelContextWindow and flags >=80% warning', () => {
    const res = extractContextUsage(
      {
        tokenUsage: {
          last: { totalTokens: 220_000 },
          modelContextWindow: 272_000,
        },
      },
      'codex',
    );
    expect(res).toEqual({
      usedTokens: 220_000,
      windowTokens: 272_000,
      percent: 81,
      isWarning: true,
      isOverLimit: false,
      isEstimatedWindow: false,
    });
  });

  it('parses Claude input + cache creation + cache read + output tokens with 200k default window', () => {
    const res = extractContextUsage(
      {
        input_tokens: 12_400,
        cache_creation_input_tokens: 4_200,
        cache_read_input_tokens: 18_600,
        output_tokens: 1_950,
      },
      'claude',
    );
    expect(res).toEqual({
      usedTokens: 37_150,
      windowTokens: 200_000,
      percent: 19,
      isWarning: false,
      isOverLimit: false,
      isEstimatedWindow: true,
    });
  });

  it('uses 1M window default for Antigravity and returns null for empty payloads', () => {
    const ag = extractContextUsage({ inputTokens: 100_000, outputTokens: 20_000 }, 'antigravity');
    expect(ag).toEqual({
      usedTokens: 120_000,
      windowTokens: 1_000_000,
      percent: 12,
      isWarning: false,
      isOverLimit: false,
      isEstimatedWindow: true,
    });
    expect(extractContextUsage({}, 'droid')).toBeNull();
  });

  it('parses DSH ACP usage_update { update: { used, size } } payload accurately', () => {
    const res = extractContextUsage(
      {
        sessionId: 'dsh_ses_1',
        update: {
          sessionUpdate: 'usage_update',
          used: 32_768,
          size: 131_072,
        },
      },
      'dsh',
    );
    expect(res).toEqual({
      usedTokens: 32_768,
      windowTokens: 131_072,
      percent: 25,
      isWarning: false,
      isOverLimit: false,
      isEstimatedWindow: false,
    });
  });
});
