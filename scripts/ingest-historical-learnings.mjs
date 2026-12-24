#!/usr/bin/env node
/**
 * Historical Development Dialogue & Git Commit Corpus Extractor for CC-AGENT's
 * 4-Stage Cleaning -> Correlation -> Distillation Pipeline.
 *
 * Scans local CLI conversation histories across Antigravity, Claude Code, and Codex
 * plus CC-AGENT repository git commit metadata, strips huge binary/tool payloads,
 * and outputs a structured corpus JSON ready for `/api/learnings/pipeline/ingest-corpus`
 * or direct ingestion via `LearningAndEvolutionService.ingestDialogueCorpus`.
 *
 * Usage:
 *   node scripts/ingest-historical-learnings.mjs --out /tmp/corpus.json
 *   node scripts/ingest-historical-learnings.mjs --dry-run
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = os.homedir();
const repoRoot = path.resolve(process.cwd());

function walkFiles(dir, matchFn, maxDepth = 4, out = []) {
  if (maxDepth < 0 || !fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      walkFiles(full, matchFn, maxDepth - 1, out);
    } else if (e.isFile() && matchFn(full)) {
      out.push(full);
    }
  }
  return out;
}

function inferProjectNameFromText(text) {
  const low = text.toLowerCase();
  if (low.includes('cc-agent') || low.includes('cc.seasun-ai.com') || low.includes('cc-host')) {
    return 'CC-AGENT';
  }
  if (low.includes('brain-gateway') || low.includes('jx3-brain') || low.includes('jx3hd')) {
    return 'brain-gateway';
  }
  if (low.includes('tuilan') || low.includes('推栏')) {
    return 'tuilan-code-recall-poc';
  }
  if (low.includes('theccagent')) {
    return 'theccagent';
  }
  if (low.includes('cc-agent-rs')) {
    return 'cc-agent-rs';
  }
  return 'Personal-Workspace';
}

function collectAntigravityTurns() {
  const brainDir = path.join(home, '.gemini', 'antigravity', 'brain');
  const files = walkFiles(
    brainDir,
    (f) => f.endsWith(path.join('.system_generated', 'logs', 'transcript.jsonl')),
    4,
  );
  const turns = [];

  for (const file of files) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const convId = path.basename(path.dirname(path.dirname(path.dirname(file))));
    const projName = inferProjectNameFromText(raw.slice(0, 120_000));
    const lines = raw.split(/\r?\n/);

    for (const line of lines) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const content = typeof rec.content === 'string' ? rec.content : '';
      const ts = typeof rec.created_at === 'string' ? rec.created_at : undefined;
      if (content.includes('<USER_REQUEST>')) {
        const m = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
        const txt = (m?.[1] ?? '').trim();
        if (txt && txt.length > 1) {
          turns.push({
            role: 'user',
            text: txt.slice(0, 6000),
            timestamp: ts,
            sessionId: `agy:${convId.slice(0, 12)}`,
            projectName: projName,
            harness: 'antigravity',
          });
        }
      } else if (rec.source === 'MODEL' && rec.type === 'TEXT' && content.trim()) {
        turns.push({
          role: 'assistant',
          text: content.trim().slice(0, 600),
          timestamp: ts,
          sessionId: `agy:${convId.slice(0, 12)}`,
          projectName: projName,
          harness: 'antigravity',
        });
      }
    }
  }
  return turns;
}

function collectClaudeAndCodexTurns() {
  const turns = [];
  const claudeRoot = path.join(home, '.claude', 'projects');
  const claudeFiles = walkFiles(claudeRoot, (f) => f.endsWith('.jsonl'), 3).slice(-40);
  for (const file of claudeFiles) {
    let raw;
    try {
      const stat = fs.statSync(file);
      if (stat.size > 12 * 1024 * 1024) continue;
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const baseDir = path.basename(path.dirname(file));
    const projName = inferProjectNameFromText(`${baseDir} ${raw.slice(0, 8192)}`);
    const sid = `claude:${path.basename(file, '.jsonl').slice(0, 12)}`;
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec.isSidechain || rec.isMeta) continue;
      const msg = rec.message;
      if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) continue;
      let text = '';
      if (typeof msg.content === 'string') {
        text = msg.content;
      } else if (Array.isArray(msg.content)) {
        text = msg.content
          .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text)
          .join('\n');
      }
      text = text.trim();
      if (!text) continue;
      turns.push({
        role: msg.role,
        text: text.slice(0, msg.role === 'user' ? 4000 : 500),
        timestamp: typeof rec.timestamp === 'string' ? rec.timestamp : undefined,
        sessionId: sid,
        projectName: projName,
        harness: 'claude',
      });
    }
  }

  const codexRoot = path.join(home, '.codex', 'sessions');
  const codexFiles = walkFiles(codexRoot, (f) => f.endsWith('.jsonl'), 5).slice(-60);
  for (const file of codexFiles) {
    let raw;
    try {
      const stat = fs.statSync(file);
      if (stat.size > 16 * 1024 * 1024) continue;
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const projName = inferProjectNameFromText(raw.slice(0, 16_384));
    const sid = `codex:${path.basename(file, '.jsonl').slice(-16)}`;
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const p = rec.payload ?? {};
      if (rec.type === 'event_msg' && p.type === 'user_message' && typeof p.message === 'string') {
        const txt = p.message.trim();
        if (txt) {
          turns.push({
            role: 'user',
            text: txt.slice(0, 4000),
            timestamp: typeof rec.timestamp === 'string' ? rec.timestamp : undefined,
            sessionId: sid,
            projectName: projName,
            harness: 'codex',
          });
        }
      } else if (
        rec.type === 'event_msg' &&
        p.type === 'agent_message' &&
        typeof p.message === 'string'
      ) {
        const txt = p.message.trim();
        if (txt) {
          turns.push({
            role: 'assistant',
            text: txt.slice(0, 500),
            timestamp: typeof rec.timestamp === 'string' ? rec.timestamp : undefined,
            sessionId: sid,
            projectName: projName,
            harness: 'codex',
          });
        }
      }
    }
  }

  return turns;
}

function collectCcAgentGitCommits() {
  try {
    const out = execFileSync(
      'git',
      ['log', '-n', '260', '--date=iso-strict', '--name-only', '--format====COMMIT===%H|%aI|%s'],
      { cwd: repoRoot, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
    );
    const commits = [];
    let current = null;
    for (const line of out.split(/\r?\n/)) {
      if (line.startsWith('===COMMIT===')) {
        if (current) commits.push(current);
        const [sha, dateIso, ...rest] = line.slice('===COMMIT==='.length).split('|');
        current = {
          sha: (sha || '').trim(),
          dateIso: (dateIso || '').trim(),
          subject: rest.join('|').trim(),
          files: [],
        };
      } else if (current && line.trim()) {
        if (current.files.length < 30) current.files.push(line.trim());
      }
    }
    if (current) commits.push(current);
    return commits;
  } catch {
    return [];
  }
}

async function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
  const dryRun = args.includes('--dry-run');

  const agyTurns = collectAntigravityTurns();
  const cliTurns = collectClaudeAndCodexTurns();
  const turns = [...agyTurns, ...cliTurns];
  const commits = collectCcAgentGitCommits();

  const summary = {
    extractedAt: new Date().toISOString(),
    counts: {
      antigravityTurns: agyTurns.length,
      claudeAndCodexTurns: cliTurns.length,
      totalTurns: turns.length,
      ccAgentCommits: commits.length,
    },
  };

  if (dryRun) {
    const { runDialogueCleaningAndDistillation } = await import(
      path.join(repoRoot, 'apps', 'cloud', 'dist', 'learning', 'pipeline.js')
    );
    const res = runDialogueCleaningAndDistillation(turns, {
      sourceKind: 'local_corpus',
      commits,
    });
    console.log(
      JSON.stringify(
        {
          ...summary,
          pipelineStats: res.stats,
          topClusters: res.clusterUpdates.slice(0, 20).map((c) => ({
            scope: c.scope,
            category: c.category,
            slug: c.slug,
            hitCount: c.hitCount,
            crossProjectCount: c.crossProjectCount,
            commits: c.correlatedCommitShas.slice(0, 3),
          })),
          novelArcCount: res.novelArcs.length,
        },
        null,
        2,
      ),
    );
    return;
  }

  const payload = {
    sourceKind: 'local_corpus',
    turns,
    commits,
    summary,
  };

  if (outPath) {
    fs.writeFileSync(outPath, JSON.stringify(payload), 'utf8');
    console.log(`Wrote historical corpus (${turns.length} turns, ${commits.length} commits) to ${outPath}`);
  } else {
    process.stdout.write(JSON.stringify(payload));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
