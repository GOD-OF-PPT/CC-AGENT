import { describe, expect, it } from 'vitest';
import {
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
