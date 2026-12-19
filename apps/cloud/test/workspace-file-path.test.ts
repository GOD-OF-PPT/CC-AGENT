import { describe, expect, it } from 'vitest';
import {
  buildRawImageResponse,
  resolveCliGeneratedMediaDirs,
  resolveCodexWorktreesDir,
  resolveWorkspaceFileTargets,
  WorkspacePathForbiddenError,
  WorkspacePathInvalidError,
} from '../src/lib/workspaceFilePath.js';

describe('resolveWorkspaceFileTargets', () => {
  const winRoots = {
    relativeRoots: ['E:\\githome\\jx3-brain', 'E:/githome'],
    allowedAbsoluteRoots: [
      'E:\\githome\\tuilan-demo',
      'C:\\Users\\KSG\\.codex\\worktrees',
    ],
    isWin: true,
  };

  it('resolves Windows absolute diagnostic report path using most specific root first', () => {
    const res = resolveWorkspaceFileTargets(
      'E:/githome/jx3-brain/var/diagnostics/initialize-diagnosis-20261209-105241.txt',
      winRoots,
    );
    expect(res.isAbsolute).toBe(true);
    expect(res.attempts).toEqual([
      {
        rootPath: 'E:\\githome\\jx3-brain',
        relPath: 'var/diagnostics/initialize-diagnosis-20261209-105241.txt',
      },
      {
        rootPath: 'E:/githome',
        relPath: 'jx3-brain/var/diagnostics/initialize-diagnosis-20261209-105241.txt',
      },
    ]);
  });

  it('handles file:/// URIs, leading-slash Windows paths, URL encoding, backslashes, and line anchors', () => {
    const res1 = resolveWorkspaceFileTargets(
      'file:///E:/githome/jx3-brain/var/diagnostics/initialize-diagnosis-20261209-105241.txt#L10-L20',
      winRoots,
    );
    expect(res1.attempts[0]).toEqual({
      rootPath: 'E:\\githome\\jx3-brain',
      relPath: 'var/diagnostics/initialize-diagnosis-20261209-105241.txt',
    });

    const res2 = resolveWorkspaceFileTargets(
      '/e:/GITHOME/JX3-BRAIN/docs/%E8%AF%8A%E6%96%AD%20report.txt#L12C4',
      winRoots,
    );
    expect(res2.attempts[0]).toEqual({
      rootPath: 'E:\\githome\\jx3-brain',
      relPath: 'docs/诊断 report.txt',
    });

    const res3 = resolveWorkspaceFileTargets(
      'E:\\githome\\jx3-brain\\src\\..\\var\\report.txt:42:8',
      winRoots,
    );
    expect(res3.attempts[0]).toEqual({
      rootPath: 'E:\\githome\\jx3-brain',
      relPath: 'var/report.txt',
    });
  });

  it('resolves POSIX absolute paths with line/col suffixes', () => {
    const res = resolveWorkspaceFileTargets(
      'file:///Users/gordon/githome/CC-AGENT/apps/web/src/App.tsx:42:8',
      {
        relativeRoots: ['/Users/gordon/githome/CC-AGENT'],
        allowedAbsoluteRoots: ['/Users/gordon/githome'],
        isWin: false,
      },
    );
    expect(res.isAbsolute).toBe(true);
    expect(res.attempts[0]).toEqual({
      rootPath: '/Users/gordon/githome/CC-AGENT',
      relPath: 'apps/web/src/App.tsx',
    });
  });

  it('allows Codex worktrees files while blocking .codex credential files', () => {
    const ok = resolveWorkspaceFileTargets(
      'C:/Users/KSG/.codex/worktrees/6270/tuilan-demo/src/App.tsx',
      winRoots,
    );
    expect(ok.attempts).toEqual([
      {
        rootPath: 'C:\\Users\\KSG\\.codex\\worktrees',
        relPath: '6270/tuilan-demo/src/App.tsx',
      },
    ]);

    expect(() =>
      resolveWorkspaceFileTargets('C:/Users/KSG/.codex/auth.json', winRoots),
    ).toThrow(WorkspacePathForbiddenError);
  });

  it('rejects out-of-workspace absolute paths, prefix collisions, UNC paths, and traversal with 403', () => {
    const forbiddenPaths = [
      'C:/Windows/System32/drivers/etc/hosts',
      '/etc/passwd',
      'E:/githome-other/secret.txt',
      'E:/githome/jx3-brain/../../Windows/win.ini',
      '../../etc/passwd',
      '\\\\evil-server\\share\\secret.txt',
      'file://evil-server/share/secret.txt',
      'E:/githome/jx3-brain',
    ];
    for (const bad of forbiddenPaths) {
      expect(() => resolveWorkspaceFileTargets(bad, winRoots), bad).toThrow(
        WorkspacePathForbiddenError,
      );
    }

    // Prefix collision check: jx3-brain-v2 must not match E:\githome\jx3-brain
    const onlyBrain = resolveWorkspaceFileTargets('E:/githome/jx3-brain/README.md', {
      relativeRoots: ['E:\\githome\\jx3-brain'],
      isWin: true,
    });
    expect(onlyBrain.attempts).toHaveLength(1);
    expect(() =>
      resolveWorkspaceFileTargets('E:/githome/jx3-brain-v2/README.md', {
        relativeRoots: ['E:\\githome\\jx3-brain'],
        isWin: true,
      }),
    ).toThrow(WorkspacePathForbiddenError);
  });

  it('confines relative paths to relativeRoots only (not sibling allowedAbsoluteRoots)', () => {
    const res = resolveWorkspaceFileTargets('./var/diagnostics/report.txt', winRoots);
    expect(res.isAbsolute).toBe(false);
    expect(res.attempts).toEqual([
      { rootPath: 'E:\\githome\\jx3-brain', relPath: 'var/diagnostics/report.txt' },
      { rootPath: 'E:/githome', relPath: 'var/diagnostics/report.txt' },
    ]);
  });

  it('ignores overly broad filesystem roots like / or C:/', () => {
    expect(() =>
      resolveWorkspaceFileTargets('/etc/passwd', {
        relativeRoots: ['/'],
        allowedAbsoluteRoots: ['C:/'],
        isWin: false,
      }),
    ).toThrow(WorkspacePathForbiddenError);
  });

  it('rejects empty or NUL-containing paths with 400', () => {
    expect(() => resolveWorkspaceFileTargets('   ', winRoots)).toThrow(WorkspacePathInvalidError);
    expect(() => resolveWorkspaceFileTargets('README.md\0.txt', winRoots)).toThrow(
      WorkspacePathInvalidError,
    );
  });
});

