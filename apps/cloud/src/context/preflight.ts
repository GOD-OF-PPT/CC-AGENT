import {
  createWSFrame,
  type CapabilitiesInspectCommand,
  type CapabilitiesReportPayload,
  type HarnessKind,
  type MCPServerCapabilityEntry,
  type PluginCapabilityEntry,
  type RuleFileEntry,
  type SkillCapabilityEntry,
  type WorkspaceSnapshotCommand,
  type WorkspaceSnapshotPayload,
} from '@cc-agent/protocol';
import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
import type { AppDb } from '../db/index.js';
import {
  hostSkillsCatalog,
  modelCatalogs,
  modelChannels,
  quotaStates,
  sessions,
  tasks,
  type WorkspaceSnapshotState,
} from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import type { DynamicHandoffEventInput } from './service.js';

export interface ActiveSessionDependencies {
  usedMcpServers: string[];
  usedSkills: string[];
}

export interface SwitchPreflightWarning {
  kind:
    | 'non_portable_mcp'
    | 'missing_mcp_env'
    | 'non_portable_plugin'
    | 'legacy_host'
    | 'directory_occupied'
    | 'missing_image_capability';
  name: string;
  message: string;
}

export interface SwitchConflictingTaskInfo {
  taskId: string;
  title: string;
  harness: string;
}

export interface SwitchRecommendedAlternative {
  harness: HarnessKind;
  model: string;
  effort: string;
  remainingPercent: number | null;
  warningCount: number;
  autoBridgeCount: number;
  compatible: boolean;
}

export interface SwitchPreflightResult {
  status: 'compatible' | 'needs_confirmation' | 'blocked';
  blockReason?: string;
  sourceHarness: string;
  targetHarness: HarnessKind;
  hostSupportsBridge: boolean;
  detectedDependencies: ActiveSessionDependencies;
  autoBridgeMcps: string[];
  autoBridgeSkills: string[];
  ruleFilesToAnchor: string[];
  warnings: SwitchPreflightWarning[];
  conflictingTasks?: SwitchConflictingTaskInfo[];
  recommendedAlternatives: SwitchRecommendedAlternative[];
  willResumeNativeThread?: boolean;
}

export interface WorkspaceDeltaSummary {
  headChanged: boolean;
  oldHeadSha: string;
  newHeadSha: string;
  modified: string[];
  added: string[];
  deleted: string[];
  hasChanges: boolean;
}

