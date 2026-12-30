import { describe, expect, it } from 'vitest';
import {
  CC_AGENT_DEFAULT_FORBIDDEN_PATTERNS,
  evaluateDeclarativeLearningChecks,
  changedDiffPaths,
  evaluateGate2Invariants,
  snapshotDiffHashes,
  evaluateTestTamperGuard,
  isSafeRegexPattern,
} from '../src/learning/gateInvariants.js';
import { isTestFilePath } from '../src/learning/projectOptimizer.js';

describe('S-2 & S-5: Gate 2 Invariants, protect-tests Guard, and Declarative Learning Checks', () => {
  it('rejects restoring an approved production edit to HEAD while leaving other edits intact', () => {
    const a = { path: 'src/a.ts', patch: '+fixA' };
    const b = { path: 'src/b.ts', patch: '+fixB' };
    const approved = snapshotDiffHashes([a, b]);
    const tested = [{ path: 'src/a.test.ts', patch: '+expect(a).toBe(true)' }, b];
    const mutations = changedDiffPaths(approved, snapshotDiffHashes(tested))
      .filter((path) => !isTestFilePath(path));
    expect(mutations).toEqual([a.path]);
    const result = evaluateGate2Invariants({
      diffFiles: tested,
      touchedPaths: tested.map((file) => file.path),
      coChangePairs: [],
      forbiddenPatterns: [],
      needsVisibleUiGuard: false,
      productionUiFiles: [],
      testerMutatedProdFiles: mutations,
      isTestFn: isTestFilePath,
      enableProtectTests: true,
    });
    expect(result.passed).toBe(false);
    expect(result.violations.join(' ')).toContain(a.path);
    expect(changedDiffPaths(approved, snapshotDiffHashes([b, a]))).toEqual([]);
    expect(changedDiffPaths(approved, snapshotDiffHashes([
      { ...a, patch: '+changed' }, b, { path: 'src/c.ts', patch: '+new' },
    ]))).toEqual([a.path, 'src/c.ts']);
  });

  it('blocks deleting an existing test file, adding .skip/.only/t.Skip, or net-removing assertions while allowing additive tests', () => {
    // 1. Newly added test file must NEVER be flagged
    const addedNewTest = evaluateTestTamperGuard(
      [
        {
          path: 'apps/cloud/test/new-feature.test.ts',
          status: 'added',
          additions: 15,
          deletions: 0,
          patch: '--- /dev/null\n+++ b/apps/cloud/test/new-feature.test.ts\n+it("works", () => { expect(1).toBe(1); });',
        },
      ],
      isTestFilePath,
    );
    expect(addedNewTest).toEqual([]);

    // 2. Modified existing test file with net-added assertions passes cleanly
    const additiveEdit = evaluateTestTamperGuard(
      [
        {
          path: 'apps/cloud/test/existing.test.ts',
          status: 'modified',
          additions: 5,
          deletions: 1,
          patch: [
            '-  expect(oldVal).toBe(1);',
            '+  expect(newVal).toBe(1);',
            '+  expect(edgeCase).toBe(true);',
          ].join('\n'),
        },
      ],
      isTestFilePath,
    );
    expect(additiveEdit).toEqual([]);

    // 3. Deleting an existing test file -> flagged
    const deletedExisting = evaluateTestTamperGuard(
      [
        {
          path: 'host/internal/policy/policy_test.go',
          status: 'deleted',
          additions: 0,
          deletions: 40,
          patch: '--- a/host/internal/policy/policy_test.go\n+++ /dev/null\n-func TestPolicy(t *testing.T) {}',
        },
      ],
      isTestFilePath,
    );
    expect(deletedExisting).toHaveLength(1);
    expect(deletedExisting[0]?.kind).toBe('deleted_test_file');

    // 4. Adding it.skip / t.Skip -> flagged
    const addedSkip = evaluateTestTamperGuard(
      [
        {
          path: 'apps/web/src/features/workbench/Composer.test.tsx',
          status: 'modified',
          additions: 2,
          deletions: 1,
          patch: '-it("handles IME", () => {\n+it.skip("handles IME", () => {',
        },
      ],
      isTestFilePath,
    );
    expect(addedSkip.some((v) => v.kind === 'added_test_skip')).toBe(true);

    // 5. Net removing assertions from existing test -> flagged
    const netRemoved = evaluateTestTamperGuard(
      [
        {
          path: 'apps/cloud/test/queue-revision-sync.test.ts',
          status: 'modified',
          additions: 1,
          deletions: 3,
          patch: [
            '-  expect(res.queueRevision).toBe(4);',
            '-  expect(res.items).toHaveLength(2);',
            '+  expect(res.ok).toBe(true);',
          ].join('\n'),
        },
      ],
      isTestFilePath,
    );
    expect(netRemoved).toHaveLength(1);
    expect(netRemoved[0]?.kind).toBe('net_assertions_removed');
    expect(netRemoved[0]?.removedAssertions).toBe(2);
    expect(netRemoved[0]?.addedAssertions).toBe(1);
  });

  it('rejects ReDoS nested quantifiers and oversized regex patterns safely', () => {
    expect(isSafeRegexPattern('(a+)+$').ok).toBe(false);
    expect(isSafeRegexPattern('a'.repeat(245)).ok).toBe(false);
    expect(isSafeRegexPattern('[unclosed').ok).toBe(false);
    expect(isSafeRegexPattern('from\\s+[\'"]node:fs[\'"]').ok).toBe(true);
  });

  it('executes applied learning_items declarativeCheckJson (forbidden_regex, co_change, required_pattern) while ignoring proposed/archived and invalid regexes', () => {
    const diffFiles = [
      {
        path: 'apps/cloud/src/tasks/foo.ts',
        status: 'modified',
        patch: '+import fs from "node:fs";\n+if (text.startsWith("[SUBTASK_EVENT]")) return;',
      },
      {
        path: 'host/cmd/cc-host/main.go',
        status: 'modified',
        patch: '+const HostVersion = "0.4.35"',
      },
    ];
    const touchedPaths = diffFiles.map((d) => d.path);

    const res = evaluateDeclarativeLearningChecks(diffFiles, touchedPaths, [
      {
        id: 'lrn_1',
        slug: 'no-node-fs',
        title: 'Cloud 禁 node:fs',
        status: 'applied',
        declarativeCheckJson: {
          kind: 'forbidden_regex',
          pathPrefix: 'apps/cloud/src/',
          regex: `from\\s+["']node:fs["']`,
          reason: 'Cloud 控制面严禁直读宿主机文件系统',
        },
      },
      {
        id: 'lrn_2',
        slug: 'host-version-parity',
        title: 'HostVersion 联动',
        status: 'applied',
        declarativeCheckJson: {
          kind: 'co_change',
          trigger: 'host/cmd/cc-host/main.go',
          requiredAny: ['apps/web/src/features/settings/SettingsPage.tsx'],
          reason: '同步更新 LATEST_HOST_VERSION',
        },
      },
      {
        id: 'lrn_3',
        slug: 'proposed-ignored',
        title: '未审批不生效',
        status: 'proposed',
        declarativeCheckJson: {
          kind: 'forbidden_regex',
          pathPrefix: 'apps/cloud/src/',
          regex: 'return',
          reason: 'proposed 不应参与拦截',
        },
      },
      {
        id: 'lrn_4',
        slug: 'bad-redos-rule',
        title: '非法回溯正则',
        status: 'applied',
        declarativeCheckJson: {
          kind: 'forbidden_regex',
          pathPrefix: 'apps/cloud/src/',
          regex: '(a+)+$',
          reason: 'ReDoS 应被安全跳过',
        },
      },
    ]);

    expect(res.checkedCount).toBe(2);
    expect(res.violations).toHaveLength(2);
    expect(res.violations[0]).toContain('no-node-fs');
    expect(res.violations[1]).toContain('host-version-parity');
    expect(res.skippedInvalidChecks).toHaveLength(1);
    expect(res.skippedInvalidChecks[0]?.slug).toBe('bad-redos-rule');
  });

  it('enforces CC_AGENT_DEFAULT_FORBIDDEN_PATTERNS and protect-tests together inside evaluateGate2Invariants', () => {
    const res = evaluateGate2Invariants({
      diffFiles: [
        {
          path: 'apps/web/src/features/workbench/BadTooltip.tsx',
          status: 'modified',
          patch: '+<button data-tip="提示" title="冲突原生提示">OK</button>',
        },
        {
          path: 'apps/cloud/src/learning/pipeline.ts',
          status: 'modified',
          patch: '+if (s.startsWith("[SUBTASK_EVENT]")) return true;',
        },
        {
          path: 'apps/cloud/src/learning/leak.ts',
          status: 'modified',
          patch: '+if (s.startsWith("[SUBTASK_EVENT]")) return true;',
        },
      ],
      touchedPaths: [
        'apps/web/src/features/workbench/BadTooltip.tsx',
        'apps/cloud/src/learning/pipeline.ts',
        'apps/cloud/src/learning/leak.ts',
      ],
      coChangePairs: [],
      forbiddenPatterns: CC_AGENT_DEFAULT_FORBIDDEN_PATTERNS,
      needsVisibleUiGuard: true,
      productionUiFiles: ['apps/web/src/features/workbench/BadTooltip.tsx'],
      isTestFn: isTestFilePath,
    });

    expect(res.passed).toBe(false);
    // pipeline.ts is explicitly exempted by excludePathPrefix; BadTooltip.tsx and learning/leak.ts are caught!
    expect(res.violations).toHaveLength(2);
    expect(res.violations.some((v) => v.includes('(apps/web/src/features/workbench/BadTooltip.tsx)'))).toBe(true);
    expect(res.violations.some((v) => v.includes('(apps/cloud/src/learning/leak.ts)'))).toBe(true);
    expect(res.violations.some((v) => v.includes('(apps/cloud/src/learning/pipeline.ts)'))).toBe(false);
  });
});