describe('resolveCodexWorktreesDir', () => {
  it('derives worktrees dir from codex credentialDir or sibling CLI home', () => {
    expect(
      resolveCodexWorktreesDir(
        [{ kind: 'codex', credentialDir: 'C:\\Users\\KSG\\.codex' }],
        true,
      ),
    ).toBe('C:\\Users\\KSG\\.codex\\worktrees');

    expect(
      resolveCodexWorktreesDir(
        [{ harness: 'claude', credentialDir: '/Users/gordon/.claude' }],
        false,
      ),
    ).toBe('/Users/gordon/.codex/worktrees');

    expect(resolveCodexWorktreesDir([], false)).toBeNull();
  });
});

describe('resolveCliGeneratedMediaDirs & buildRawImageResponse', () => {
  it('allows Factory Droid generated-images while keeping .factory credentials strictly blocked', () => {
    const mediaDirs = resolveCliGeneratedMediaDirs(
      [
        { kind: 'droid', credentialDir: 'C:\\Users\\KSG\\.factory' },
        { kind: 'codex', credentialDir: 'C:\\Users\\KSG\\.codex' },
      ],
      true,
    );
    expect(mediaDirs).toContain('C:\\Users\\KSG\\.factory\\generated-images');
    expect(mediaDirs).toContain('C:\\Users\\KSG\\.codex\\generated-images');

    const ok = resolveWorkspaceFileTargets(
      'C:\\Users\\KSG\\.factory\\generated-images\\generated-1797124109921-33a15c4e.png',
      {
        relativeRoots: ['E:\\githome'],
        allowedAbsoluteRoots: mediaDirs,
        isWin: true,
      },
    );
    expect(ok.isAbsolute).toBe(true);
    expect(ok.attempts).toEqual([
      {
        rootPath: 'C:\\Users\\KSG\\.factory\\generated-images',
        relPath: 'generated-1797124109921-33a15c4e.png',
      },
    ]);

    // Credential files inside .factory / .codex MUST remain strictly forbidden!
    expect(() =>
      resolveWorkspaceFileTargets('C:\\Users\\KSG\\.factory\\settings.json', {
        relativeRoots: ['E:\\githome'],
        allowedAbsoluteRoots: mediaDirs,
        isWin: true,
      }),
    ).toThrow(WorkspacePathForbiddenError);
  });

  it('infers .factory/generated-images even when only a sibling CLI credentialDir is present', () => {
    const mediaDirs = resolveCliGeneratedMediaDirs(
      [{ kind: 'claude', credentialDir: '/Users/gordon/.claude' }],
      false,
    );
    expect(mediaDirs).toContain('/Users/gordon/.factory/generated-images');
    expect(mediaDirs).toContain('/Users/gordon/.gemini/antigravity/brain');
    expect(mediaDirs).toContain('/Users/gordon/.gemini/antigravity-cli/brain');
  });

  it('allows Antigravity desktop and CLI brain media images while keeping .gemini credentials and conversation DBs forbidden', () => {
    const mediaDirs = resolveCliGeneratedMediaDirs(
      [{ kind: 'antigravity', credentialDir: '/Users/gordon/.gemini' }],
      false,
    );
    expect(mediaDirs).toContain('/Users/gordon/.gemini/generated-images');
    expect(mediaDirs).toContain('/Users/gordon/.gemini/antigravity/brain');
    expect(mediaDirs).toContain('/Users/gordon/.gemini/antigravity-cli/brain');

    const desktopEvidence = resolveWorkspaceFileTargets(
      'file:///Users/gordon/.gemini/antigravity/brain/151aac0f-f034-40f9-beff-69ede11f7a9e/browser_evidence/final_step_133.png',
      {
        relativeRoots: ['/Users/gordon/githome/CC-AGENT'],
        allowedAbsoluteRoots: mediaDirs,
        isWin: false,
      },
    );
    expect(desktopEvidence.isAbsolute).toBe(true);
    expect(desktopEvidence.attempts).toEqual([
      {
        rootPath: '/Users/gordon/.gemini/antigravity/brain',
        relPath: '151aac0f-f034-40f9-beff-69ede11f7a9e/browser_evidence/final_step_133.png',
      },
    ]);

    const cliScreenshot = resolveWorkspaceFileTargets(
      '/Users/gordon/.gemini/antigravity-cli/brain/f5fc39a0-cb76-491f-bd6c-289d5f5630cc/scratch/screenshots_after/pc1440_board.png',
      {
        relativeRoots: ['/Users/gordon/githome/CC-AGENT'],
        allowedAbsoluteRoots: mediaDirs,
        isWin: false,
      },
    );
    expect(cliScreenshot.isAbsolute).toBe(true);
    expect(cliScreenshot.attempts).toEqual([
      {
        rootPath: '/Users/gordon/.gemini/antigravity-cli/brain',
        relPath: 'f5fc39a0-cb76-491f-bd6c-289d5f5630cc/scratch/screenshots_after/pc1440_board.png',
      },
    ]);

    // Credential files & conversation SQLite DBs inside .gemini MUST remain strictly forbidden!
    expect(() =>
      resolveWorkspaceFileTargets('/Users/gordon/.gemini/oauth_creds.json', {
        relativeRoots: ['/Users/gordon/githome/CC-AGENT'],
        allowedAbsoluteRoots: mediaDirs,
        isWin: false,
      }),
    ).toThrow(WorkspacePathForbiddenError);

    expect(() =>
      resolveWorkspaceFileTargets('/Users/gordon/.gemini/antigravity/conversations/151aac0f.db', {
        relativeRoots: ['/Users/gordon/githome/CC-AGENT'],
        allowedAbsoluteRoots: mediaDirs,
        isWin: false,
      }),
    ).toThrow(WorkspacePathForbiddenError);
  });

  it('builds safe binary/SVG responses and rejects non-image files', async () => {
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
    const pngResp = buildRawImageResponse({
      path: 'generated-123.png',
      content: pngBase64,
      isBase64: true,
      mimeType: 'image/png',
    });
    expect(pngResp).not.toBeNull();
    expect(pngResp?.headers.get('content-type')).toBe('image/png');
    expect(pngResp?.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await pngResp!.arrayBuffer())).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const svgResp = buildRawImageResponse({
      path: 'diagram.svg',
      content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      isBase64: false,
    });
    expect(svgResp?.headers.get('content-type')).toContain('image/svg+xml');
    expect(svgResp?.headers.get('content-security-policy')).toContain('sandbox');

    const txtResp = buildRawImageResponse({
      path: 'notes.txt',
      content: 'hello',
      isBase64: false,
    });
    expect(txtResp).toBeNull();
  });
});
