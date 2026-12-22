import { describe, expect, it } from 'vitest';
import {
  formatFileRangeChip,
  formatQuotaCountdown,
  inferHighlightLang,
  isHostPathWithinRoot,
  isNoiseDiffFile,
  joinHostFilePath,
  normalizeLineRange,
  resolvePreviewFileLocation,
  splitHighlightedHtmlLines,
} from './RightInspectorDock';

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

  it('identifies test, snapshot, minified, and lock files as noise diff files', () => {
    expect(isNoiseDiffFile('pnpm-lock.yaml')).toBe(true);
    expect(isNoiseDiffFile('apps/web/src/App.test.tsx')).toBe(true);
    expect(isNoiseDiffFile('host/internal/pty/manager_test.go')).toBe(true);
    expect(isNoiseDiffFile('packages/ui/__tests__/Button.ts')).toBe(true);
    expect(isNoiseDiffFile('dist/bundle.min.js')).toBe(true);
    expect(isNoiseDiffFile('apps/web/src/features/workbench/WorkbenchPage.tsx')).toBe(false);
    expect(isNoiseDiffFile('apps/cloud/src/tasks/routes.ts')).toBe(false);
  });

  it('formats single and multi-line file citations consistently', () => {
    expect(formatFileRangeChip('apps/web/src/App.tsx', 42)).toEqual({
      label: 'App.tsx:L42',
      rangeText: 'L42',
      citation: '@apps/web/src/App.tsx:42',
    });
    expect(formatFileRangeChip('apps/web/src/App.tsx', 28, 12)).toEqual({
      label: 'App.tsx:L12–L28',
      rangeText: 'L12–L28',
      citation: '@apps/web/src/App.tsx:12-28',
    });
  });

  it('infers syntax highlight languages and balances multi-line span tags safely', () => {
    expect(inferHighlightLang('apps/web/src/App.tsx')).toBe('typescript');
    expect(inferHighlightLang('Dockerfile.prod')).toBe('dockerfile');
    expect(inferHighlightLang('host/cmd/cc-host/main.go')).toBe('go');
    expect(inferHighlightLang('README.unknownext')).toBe('');

    const lines = splitHighlightedHtmlLines(
      '<span class="hljs-comment">/* line 1\nline 2\nline 3 */</span>',
    );
    expect(lines).toEqual([
      '<span class="hljs-comment">/* line 1</span>',
      '<span class="hljs-comment">line 2</span>',
      '<span class="hljs-comment">line 3 */</span>',
    ]);
  });

  it('resolves cross-drive external preview paths vs in-workspace paths accurately', () => {
    const wsRoot = 'E:\\githome\\tuilan-code-recall-poc';

    expect(
      resolvePreviewFileLocation(
        'C:/Users/KSG/.tuilan-qa/device-preview-QmNUOq/pairing-code.txt',
        wsRoot,
      ),
    ).toEqual({
      isAbsolute: true,
      isExternal: true,
      parentDir: 'C:\\Users\\KSG\\.tuilan-qa\\device-preview-QmNUOq',
      baseName: 'pairing-code.txt',
      fullPath: 'C:\\Users\\KSG\\.tuilan-qa\\device-preview-QmNUOq\\pairing-code.txt',
    });

    expect(
      resolvePreviewFileLocation(
        'E:/githome/tuilan-code-recall-poc/config/index.ts#L12',
        wsRoot,
      ),
    ).toEqual({
      isAbsolute: true,
      isExternal: false,
      parentDir: 'E:\\githome\\tuilan-code-recall-poc\\config',
      baseName: 'index.ts',
      fullPath: 'E:\\githome\\tuilan-code-recall-poc\\config\\index.ts',
    });

    expect(resolvePreviewFileLocation('config/index.ts', wsRoot)).toEqual({
      isAbsolute: false,
      isExternal: false,
      parentDir: null,
      baseName: 'index.ts',
      fullPath: 'config/index.ts',
    });

    expect(
      isHostPathWithinRoot(
        'E:/githome/tuilan-code-recall-poc/src/host.tsx',
        'E:\\githome\\tuilan-code-recall-poc',
      ),
    ).toBe(true);
    expect(
      isHostPathWithinRoot(
        'E:/githome/tuilan-code-recall-poc-v2/src/host.tsx',
        'E:\\githome\\tuilan-code-recall-poc',
      ),
    ).toBe(false);
    expect(
      joinHostFilePath('C:\\Users\\KSG\\.tuilan-qa\\device-preview-QmNUOq', 'pairing-code.txt'),
    ).toBe('C:\\Users\\KSG\\.tuilan-qa\\device-preview-QmNUOq\\pairing-code.txt');
    expect(
      formatFileRangeChip(
        'C:\\Users\\KSG\\.tuilan-qa\\device-preview-QmNUOq\\pairing-code.txt',
        1,
      ),
    ).toEqual({
      label: 'pairing-code.txt:L1',
      rangeText: 'L1',
      citation: '@C:\\Users\\KSG\\.tuilan-qa\\device-preview-QmNUOq\\pairing-code.txt:1',
    });
  });
});
