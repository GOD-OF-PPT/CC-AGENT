import { describe, expect, it } from 'vitest';
import { parsePaletteFileQuery } from '../features/modals/JumpPaletteModal';
import { resolveNextAreaIndex } from './useWorkspaceFocusCycle';

describe('Phase 4 global navigation helpers: F6 focus ring & Cmd+P file:line parsing', () => {
  it('cycles F6 / Shift+F6 workspace landmark indices wrap-around cleanly', () => {
    expect(resolveNextAreaIndex(-1, 4, false)).toBe(0);
    expect(resolveNextAreaIndex(-1, 4, true)).toBe(3);
    expect(resolveNextAreaIndex(0, 4, false)).toBe(1);
    expect(resolveNextAreaIndex(3, 4, false)).toBe(0);
    expect(resolveNextAreaIndex(0, 4, true)).toBe(3);
    expect(resolveNextAreaIndex(2, 4, true)).toBe(1);
    expect(resolveNextAreaIndex(0, 0, false)).toBe(-1);
  });

  it('parses optional :line suffix in Cmd+P workspace file queries', () => {
    expect(parsePaletteFileQuery('')).toEqual({ pathQuery: '' });
    expect(parsePaletteFileQuery('apps/web/src/App.tsx')).toEqual({
      pathQuery: 'apps/web/src/App.tsx',
    });
    expect(parsePaletteFileQuery('WorkbenchPage.tsx:128')).toEqual({
      pathQuery: 'WorkbenchPage.tsx',
      line: 128,
    });
    expect(parsePaletteFileQuery('  routes.ts:42  ')).toEqual({
      pathQuery: 'routes.ts',
      line: 42,
    });
    expect(parsePaletteFileQuery('foo.ts:0')).toEqual({
      pathQuery: 'foo.ts:0',
    });
  });
});
