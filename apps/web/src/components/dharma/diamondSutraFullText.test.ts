import { describe, expect, it } from 'vitest';
import {
  countCjkChars,
  DIAMOND_SUTRA_CHAPTERS,
  DIAMOND_SUTRA_CLAUSES,
  DIAMOND_SUTRA_TOTAL_CHARS,
  getDiamondSutraChapter,
  getDiamondSutraClause,
} from './diamondSutraFullText';

describe('Complete 32-Chapter Kumarajiva Diamond Sutra (《金刚般若波罗蜜经》全文三十二分)', () => {
  it('contains all 32 canonical chapters with exact traditional opening, closing, and full ~5,175-character body', () => {
    expect(DIAMOND_SUTRA_CHAPTERS).toHaveLength(32);

    // Chapter numbering 1..32 is contiguous
    expect(DIAMOND_SUTRA_CHAPTERS.map((c) => c.index)).toEqual(
      Array.from({ length: 32 }, (_, i) => i + 1),
    );

    // Canonical opening (Chapter 1: 法会因由分第一)
    const ch1 = getDiamondSutraChapter(1);
    expect(ch1.title).toBe('法会因由');
    expect(ch1.fullText.startsWith('如是我闻。一时，佛在舍卫国祇树给孤独园')).toBe(true);
    expect(ch1.fullText.endsWith('敷座而坐。')).toBe(true);

    // Canonical middle landmarks
    expect(getDiamondSutraChapter(5).fullText).toContain('凡所有相，皆是虚妄。若见诸相非相，即见如来。');
    expect(getDiamondSutraChapter(10).fullText).toContain('应无所住而生其心');
    expect(getDiamondSutraChapter(14).fullText).toContain('离一切诸相，即名诸佛');
    expect(getDiamondSutraChapter(18).fullText).toContain('过去心不可得，现在心不可得，未来心不可得');
    expect(getDiamondSutraChapter(26).fullText).toContain('若以色见我，以音声求我，是人行邪道，不能见如来');

    // Canonical closing (Chapter 32: 应化非真分第三十二)
    const ch32 = getDiamondSutraChapter(32);
    expect(ch32.title).toBe('应化非真');
    expect(ch32.fullText).toContain('一切有为法，如梦幻泡影，如露亦如电，应作如是观。');
    expect(ch32.fullText.endsWith('闻佛所说，皆大欢喜，信受奉行。')).toBe(true);

    // Full Kumarajiva body character count (~5,175 CJK characters, strictly > 5,050 and < 5,300)
    expect(DIAMOND_SUTRA_TOTAL_CHARS).toBeGreaterThan(5050);
    expect(DIAMOND_SUTRA_TOTAL_CHARS).toBeLessThan(5300);
  });

  it('partitions every chapter fullText losslessly into rhythmic chanting clauses with zero skipped characters', () => {
    expect(DIAMOND_SUTRA_CLAUSES.length).toBeGreaterThan(280);

    for (const ch of DIAMOND_SUTRA_CHAPTERS) {
      expect(ch.clauses.length).toBeGreaterThan(0);
      let cursor = 0;
      let reconstructed = '';
      for (const clause of ch.clauses) {
        expect(clause.startOffset).toBe(cursor);
        expect(clause.endOffset).toBeGreaterThan(clause.startOffset);
        expect(clause.displayText.length).toBeGreaterThan(0);
        expect(clause.displayText.endsWith('·')).toBe(false);
        expect(clause.displayText.startsWith('·')).toBe(false);
        expect(clause.chapterIndex).toBe(ch.index);
        reconstructed += ch.fullText.slice(clause.startOffset, clause.endOffset);
        cursor = clause.endOffset;
      }
      expect(cursor).toBe(ch.fullText.length);
      expect(reconstructed).toBe(ch.fullText);
      expect(countCjkChars(reconstructed)).toBe(ch.cjkCharCount);
    }

    // Wrap-around clause lookup loops seamlessly from end of ch.32 back to start of ch.1
    const lastClause = DIAMOND_SUTRA_CLAUSES[DIAMOND_SUTRA_CLAUSES.length - 1]!;
    expect(lastClause.cumulativeChars).toBe(DIAMOND_SUTRA_TOTAL_CHARS);
    expect(getDiamondSutraClause(DIAMOND_SUTRA_CLAUSES.length).globalIndex).toBe(0);
    expect(getDiamondSutraClause(-1).globalIndex).toBe(DIAMOND_SUTRA_CLAUSES.length - 1);
  });
});
