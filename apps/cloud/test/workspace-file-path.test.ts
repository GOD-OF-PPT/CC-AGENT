import { describe, expect, it } from 'vitest';
import {
  buildRawImageResponse,
  inferHostUserHomeDir,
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

describe('inferHostUserHomeDir & safe user-home / OS temp preview fallback', () => {
  it('infers Windows and POSIX home directories from clisJson or fallback paths', () => {
    expect(
      inferHostUserHomeDir([{ kind: 'codex', credentialDir: 'C:\\Users\\KSG\\.codex' }], [], true),
    ).toBe('C:\\Users\\KSG');
    expect(
      inferHostUserHomeDir([{ kind: 'dsh', credentialDir: '/Users/gordon/.dsh' }], [], false),
    ).toBe('/Users/gordon');
    expect(
      inferHostUserHomeDir([], ['C:/Users/KSG/.codex/sessions/abc.jsonl'], true),
    ).toBe('C:\\Users\\KSG');
    expect(
      inferHostUserHomeDir([], ['/home/ubuntu/projects/demo'], false),
    ).toBe('/home/ubuntu');
    expect(
      inferHostUserHomeDir([], ['C:/Users/Public/Documents/readme.txt'], true),
    ).toBeNull();
  });

  it('allows cross-drive user-home runtime artifacts (e.g. ~/.tuilan-qa, ~/.agents) and OS temp files', () => {
    const winOpts = {
      relativeRoots: ['E:\\githome\\tuilan-code-recall-poc'],
      allowedAbsoluteRoots: [
        'E:\\githome',
        'C:\\Users\\KSG\\.codex\\worktrees',
        'C:\\Users\\KSG\\.factory\\generated-images',
      ],
      userHomeDir: 'C:\\Users\\KSG',
      allowSafeTempRoots: true,
      isWin: true,
    };

    const pairing = resolveWorkspaceFileTargets(
      'C:/Users/KSG/.tuilan-qa/device-preview-QmNUOq/pairing-code.txt',
      winOpts,
    );
    expect(pairing.isAbsolute).toBe(true);
    expect(pairing.attempts).toEqual([
      {
        rootPath: 'C:\\Users\\KSG\\.tuilan-qa\\device-preview-QmNUOq',
        relPath: 'pairing-code.txt',
      },
    ]);

    const agentsSkill = resolveWorkspaceFileTargets(
      'C:/Users/KSG/.agents/skills/tuilan-recall/SKILL.md',
      winOpts,
    );
    expect(agentsSkill.attempts).toEqual([
      {
        rootPath: 'C:\\Users\\KSG\\.agents\\skills\\tuilan-recall',
        relPath: 'SKILL.md',
      },
    ]);

    const winTemp = resolveWorkspaceFileTargets(
      'C:/Users/KSG/AppData/Local/Temp/qa-preview/qrcode.png',
      winOpts,
    );
    expect(winTemp.attempts).toEqual([
      {
        rootPath: 'C:\\Users\\KSG\\AppData\\Local\\Temp\\qa-preview',
        relPath: 'qrcode.png',
      },
    ]);

    const posixOpts = {
      relativeRoots: ['/Users/gordon/githome/CC-AGENT'],
      allowedAbsoluteRoots: ['/Users/gordon/.gemini/antigravity/brain'],
      userHomeDir: '/Users/gordon',
      allowSafeTempRoots: true,
      isWin: false,
    };

    expect(resolveWorkspaceFileTargets('/tmp/build-report.txt', posixOpts).attempts).toEqual([
      { rootPath: '/tmp', relPath: 'build-report.txt' },
    ]);
    expect(
      resolveWorkspaceFileTargets('/var/folders/ab/cd/T/preview-qr.png', posixOpts).attempts,
    ).toEqual([{ rootPath: '/var/folders/ab/cd/T', relPath: 'preview-qr.png' }]);
  });

  it('strictly blocks CLI credentials, SSH/cloud keys, browser profiles, AppData/Roaming, ~/Library, dotfiles, .env, and OS system files even when userHomeDir & temp fallback are enabled', () => {
    const winOpts = {
      relativeRoots: ['E:\\githome\\tuilan-code-recall-poc'],
      allowedAbsoluteRoots: [
        'C:\\Users\\KSG\\.codex\\worktrees',
        'C:\\Users\\KSG\\.factory\\generated-images',
      ],
      userHomeDir: 'C:\\Users\\KSG',
      allowSafeTempRoots: true,
      isWin: true,
    };

    const blockedWinPaths = [
      'C:/Users/KSG/.codex/auth.json',
      'C:/Users/KSG/.factory/settings.json',
      'C:/Users/KSG/.claude/.credentials.json',
      'C:/Users/KSG/.gemini/oauth_creds.json',
      'C:/Users/KSG/.gemini/antigravity/conversations/151aac0f.db',
      'C:/Users/KSG/.cc-agent/host.json',
      'C:/Users/KSG/.ssh/id_rsa',
      'C:/Users/KSG/.aws/credentials',
      'C:/Users/KSG/.gitconfig',
      'C:/Users/KSG/.claude.json',
      'C:/Users/KSG/AppData/Roaming/cc-agent/host.json',
      'C:/Users/KSG/AppData/Local/Google/Chrome/User Data/Default/Cookies',
      'C:/Users/KSG/.tuilan-qa/device-preview/.env',
      'C:/Users/KSG/.tuilan-qa/device-preview/.env.local',
      'C:/Users/KSG/.tuilan-qa/device-preview/private.pem',
      'C:/Users/KSG/AppData/Local/Temp/.env',
      'C:/Users/KSG/AppData/Local/Temp/server.key',
      'C:/Windows/System32/drivers/etc/hosts',
      'C:/Users/KSG',
      'E:/githome-other/secret.txt',
    ];
    for (const bad of blockedWinPaths) {
      expect(() => resolveWorkspaceFileTargets(bad, winOpts), bad).toThrow(
        WorkspacePathForbiddenError,
      );
    }

    const posixOpts = {
      relativeRoots: ['/Users/gordon/githome/CC-AGENT'],
      allowedAbsoluteRoots: ['/Users/gordon/.gemini/antigravity/brain'],
      userHomeDir: '/Users/gordon',
      allowSafeTempRoots: true,
      isWin: false,
    };

    const blockedPosixPaths = [
      '/Users/gordon/.gemini/oauth_creds.json',
      '/Users/gordon/.gemini/antigravity/conversations/abc.db',
      '/Users/gordon/.ssh/id_ed25519',
      '/Users/gordon/.aws/credentials',
      '/Users/gordon/.config/gcloud/credentials.db',
      '/Users/gordon/.config/gh/hosts.yml',
      '/Users/gordon/Library/Keychains/login.keychain-db',
      '/Users/gordon/Library/Application Support/Google/Chrome/Default/Cookies',
      '/Users/gordon/.zshrc',
      '/tmp/id_rsa',
      '/tmp/.env.production',
      '/etc/passwd',
    ];
    for (const bad of blockedPosixPaths) {
      expect(() => resolveWorkspaceFileTargets(bad, posixOpts), bad).toThrow(
        WorkspacePathForbiddenError,
      );
    }
  });
});
