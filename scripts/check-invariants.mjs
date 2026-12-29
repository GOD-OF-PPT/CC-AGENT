#!/usr/bin/env node
/**
 * CC-AGENT Static Engineering Invariants Checker (`pnpm lint:invariants`)
 * Enforces high-signal repository invariants promoted from prose into deterministic code (< 2s).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const violations = [];
const passedChecks = [];

function walkFiles(dir, exts) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name === '.git') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (ent.isFile() && exts.some((e) => ent.name.endsWith(e))) {
      out.push(full);
    }
  }
  return out;
}

function rel(p) {
  return path.relative(ROOT, p).replace(/\\/g, '/');
}

// 1. FR-SEC-06: Cloud domain modules must not import node:fs to access host repositories
{
  const allowFs = new Set([
    'apps/cloud/src/app.ts',
    'apps/cloud/src/db/index.ts',
    'apps/cloud/src/server.ts',
  ]);
  const files = walkFiles(path.join(ROOT, 'apps/cloud/src'), ['.ts']);
  let hits = 0;
  for (const f of files) {
    const r = rel(f);
    if (allowFs.has(r)) continue;
    const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (/(?:from\s+['"]node:fs['"]|require\s*\(\s*['"]node:fs['"]\s*\))/.test(line)) {
        hits++;
        violations.push(`[INV-1 FR-SEC-06] ${r}:${idx + 1} imports node:fs outside allowed runtime shell files`);
      }
    });
  }
  if (hits === 0) passedChecks.push('INV-1 Cloud/Host node:fs boundary');
}

// 2. Postgres JSONB sanitization: patchPgQueryable must sanitize cfg.values and args[1] independently (never else if)
{
  const dbPath = path.join(ROOT, 'apps/cloud/src/db/index.ts');
  const dbText = fs.readFileSync(dbPath, 'utf8');
  const match = dbText.match(/function patchPgQueryable[\s\S]{0,2000}/);
  if (!match) {
    violations.push('[INV-2 JSONB] apps/cloud/src/db/index.ts missing patchPgQueryable');
  } else if (/else\s+if\s*\([^)]*args\[1\]/.test(match[0])) {
    violations.push('[INV-2 JSONB] patchPgQueryable uses `else if` on args[1]; must sanitize cfg.values and args[1] independently');
  } else {
    passedChecks.push('INV-2 patchPgQueryable dual-arg JSONB sanitization');
  }
}

// 3. Learning signal noise boundary: no ad-hoc wakeup prefix startsWith inside apps/cloud/src/learning/ outside pipeline.ts
{
  const allowWakeup = new Set([
    'apps/cloud/src/learning/pipeline.ts',
    'apps/cloud/src/learning/gateInvariants.ts',
  ]);
  const files = walkFiles(path.join(ROOT, 'apps/cloud/src/learning'), ['.ts']);
  let hits = 0;
  for (const f of files) {
    const r = rel(f);
    if (allowWakeup.has(r)) continue;
    const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (/\.startsWith\s*\(\s*['"](?:\[SUBTASK_EVENT\]|\[云端|【CC-AGENT 定时)/.test(line)) {
        hits++;
        violations.push(`[INV-3 Noise-Boundary] ${r}:${idx + 1} hardcodes wakeup prefix outside learning/pipeline.ts`);
      }
    });
  }
  if (hits === 0) passedChecks.push('INV-3 Learning signal noise single entrypoint');
}

// 4. Modal scrollbar-gutter hygiene: never put scrollbar-gutter: stable on overflow: hidden CSS rules
{
  const cssFiles = walkFiles(path.join(ROOT, 'apps/web/src/styles'), ['.css']);
  let hits = 0;
  for (const f of cssFiles) {
    const r = rel(f);
    const css = fs.readFileSync(f, 'utf8');
    const ruleRe = /([^{}]+)\{([^{}]+)\}/g;
    let m;
    while ((m = ruleRe.exec(css)) !== null) {
      const sel = m[1].trim();
      const body = m[2];
      if (/scrollbar-gutter\s*:\s*stable/i.test(body) && /overflow\s*:\s*hidden/i.test(body)) {
        hits++;
        violations.push(`[INV-4 Modal-Gutter] ${r} selector "${sel.slice(0, 60)}" combines scrollbar-gutter: stable with overflow: hidden`);
      }
    }
  }
  if (hits === 0) passedChecks.push('INV-4 Modal scrollbar-gutter hygiene');
}

// 5. Tooltip exclusivity: same JSX element must never combine data-tip= and title=
{
  const tsxFiles = walkFiles(path.join(ROOT, 'apps/web/src'), ['.tsx']).filter(
    (f) => !f.includes('.test.'),
  );
  let hits = 0;
  for (const f of tsxFiles) {
    const r = rel(f);
    const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (/data-tip=[^\n>]{1,120}\btitle=|\btitle=[^\n>]{1,120}data-tip=/.test(line)) {
        hits++;
        violations.push(`[INV-5 Tooltip-XOR] ${r}:${idx + 1} sets both data-tip and native title on one element`);
      }
    });
  }
  if (hits === 0) passedChecks.push('INV-5 Tooltip data-tip XOR title');
}

// 6. Root Map budget & Cross-Harness / HostVersion parity
{
  let inv6Ok = true;
  const agentsPath = path.join(ROOT, 'AGENTS.md');
  const claudePath = path.join(ROOT, 'CLAUDE.md');
  const geminiPath = path.join(ROOT, 'GEMINI.md');
  const agentsRaw = fs.readFileSync(agentsPath);
  const agentsText = agentsRaw.toString('utf8');
  const agentsLines = agentsText.split(/\r?\n/).length;
  if (agentsLines > 80 || agentsRaw.byteLength > 3200) {
    inv6Ok = false;
    violations.push(
      `[INV-6 Map-Budget] AGENTS.md exceeds budget (${agentsLines} lines, ${agentsRaw.byteLength} bytes; max 80 lines / 3200 bytes)`,
    );
  }
  const claudeText = fs.readFileSync(claudePath, 'utf8');
  if (!claudeText.includes(agentsText.trim())) {
    inv6Ok = false;
    violations.push('[INV-6 Map-Sync] CLAUDE.md is out of sync with AGENTS.md');
  }
  const geminiRaw = fs.readFileSync(geminiPath);
  const geminiText = geminiRaw.toString('utf8');
  if (geminiRaw.byteLength > 350 || !geminiText.includes('AGENTS.md')) {
    inv6Ok = false;
    violations.push(
      `[INV-6 Map-Pointer] GEMINI.md must stay a compact <= 350B pointer referencing AGENTS.md (actual: ${geminiRaw.byteLength}B)`,
    );
  }

  const hostMain = fs.readFileSync(path.join(ROOT, 'host/cmd/cc-host/main.go'), 'utf8');
  const webSettings = fs.readFileSync(
    path.join(ROOT, 'apps/web/src/features/settings/SettingsPage.tsx'),
    'utf8',
  );
  const hostVer = hostMain.match(/const HostVersion = "([^"]+)"/)?.[1];
  const webVer = webSettings.match(/const LATEST_HOST_VERSION = '([^']+)'/)?.[1];
  if (!hostVer || !webVer || hostVer !== webVer) {
    inv6Ok = false;
    violations.push(
      `[INV-6 HostVersion-Parity] HostVersion (${hostVer ?? 'missing'}) != LATEST_HOST_VERSION (${webVer ?? 'missing'})`,
    );
  }
  if (inv6Ok) {
    passedChecks.push(
      `INV-6 Map budget (${agentsLines}L/${agentsRaw.byteLength}B), GEMINI pointer (${geminiRaw.byteLength}B), HostVersion v${hostVer}`,
    );
  }
}

// 7. Design Language v0 Visual Compliance Ratchet (docs/design/compliant-files.json)
{
  const listPath = path.join(ROOT, 'docs/design/compliant-files.json');
  if (fs.existsSync(listPath)) {
    let inv7Ok = true;
    const cfg = JSON.parse(fs.readFileSync(listPath, 'utf8'));
    const allowedFs = new Set(Array.isArray(cfg.allowedFontSizesPx) ? cfg.allowedFontSizesPx : []);
    const entries = Array.isArray(cfg.files) ? cfg.files : [];

    for (const entry of entries) {
      const relPath = typeof entry === 'string' ? entry : entry.path;
      const maxImportant = typeof entry === 'object' && typeof entry.maxImportant === 'number' ? entry.maxImportant : 0;
      const allowHex = new Set(typeof entry === 'object' && Array.isArray(entry.allowHex) ? entry.allowHex.map((h) => h.toLowerCase()) : []);
      const full = path.join(ROOT, relPath);
      if (!fs.existsSync(full)) {
        inv7Ok = false;
        violations.push(`[INV-7 Visual-Compliance] Missing registered compliant file: ${relPath}`);
        continue;
      }

      const raw = fs.readFileSync(full, 'utf8');
      const strippedBlockComments = raw.replace(/\/\*[\s\S]*?\*\//g, '');
      const lines = strippedBlockComments.split(/\r?\n/);

      let importantCount = 0;
      lines.forEach((line, idx) => {
        const cleanLine = line.replace(/\/\/.*$/, '');
        // Count !important in CSS files
        if (relPath.endsWith('.css')) {
          const impMatches = cleanLine.match(/!important\b/g);
          if (impMatches) importantCount += impMatches.length;
        }
        // Check raw #hex color literals (3, 4, 6, or 8 hex chars)
        const hexMatches = cleanLine.match(/#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/g);
        if (hexMatches) {
          for (const hx of hexMatches) {
            if (!allowHex.has(hx.toLowerCase())) {
              inv7Ok = false;
              violations.push(
                `[INV-7 Visual-Compliance] ${relPath}:${idx + 1} contains raw hex literal "${hx}" (use semantic CSS token instead)`,
              );
            }
          }
        }
        // Check inline fontSize numeric literals in TSX
        if (relPath.endsWith('.tsx')) {
          const fsMatch = cleanLine.match(/\bfontSize:\s*([0-9]+(?:\.[0-9]+)?)\b/);
          if (fsMatch) {
            const num = Number(fsMatch[1]);
            if (!allowedFs.has(num)) {
              inv7Ok = false;
              violations.push(
                `[INV-7 Visual-Compliance] ${relPath}:${idx + 1} uses off-scale inline fontSize: ${num} (use var(--fs-*) or Design Language v0 scale)`,
              );
            }
          }
        }
      });

      if (relPath.endsWith('.css') && importantCount > maxImportant) {
        inv7Ok = false;
        violations.push(
          `[INV-7 Visual-Compliance] ${relPath} has ${importantCount} !important rules (ratchet ceiling: ${maxImportant})`,
        );
      }
    }

    if (inv7Ok) {
      passedChecks.push(`INV-7 Visual compliance ratchet (${entries.length} protected file(s))`);
    }
  }
}

if (violations.length > 0) {
  console.error(`CC-AGENT invariant check FAILED (${violations.length} violation(s)):`);
  for (const v of violations) {
    console.error(`  ✗ ${v}`);
  }
  process.exit(1);
}

console.log(`CC-AGENT invariant check PASSED (${passedChecks.length}/${passedChecks.length}):`);
for (const ok of passedChecks) {
  console.log(`  ✓ ${ok}`);
}