const EFFORT_RANK: Record<string, number> = {
  off: 0,
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  med: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

const HARNESS_INTERNAL_BUILTIN_SKILL_SLUGS = new Set([
  'agy-customizations',
  'antigravity-guide',
  'antigravity_guide',
  'automation',
  'conversations',
  'document_deliverables',
  'generative_ui',
  'mcp-app-development',
  'migrate-agent-settings',
  'migrate-workflows',
  'permissioned-github',
  'plugin',
  'run-workflow',
  'swarm',
  'swarm_monitor',
  'swarm_narrator',
  'swarm_pane',
  'theme',
  'ui-plugin-navigation',
]);

export function isHarnessInternalBuiltinSkillSlug(slug: string | null | undefined): boolean {
  const norm = (slug ?? '').trim().toLowerCase();
  if (!norm) return false;
  return HARNESS_INTERNAL_BUILTIN_SKILL_SLUGS.has(norm);
}

export function isHarnessInternalBuiltinSkill(entry: Pick<SkillCapabilityEntry, 'slug' | 'filePath'>): boolean {
  if (isHarnessInternalBuiltinSkillSlug(entry.slug)) return true;
  const p = (entry.filePath ?? '').trim();
  if (p && /[/\\]antigravity[/\\]builtin[/\\]skills[/\\]/i.test(p)) return true;
  return false;
}

function normalizeEffortToken(raw: string | undefined | null): string {
  const t = (raw ?? '').trim().toLowerCase();
  if (!t) return '';
  if (t === 'med') return 'medium';
  return t;
}

/**
 * Semantically clamps a requested reasoning effort (e.g. `xhigh`, `minimal`) to the nearest
 * effort tier supported by the target model, preventing CLI launch errors when switching across
 * harnesses with mismatched effort scales.
 */
export function clampEffortForModel(
  requestedEffort: string | undefined | null,
  supportedEfforts: string[] | undefined | null,
  fallbackDefault?: string,
): string {
  const reqNorm = normalizeEffortToken(requestedEffort);
  const defNorm = normalizeEffortToken(fallbackDefault) || 'high';
  const cleanSupported = Array.isArray(supportedEfforts)
    ? supportedEfforts.map((e) => String(e).trim()).filter(Boolean)
    : [];

  if (cleanSupported.length === 0) {
    return reqNorm || defNorm;
  }

  const target = reqNorm || defNorm;
  const exact = cleanSupported.find((e) => normalizeEffortToken(e) === target);
  if (exact) return exact;

  const targetRank = EFFORT_RANK[target];
  if (targetRank === undefined) {
    const defMatch = cleanSupported.find((e) => normalizeEffortToken(e) === defNorm);
    return defMatch ?? cleanSupported[0]!;
  }

  let best = cleanSupported[0]!;
  let bestDist = Number.POSITIVE_INFINITY;
  let bestRank = EFFORT_RANK[normalizeEffortToken(best)] ?? 3;

  for (const cand of cleanSupported) {
    const candRank = EFFORT_RANK[normalizeEffortToken(cand)];
    if (candRank === undefined) continue;
    const dist = Math.abs(candRank - targetRank);
    // On tie, prefer the higher tier (e.g. `xhigh` -> `max` over `high` when `['low','medium','high','max']`)
    // except when the user explicitly asked for `off`/`none` (prefer the lowest available tier).
    const preferCand =
      dist < bestDist ||
      (dist === bestDist && (targetRank === 0 ? candRank < bestRank : candRank > bestRank));
    if (preferCand) {
      best = cand;
      bestDist = dist;
      bestRank = candRank;
    }
  }

  return best;
}

const BUILTIN_SLASH_COMMANDS = new Set([
  'plan',
  'review',
  'test',
  'compact',
  'clear',
  'init',
  'help',
  'goal',
  'model',
  'status',
  'diff',
  'commit',
  'swarm',
  'schedule',
  'browser',
  'learn',
  'feedback',
]);

function isInternalCCAgentServer(name: string): boolean {
  const low = name.trim().toLowerCase();
  return !low || low === 'cc_agent' || low === 'cc-agent';
}

function extractMcpServerFromToolName(toolName: string): string | null {
  const trimmed = toolName.trim();
  if (!trimmed) return null;

  // Format 1: mcp__<server>__<tool>
  let m = trimmed.match(/^mcp__([A-Za-z0-9._-]+)__/i);
  if (m && !isInternalCCAgentServer(m[1])) return m[1];

  // Format 2: [MCP] <server>:<tool> or [mcp] <server>/<tool>
  m = trimmed.match(/^\[mcp\]\s+([A-Za-z0-9._-]+)\s*[:/]/i);
  if (m && !isInternalCCAgentServer(m[1])) return m[1];

  // Format 3: <server>___<tool>
  m = trimmed.match(/^([A-Za-z0-9._-]+)___[A-Za-z0-9._-]+$/);
  if (m && !isInternalCCAgentServer(m[1])) return m[1];

  return null;
}

function extractSkillsFromText(text: string, out: Set<string>): void {
  if (!text) return;

  // Match explicit SKILL.md paths like `.../skills/<slug>/SKILL.md`
  const pathRe = /[/\\]skills[/\\]([A-Za-z0-9][A-Za-z0-9._-]{1,64})[/\\]SKILL\.md/gi;
  for (const m of text.matchAll(pathRe)) {
    const slug = m[1]?.trim().toLowerCase();
    if (slug && !BUILTIN_SLASH_COMMANDS.has(slug)) out.add(slug);
  }

  // Match `$skill-name` (Codex syntax) or leading `/skill-name` trigger
  const dollarRe = /(?:^|[\s(])\$([a-z][a-z0-9_-]{2,63})\b/g;
  for (const m of text.matchAll(dollarRe)) {
    const slug = m[1]?.trim().toLowerCase();
    if (slug && !BUILTIN_SLASH_COMMANDS.has(slug)) out.add(slug);
  }

  const slashRe = /(?:^|\n)\s*\/([a-z][a-z0-9_-]{2,63})(?:\s|$)/g;
  for (const m of text.matchAll(slashRe)) {
    const slug = m[1]?.trim().toLowerCase();
    if (slug && !BUILTIN_SLASH_COMMANDS.has(slug)) out.add(slug);
  }
}

/**
 * Extracts active MCP servers and custom skills actually invoked or referenced in a task's history
 * (combining pre-takeover imported messages and live host_events).
 */
export function extractActiveSessionDependencies(
  events: DynamicHandoffEventInput[],
  importedEvents: DynamicHandoffEventInput[] = [],
): ActiveSessionDependencies {
  const mcpSet = new Map<string, string>(); // lower -> canonical
  const skillSet = new Set<string>();

  const recordMcp = (raw?: unknown) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || isInternalCCAgentServer(trimmed)) return;
    const key = trimmed.toLowerCase();
    if (!mcpSet.has(key)) mcpSet.set(key, trimmed);
  };

  for (const ev of [...importedEvents, ...events]) {
    if (ev.eventType === 'reasoning') continue;
    const p = (ev.payloadJson && typeof ev.payloadJson === 'object' ? ev.payloadJson : {}) as Record<string, unknown>;

    if (ev.eventType === 'message') {
      const text = typeof p.text === 'string' ? p.text : '';
      if (p.role === 'user') {
        extractSkillsFromText(text, skillSet);
        if (Array.isArray(p.chips)) {
          for (const ch of p.chips) {
            if (!ch || typeof ch !== 'object') continue;
            const c = ch as Record<string, unknown>;
            if (c.kind === 'skill' && typeof c.label === 'string') {
              const slug = c.label.replace(/^[/\$]+/, '').trim().toLowerCase();
              if (slug && !BUILTIN_SLASH_COMMANDS.has(slug)) skillSet.add(slug);
            }
          }
        }
      } else {
        // Check assistant text only for explicit SKILL.md paths
        const pathRe = /[/\\]skills[/\\]([A-Za-z0-9][A-Za-z0-9._-]{1,64})[/\\]SKILL\.md/gi;
        for (const m of text.matchAll(pathRe)) {
          const slug = m[1]?.trim().toLowerCase();
          if (slug && !BUILTIN_SLASH_COMMANDS.has(slug)) skillSet.add(slug);
        }
      }
    } else if (ev.eventType === 'tool_call' || ev.eventType === 'tool_result' || ev.eventType === 'approval_request') {
      for (const field of ['toolName', 'summary', 'title']) {
        const val = p[field];
        if (typeof val === 'string') {
          const srv = extractMcpServerFromToolName(val);
          if (srv) recordMcp(srv);
        }
      }
      recordMcp(p.serverName);
      recordMcp(p.server);

      for (const pathField of ['filePath', 'path', 'targetPath', 'summary', 'commandText']) {
        const val = p[pathField];
        if (typeof val === 'string') {
          const pathRe = /[/\\]skills[/\\]([A-Za-z0-9][A-Za-z0-9._-]{1,64})[/\\]SKILL\.md/gi;
          for (const m of val.matchAll(pathRe)) {
            const slug = m[1]?.trim().toLowerCase();
            if (slug && !BUILTIN_SLASH_COMMANDS.has(slug)) skillSet.add(slug);
          }
        }
      }
    }
  }

  return {
    usedMcpServers: [...mcpSet.values()].sort((a, b) => a.localeCompare(b)),
    usedSkills: [...skillSet.values()].sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * Computes exact file modifications/additions/deletions between two point-in-time workspace snapshots
 * so a resumed native thread knows exactly which files changed on disk while it was paused.
 */
export function diffWorkspaceSnapshots(
  before: WorkspaceSnapshotState | undefined,
  after: WorkspaceSnapshotState | undefined,
): WorkspaceDeltaSummary {
  const oldHeadSha = before?.headSha?.trim() ?? '';
  const newHeadSha = after?.headSha?.trim() ?? '';
  const headChanged = Boolean(oldHeadSha && newHeadSha && oldHeadSha !== newHeadSha);

  const beforeMap = new Map<string, { status: string; digest: string }>();
  for (const f of before?.dirtyFiles ?? []) {
    if (f?.path) beforeMap.set(f.path, { status: f.status, digest: f.digest });
  }
  const afterMap = new Map<string, { status: string; digest: string }>();
  for (const f of after?.dirtyFiles ?? []) {
    if (f?.path) afterMap.set(f.path, { status: f.status, digest: f.digest });
  }

  const modified: string[] = [];
  const added: string[] = [];
  const deleted: string[] = [];

  for (const [filePath, cur] of afterMap.entries()) {
    const prev = beforeMap.get(filePath);
    if (!prev) {
      if (cur.status === 'deleted') {
        deleted.push(filePath);
      } else if (cur.status === 'added' || cur.status === 'untracked') {
        added.push(filePath);
      } else {
        modified.push(filePath);
      }
    } else if (prev.digest !== cur.digest || prev.status !== cur.status) {
      if (cur.status === 'deleted') {
        deleted.push(filePath);
      } else {
        modified.push(filePath);
      }
    }
  }

  for (const [filePath, prev] of beforeMap.entries()) {
    if (!afterMap.has(filePath)) {
      // Previously dirty file is now either committed (headChanged), reverted, or deleted
      if (prev.status === 'untracked' || prev.status === 'added') {
        if (headChanged) {
          modified.push(filePath);
        } else {
          deleted.push(filePath);
        }
      } else {
        modified.push(filePath);
      }
    }
  }

  modified.sort();
  added.sort();
  deleted.sort();

  return {
    headChanged,
    oldHeadSha,
    newHeadSha,
    modified,
    added,
    deleted,
    hasChanges: headChanged || modified.length > 0 || added.length > 0 || deleted.length > 0,
  };
}

/**
 * Safely captures a workspace snapshot from Host when supported, returning undefined for legacy hosts.
 */
export async function captureHostWorkspaceSnapshot(
  hub: HostHub,
  hostId: string,
  worktreePath: string | null | undefined,
): Promise<WorkspaceSnapshotState | undefined> {
  if (!worktreePath || !hub.isHostOnline(hostId)) return undefined;
  if (!hub.hasHostCapability(hostId, 'git.workspace.snapshot')) return undefined;
  try {
    const res = await hub.requestHost<WorkspaceSnapshotPayload>(
      hostId,
      createWSFrame<WorkspaceSnapshotCommand>('git.workspace.snapshot', { worktreePath }),
      6_000,
    );
    if (!res || typeof res !== 'object') return undefined;
    return {
      headSha: typeof res.headSha === 'string' ? res.headSha : '',
      dirtyFiles: Array.isArray(res.dirtyFiles) ? res.dirtyFiles : [],
      capturedAt: new Date().toISOString(),
    };
  } catch {
    return undefined;
  }
}

const CAPABILITY_CACHE_TTL_MS = 10_000;
const capabilityCache = new Map<string, { expiresAt: number; payload: CapabilitiesReportPayload }>();

export function clearCapabilityInspectCache(): void {
  capabilityCache.clear();
}

export async function inspectHostCapabilitiesCached(
  db: AppDb,
  hub: HostHub,
  hostId: string,
  worktreePath?: string | null,
): Promise<{ report: CapabilitiesReportPayload; hostSupportsBridge: boolean }> {
  const wt = worktreePath?.trim() || '';
  const cacheKey = `${hostId}::${wt}`;
  const now = Date.now();
  const hostSupportsBridge = hub.isHostOnline(hostId) && hub.hasHostCapability(hostId, 'capabilities.inspect');

  if (hostSupportsBridge) {
    const hit = capabilityCache.get(cacheKey);
    if (hit && hit.expiresAt > now) {
      return { report: hit.payload, hostSupportsBridge: true };
    }
    try {
      const report = await hub.requestHost<CapabilitiesReportPayload>(
        hostId,
        createWSFrame<CapabilitiesInspectCommand>('capabilities.inspect', {
          ...(wt ? { worktreePath: wt } : {}),
        }),
        6_000,
      );
      if (report && typeof report === 'object') {
        const normalized: CapabilitiesReportPayload = {
          hostId: report.hostId || hostId,
          worktreePath: report.worktreePath ?? wt,
          mcpServers: Array.isArray(report.mcpServers) ? report.mcpServers : [],
          skills: Array.isArray(report.skills) ? report.skills : [],
          plugins: Array.isArray(report.plugins) ? report.plugins : [],
          ruleFiles: Array.isArray(report.ruleFiles) ? report.ruleFiles : [],
        };
        capabilityCache.set(cacheKey, { expiresAt: now + CAPABILITY_CACHE_TTL_MS, payload: normalized });
        return { report: normalized, hostSupportsBridge: true };
      }
    } catch {
      // Fallback below
    }
  }

  // Graceful fallback for legacy cc-host binaries (pre-v0.4.13): reconstruct skill inventory from DB
  const skillRows = await db
    .select()
    .from(hostSkillsCatalog)
    .where(eq(hostSkillsCatalog.hostId, hostId));
  const fallbackSkills: SkillCapabilityEntry[] = [];
  const seenSkill = new Set<string>();
  for (const row of skillRows) {
    const items = Array.isArray(row.itemsJson) ? row.itemsJson : [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const s = item as { trigger?: string; name?: string; description?: string; source?: string; harness?: string; filePath?: string };
      if (!s.name || s.source === 'builtin') continue;
      const slug = s.name.replace(/^\/+/, '').trim().toLowerCase();
      if (!slug || seenSkill.has(slug)) continue;
      seenSkill.add(slug);
      const nativeHarnesses =
        !s.harness || s.harness === 'all'
          ? ['codex', 'claude', 'droid', 'antigravity', 'dsh']
          : [s.harness];
      fallbackSkills.push({
        slug,
        trigger: s.trigger || `/${slug}`,
        name: s.name,
        description: s.description || '',
        source: s.source || 'global_skill',
        nativeHarnesses,
        filePath: s.filePath,
        portable: true,
      });
    }
  }

  return {
    hostSupportsBridge: false,
    report: {
      hostId,
      worktreePath: wt,
      mcpServers: [],
      skills: fallbackSkills,
      plugins: [],
      ruleFiles: [],
    },
  };
}

function evaluateParityForTarget(
  sourceHarness: string,
  targetHarness: HarnessKind,
  deps: ActiveSessionDependencies,
  report: CapabilitiesReportPayload,
  hostSupportsBridge: boolean,
  lineage?: {
    additionalSourceHarnesses?: string[];
    inheritedBridgeMcps?: string[];
    inheritedBridgeSkills?: string[];
    returningToOriginHarness?: boolean;
  },
): {
  autoBridgeMcps: string[];
  autoBridgeSkills: string[];
  ruleFilesToAnchor: string[];
  warnings: SwitchPreflightWarning[];
} {
  const targetKey = targetHarness.toLowerCase();
  const sourceKey = sourceHarness.toLowerCase();
  const sourceKeys = lineage?.returningToOriginHarness
    ? new Set<string>()
    : new Set<string>(
        [sourceKey, ...(lineage?.additionalSourceHarnesses ?? []).map((h) => h.trim().toLowerCase())].filter(
          (h) => Boolean(h) && h !== targetKey,
        ),
      );
  const inheritedMcpLower = new Set(
    (lineage?.inheritedBridgeMcps ?? []).map((x) => x.trim().toLowerCase()).filter(Boolean),
  );
  const inheritedSkillLower = new Set(
    (lineage?.inheritedBridgeSkills ?? []).map((x) => x.trim().toLowerCase()).filter(Boolean),
  );

  const mcpByLower = new Map<string, MCPServerCapabilityEntry>();
  for (const m of report.mcpServers) {
    if (m?.name) mcpByLower.set(m.name.toLowerCase(), m);
  }
  const skillByLower = new Map<string, SkillCapabilityEntry>();
  for (const s of report.skills) {
    if (s?.slug) skillByLower.set(s.slug.toLowerCase(), s);
    if (s?.name) skillByLower.set(s.name.toLowerCase(), s);
  }

  const usedMcpLower = new Set(deps.usedMcpServers.map((x) => x.toLowerCase()));
  const usedSkillLower = new Set(deps.usedSkills.map((x) => x.toLowerCase()));

  const autoBridgeMcps: string[] = [];
  const autoBridgeSkills: string[] = [];
  const ruleFilesToAnchor: string[] = [];
  const warnings: SwitchPreflightWarning[] = [];

  // 1. Evaluate MCP parity:
  //    - All project-scoped portable MCPs missing in targetHarness -> auto-bridge
  //    - All actively used MCPs missing in targetHarness -> auto-bridge if portable & env complete, else warn
  const evaluatedMcp = new Set<string>();
  const inspectMcpCandidate = (entry: MCPServerCapabilityEntry, isActivelyUsed: boolean) => {
    const key = entry.name.toLowerCase();
    if (evaluatedMcp.has(key)) return;
    evaluatedMcp.add(key);

    const nativeInTarget = (entry.configuredIn ?? []).some((h) => h.toLowerCase() === targetKey);
    if (nativeInTarget) return;

    if (!entry.portable) {
      if (isActivelyUsed) {
        warnings.push({
          kind: 'non_portable_mcp',
          name: entry.name,
          message: `本会话使用过的 MCP「${entry.name}」无法自动桥接：${entry.nonPortableReason || '非标准协议配置'}`,
        });
      }
      return;
    }

    const missingEnvs = entry.missingEnvKeys ?? [];
    if (missingEnvs.length > 0) {
      if (isActivelyUsed) {
        warnings.push({
          kind: 'missing_mcp_env',
          name: entry.name,
          message: `MCP「${entry.name}」缺少本地环境变量：${missingEnvs.join(', ')}`,
        });
      }
      return;
    }

    if (hostSupportsBridge) {
      autoBridgeMcps.push(entry.name);
    } else if (isActivelyUsed) {
      warnings.push({
        kind: 'legacy_host',
        name: entry.name,
        message: `当前宿主机 cc-host 版本暂不支持自动桥接 MCP「${entry.name}」，升级宿主机后可自动注入`,
      });
    }
  };

  for (const name of deps.usedMcpServers) {
    const entry = mcpByLower.get(name.toLowerCase());
    if (entry) {
      inspectMcpCandidate(entry, true);
    } else if (!hostSupportsBridge) {
      warnings.push({
        kind: 'legacy_host',
        name,
        message: `会话使用了 MCP「${name}」，但当前宿主机版本较旧，无法自动核验并桥接`,
      });
    }
  }
  for (const entry of report.mcpServers) {
    if (entry.isProjectScoped && !usedMcpLower.has(entry.name.toLowerCase())) {
      inspectMcpCandidate(entry, false);
    }
  }
  if (sourceKeys.size > 0 || inheritedMcpLower.size > 0) {
    for (const entry of report.mcpServers) {
      const nameLow = entry.name.toLowerCase();
      if (usedMcpLower.has(nameLow)) continue;
      const inSourceLineage =
        (entry.configuredIn ?? []).some((h) => sourceKeys.has(h.toLowerCase())) ||
        inheritedMcpLower.has(nameLow);
      if (inSourceLineage) {
        inspectMcpCandidate(entry, false);
      }
    }
  }

  // 2. Evaluate Skill parity:
  //    - Any actively used skill not natively visible to targetHarness -> auto-mirror into .agents/task/skills/<slug>/
  //    - Any project-level private skill configured for sourceHarness -> also auto-mirror
  const evaluatedSkill = new Set<string>();
  const inspectSkillCandidate = (entry: SkillCapabilityEntry) => {
    const key = entry.slug.toLowerCase();
    if (evaluatedSkill.has(key)) return;
    evaluatedSkill.add(key);

    if (isHarnessInternalBuiltinSkill(entry)) return;
    const nativeInTarget = (entry.nativeHarnesses ?? []).some((h) => h.toLowerCase() === targetKey);
    if (nativeInTarget) return;
    autoBridgeSkills.push(entry.slug);
  };

  for (const slug of deps.usedSkills) {
    const entry = skillByLower.get(slug.toLowerCase());
    if (entry) inspectSkillCandidate(entry);
  }
  for (const entry of report.skills) {
    const slugLow = entry.slug.toLowerCase();
    if (entry.portable === false || usedSkillLower.has(slugLow)) continue;
    const inSourceLineage =
      (entry.nativeHarnesses ?? []).some((h) => sourceKeys.has(h.toLowerCase())) ||
      inheritedSkillLower.has(slugLow);
    if (entry.source === 'project_skill' || inSourceLineage) {
      inspectSkillCandidate(entry);
    }
  }

  // 3. Evaluate non-portable plugins active on sourceHarness (only warn when switching away from sourceHarness)
  if (sourceKey !== targetKey) {
    for (const plugin of report.plugins as PluginCapabilityEntry[]) {
      if (!plugin.enabled || plugin.portable) continue;
      if (plugin.harness.toLowerCase() !== sourceKey) continue;
      warnings.push({
        kind: 'non_portable_plugin',
        name: plugin.name,
        message: `原引擎 ${sourceHarness} 启用的专属插件「${plugin.name}」不可跨引擎迁移${plugin.nonPortableReason ? `（${plugin.nonPortableReason}）` : ''}`,
      });
    }
  }

  // 4. Evaluate rule files not natively loaded by targetHarness (e.g. AGENTS.md when moving to claude / antigravity)
  for (const rf of report.ruleFiles as RuleFileEntry[]) {
    const native = (rf.nativeHarnesses ?? []).some((h) => h.toLowerCase() === targetKey);
    if (!native) {
      ruleFilesToAnchor.push(rf.relPath);
    }
  }

  autoBridgeMcps.sort((a, b) => a.localeCompare(b));
  autoBridgeSkills.sort((a, b) => a.localeCompare(b));
  ruleFilesToAnchor.sort((a, b) => a.localeCompare(b));

  return { autoBridgeMcps, autoBridgeSkills, ruleFilesToAnchor, warnings };
}

export function normalizeWorkspacePathForCompare(rawPath: string | null | undefined): string {
  const trimmed = (rawPath ?? '').trim();
  if (!trimmed) return '';
  let norm = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[a-zA-Z]:(?:\/|$)/.test(norm)) {
    norm = norm.toLowerCase();
  }
  return norm;
}

/**
 * Finds other non-archived tasks on the same host currently holding an active primary
 * writing session (`running` / `starting`) in the exact same physical directory.
 */
export async function findConflictingDirectoryTasks(
  db: AppDb,
  hostId: string,
  worktreePath: string | null | undefined,
  excludeTaskId?: string | null,
): Promise<SwitchConflictingTaskInfo[]> {
  const targetNorm = normalizeWorkspacePathForCompare(worktreePath);
  if (!targetNorm) return [];

  const candidateTasks = await db
    .select({
      id: tasks.id,
      title: tasks.title,
      harness: tasks.harness,
      worktreePath: tasks.worktreePath,
      status: tasks.status,
    })
    .from(tasks)
    .where(
      and(
        eq(tasks.hostId, hostId),
        isNull(tasks.archivedAt),
        ...(excludeTaskId ? [ne(tasks.id, excludeTaskId)] : []),
      ),
    );

  const sameDirTasks = candidateTasks.filter(
    (t) => normalizeWorkspacePathForCompare(t.worktreePath) === targetNorm,
  );
  if (sameDirTasks.length === 0) return [];

  const activeSessions = await db
    .select({
      taskId: sessions.taskId,
      role: sessions.role,
      permissionLevel: sessions.permissionLevel,
    })
    .from(sessions)
    .where(
      and(
        inArray(
          sessions.taskId,
          sameDirTasks.map((t) => t.id),
        ),
        inArray(sessions.status, ['running', 'starting']),
      ),
    );

  const busyTaskIds = new Set<string>();
  for (const s of activeSessions) {
    if (s.role === 'supervisor' || s.role === 'cross_reviewer') continue;
    if (s.permissionLevel === 'read_only') continue;
    busyTaskIds.add(s.taskId);
  }

  return sameDirTasks
    .filter((t) => busyTaskIds.has(t.id))
    .map((t) => ({
      taskId: t.id,
      title: t.title,
      harness: t.harness,
    }));
}

/**
 * Checks whether a conversation contains image attachments, inline screenshots, or image artifacts.
 */
export function sessionHasVisualContext(
  events: DynamicHandoffEventInput[],
  importedEvents: DynamicHandoffEventInput[] = [],
  hasImageArtifacts = false,
): boolean {
  if (hasImageArtifacts) return true;
  for (const ev of [...importedEvents, ...events]) {
    if (ev.eventType !== 'message') continue;
    const p = (ev.payloadJson && typeof ev.payloadJson === 'object' ? ev.payloadJson : {}) as Record<string, unknown>;
    if (Array.isArray(p.attachments)) {
      for (const att of p.attachments) {
        if (!att || typeof att !== 'object') continue;
        const a = att as Record<string, unknown>;
        const mime = typeof a.mimeType === 'string' ? a.mimeType.toLowerCase() : '';
        const dataUrl = typeof a.dataUrl === 'string' ? a.dataUrl.toLowerCase() : '';
        if (mime.startsWith('image/') || dataUrl.startsWith('data:image/')) {
          return true;
        }
      }
    }
    const text = typeof p.text === 'string' ? p.text : '';
    if (
      text.includes('data:image/') ||
      /\.agents[/\\]task[/\\](?:attachments|assets)[/\\][^ \n]+\.(?:png|jpe?g|webp|gif)/i.test(text)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Performs a full pre-flight parity check before switching a task or external session to targetHarness.
 */
export async function evaluateSwitchPreflight(
  db: AppDb,
  hub: HostHub,
  input: {
    hostId: string;
    targetHostId?: string | null;
    worktreePath?: string | null;
    excludeTaskId?: string | null;
    sourceHarness: string;
    additionalSourceHarnesses?: string[];
    inheritedBridgeMcps?: string[];
    inheritedBridgeSkills?: string[];
    returningToOriginHarness?: boolean;
    targetHarness: HarnessKind;
    targetChannelId?: string | null;
    targetModel?: string | null;
    events: DynamicHandoffEventInput[];
    importedEvents?: DynamicHandoffEventInput[];
    hasImageArtifacts?: boolean;
    hasNativeAnchor?: boolean;
  },
): Promise<SwitchPreflightResult> {
  const deps = extractActiveSessionDependencies(input.events, input.importedEvents ?? []);

  if (input.targetHostId && input.targetHostId !== input.hostId) {
    return {
      status: 'blocked',
      blockReason: '目标模型位于另一台宿主机，无法直接共享当前未提交的本地 Worktree 工作区',
      sourceHarness: input.sourceHarness,
      targetHarness: input.targetHarness,
      hostSupportsBridge: false,
      detectedDependencies: deps,
      autoBridgeMcps: [],
      autoBridgeSkills: [],
      ruleFilesToAnchor: [],
      warnings: [],
      recommendedAlternatives: [],
      willResumeNativeThread: false,
    };
  }

  const { report, hostSupportsBridge } = await inspectHostCapabilitiesCached(
    db,
    hub,
    input.hostId,
    input.worktreePath,
  );

  const parity = evaluateParityForTarget(
    input.sourceHarness,
    input.targetHarness,
    deps,
    report,
    hostSupportsBridge,
    {
      additionalSourceHarnesses: input.additionalSourceHarnesses,
      inheritedBridgeMcps: input.inheritedBridgeMcps,
      inheritedBridgeSkills: input.inheritedBridgeSkills,
      returningToOriginHarness: input.returningToOriginHarness,
    },
  );

  // Build ranked same-host alternatives combining quota availability + capability compatibility
  const [catalogRows, quotaRows, conflictingTasks, channelRows] = await Promise.all([
    db.select().from(modelCatalogs).where(eq(modelCatalogs.hostId, input.hostId)),
    db.select().from(quotaStates).where(eq(quotaStates.hostId, input.hostId)),
    findConflictingDirectoryTasks(db, input.hostId, input.worktreePath, input.excludeTaskId),
    input.targetChannelId
      ? db.select().from(modelChannels).where(eq(modelChannels.id, input.targetChannelId)).limit(1)
      : Promise.resolve([]),
  ]);

  // 5. Same-directory concurrent write guard (main_dir or shared checkout collision)
  if (conflictingTasks.length > 0) {
    const first = conflictingTasks[0]!;
    parity.warnings.push({
      kind: 'directory_occupied',
      name: first.taskId,
      message: `当前工作目录正被另一运行中会话「${first.title}」(${first.harness}) 写入占用，并发运行可能引发代码覆盖冲突`,
    });
  }

  // 6. Multimodal image capability check: warn if conversation contains screenshots/images
  //    but target model explicitly reports supportsImageInput === false
  if (sessionHasVisualContext(input.events, input.importedEvents ?? [], Boolean(input.hasImageArtifacts))) {
    const reqModel = (input.targetModel ?? '').trim();
    let supportsImage: boolean | undefined;
    let resolvedModelName = reqModel || input.targetHarness;

    if (input.targetChannelId && channelRows[0]) {
      const chModels = Array.isArray(channelRows[0].modelsJson) ? channelRows[0].modelsJson : [];
      const matched =
        (reqModel ? chModels.find((m) => m.id.trim().toLowerCase() === reqModel.toLowerCase()) : undefined) ??
        chModels.find((m) => m.isDefault) ??
        chModels[0];
      if (matched) {
        resolvedModelName = matched.id;
        if (typeof matched.supportsImageInput === 'boolean') {
          supportsImage = matched.supportsImageInput;
        }
      }
    } else {
      const targetCat = catalogRows.find((r) => r.harness.toLowerCase() === input.targetHarness.toLowerCase());
      const rawModels = Array.isArray(targetCat?.modelsJson) ? targetCat.modelsJson : [];
      const modelEntries = rawModels.filter(
        (m): m is { id: string; isDefault?: boolean; supportsImageInput?: boolean } =>
          Boolean(m && typeof m === 'object' && typeof (m as { id?: unknown }).id === 'string'),
      );
      const matched =
        (reqModel ? modelEntries.find((m) => m.id.trim().toLowerCase() === reqModel.toLowerCase()) : undefined) ??
        modelEntries.find((m) => m.isDefault) ??
        modelEntries[0];
      if (matched) {
        resolvedModelName = matched.id;
        if (typeof matched.supportsImageInput === 'boolean') {
          supportsImage = matched.supportsImageInput;
        }
      }
    }

    if (supportsImage === false) {
      parity.warnings.push({
        kind: 'missing_image_capability',
        name: resolvedModelName,
        message: `当前会话包含截图或图片上下文，但目标模型「${resolvedModelName}」不支持视觉输入（supportsImageInput=false）`,
      });
    }
  }

  const quotaByHarness = new Map<string, { exhausted: boolean; remainingPercent: number | null }>();
  for (const q of quotaRows) {
    // `channel:<id>` rows belong to custom/multi-subscription channels and must not mark their
    // carrier harness's native CLI pool as exhausted (cross-subscription quota isolation).
    if (q.modelKey.startsWith('channel:')) continue;
    const key = q.harness.toLowerCase();
    const cur = quotaByHarness.get(key) ?? { exhausted: false, remainingPercent: null };
    if (q.status === 'exhausted') cur.exhausted = true;
    const rem = Math.max(0, Math.min(100, Math.round(100 - (q.usedPercent ?? 0))));
    if (cur.remainingPercent === null || rem < cur.remainingPercent) {
      cur.remainingPercent = rem;
    }
    quotaByHarness.set(key, cur);
  }

  const candidates: SwitchRecommendedAlternative[] = [];
  const candidateHarnesses: HarnessKind[] = ['codex', 'antigravity', 'droid', 'claude', 'dsh'];
  for (const h of candidateHarnesses) {
    if (h === input.sourceHarness.toLowerCase()) continue;
    const cat = catalogRows.find((r) => r.harness.toLowerCase() === h);
    const rawModels = Array.isArray(cat?.modelsJson) ? cat.modelsJson : [];
    const entries = rawModels.filter(
      (m): m is { id: string; isDefault?: boolean; defaultEffort?: string } =>
        Boolean(m && typeof m === 'object' && typeof (m as { id?: unknown }).id === 'string' && String((m as { id: string }).id).trim()),
    );
    if (entries.length === 0) continue;
    const picked = entries.find((m) => m.isDefault && m.id.toLowerCase() !== 'auto') ?? entries[0];
    const qInfo = quotaByHarness.get(h);
    if (qInfo?.exhausted) continue;

    const altParity = evaluateParityForTarget(input.sourceHarness, h, deps, report, hostSupportsBridge);
    candidates.push({
      harness: h,
      model: picked.id,
      effort: picked.defaultEffort || 'high',
      remainingPercent: qInfo?.remainingPercent ?? null,
      warningCount: altParity.warnings.length,
      autoBridgeCount: altParity.autoBridgeMcps.length + altParity.autoBridgeSkills.length,
      compatible: altParity.warnings.length === 0,
    });
  }

  candidates.sort((a, b) => {
    if (a.warningCount !== b.warningCount) return a.warningCount - b.warningCount;
    const remA = a.remainingPercent ?? 80;
    const remB = b.remainingPercent ?? 80;
    if (remA !== remB) return remB - remA;
    return a.autoBridgeCount - b.autoBridgeCount;
  });

  return {
    status: parity.warnings.length > 0 ? 'needs_confirmation' : 'compatible',
    sourceHarness: input.sourceHarness,
    targetHarness: input.targetHarness,
    hostSupportsBridge,
    detectedDependencies: deps,
    autoBridgeMcps: parity.autoBridgeMcps,
    autoBridgeSkills: parity.autoBridgeSkills,
    ruleFilesToAnchor: parity.ruleFilesToAnchor,
    warnings: parity.warnings,
    ...(conflictingTasks.length > 0 ? { conflictingTasks } : {}),
    recommendedAlternatives: candidates.slice(0, 4),
    willResumeNativeThread: Boolean(input.hasNativeAnchor),
  };
}
