#!/usr/bin/env node
/**
 * Deterministic mock `gh` CLI for M2/M4 E2E tests (injected via CC_BIN_GH).
 * Uses CC_MOCK_GH_STATE (JSON file path) and CC_MOCK_GH_BARE_REPO (local bare git repo)
 * so repo clone, issue listing, PR creation, PR listing, and inline review comments
 * run 100% deterministically without touching github.com.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const args = process.argv.slice(2);
const stateFile = process.env.CC_MOCK_GH_STATE || '';
const bareRepo = process.env.CC_MOCK_GH_BARE_REPO || '';

function readState() {
  if (stateFile && fs.existsSync(stateFile)) {
    try {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch {
      // ignore
    }
  }
  return { prHeadBranch: 'agent/t-demo', prBaseBranch: 'main', prTitle: 'feat: demo PR' };
}

function writeState(next) {
  if (stateFile) {
    fs.writeFileSync(stateFile, JSON.stringify(next, null, 2));
  }
}

function getFlag(flag) {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return '';
}

const cmd = args[0];
const sub = args[1];

if (cmd === 'repo' && sub === 'list') {
  console.log(
    JSON.stringify([
      {
        name: 'm2-demo',
        nameWithOwner: 'owner/m2-demo',
        description: 'CC-AGENT M2 GitHub integration demo repo',
        url: 'https://github.com/owner/m2-demo',
        sshUrl: 'git@github.com:owner/m2-demo.git',
        defaultBranchRef: { name: 'main' },
        isPrivate: true,
        updatedAt: new Date().toISOString(),
      },
    ]),
  );
  process.exit(0);
}

if (cmd === 'repo' && sub === 'clone') {
  const targetDir = args[3];
  if (!bareRepo || !targetDir) {
    console.error('mock-gh: missing CC_MOCK_GH_BARE_REPO or targetDir');
    process.exit(1);
  }
  execFileSync('git', ['clone', bareRepo, targetDir], { stdio: 'inherit' });
  process.exit(0);
}

if (cmd === 'issue' && sub === 'list') {
  console.log(
    JSON.stringify([
      {
        number: 42,
        title: 'Add health check endpoint',
        body: 'Expose /healthz returning ok:true and version metadata.',
        url: 'https://github.com/owner/m2-demo/issues/42',
        state: 'OPEN',
        author: { login: 'gordon' },
        labels: [{ name: 'enhancement' }],
        comments: [{ author: { login: 'reviewer' }, body: 'Please include unit test coverage.' }],
        updatedAt: new Date().toISOString(),
      },
    ]),
  );
  process.exit(0);
}

if (cmd === 'pr' && sub === 'create') {
  const head = getFlag('--head') || 'agent/t-demo';
  const base = getFlag('--base') || 'main';
  const title = getFlag('--title') || 'feat: demo PR';
  writeState({ prHeadBranch: head, prBaseBranch: base, prTitle: title });
  console.log('https://github.com/owner/m2-demo/pull/7');
  process.exit(0);
}

if (cmd === 'pr' && sub === 'list') {
  const st = readState();
  console.log(
    JSON.stringify([
      {
        number: 7,
        title: st.prTitle,
        body: 'Automated PR body',
        url: 'https://github.com/owner/m2-demo/pull/7',
        headRefName: st.prHeadBranch,
        baseRefName: st.prBaseBranch,
        author: { login: 'gordon' },
        updatedAt: new Date().toISOString(),
      },
    ]),
  );
  process.exit(0);
}

if (cmd === 'pr' && sub === 'view') {
  const st = readState();
  console.log(
    JSON.stringify({
      number: 7,
      title: st.prTitle,
      url: 'https://github.com/owner/m2-demo/pull/7',
      headRefName: st.prHeadBranch,
      baseRefName: st.prBaseBranch,
      reviews: [
        {
          id: 'rev_1',
          author: { login: 'senior-dev' },
          body: 'Please also validate error status handling.',
          submittedAt: new Date().toISOString(),
        },
      ],
      comments: [
        {
          id: 'cmt_1',
          author: { login: 'gordon' },
          body: 'Looks almost ready once review comments are resolved.',
          createdAt: new Date().toISOString(),
        },
      ],
    }),
  );
  process.exit(0);
}

if (cmd === 'api' && typeof sub === 'string' && sub.includes('/pulls/7/comments')) {
  console.log(
    JSON.stringify([
      {
        id: 101,
        path: 'codex_output.txt',
        line: 1,
        body: 'Ensure healthz response includes timestamp field.',
        created_at: new Date().toISOString(),
        user: { login: 'senior-dev' },
      },
    ]),
  );
  process.exit(0);
}

console.error(`mock-gh: unsupported args: ${args.join(' ')}`);
process.exit(1);
