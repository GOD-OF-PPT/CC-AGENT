import crypto from 'node:crypto';
import {
  createWSFrame,
  HARNESS_KINDS,
  type CLIProbeInfo,
  type HarnessKind,
  type HarnessModelCatalog,
  type ModelCatalogEntry,
  type ModelsPollCommand,
  type ModelsReportPayload,
  type WorktreeReadFileCommand,
  type WSFrame,
} from '@cc-agent/protocol';
import { and, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthEnv } from '../auth/middleware.js';
import type { AppDb } from '../db/index.js';
import { hosts, modelCatalogs } from '../db/schema.js';
import type { HostHub } from '../hosts/hub.js';
import { FALLBACK_FACTORY_DROID_MODELS } from '../channels/factorySubscription.js';

export interface StoredHarnessCatalog extends HarnessModelCatalog {
  hostId: string;
  updatedAt: string;
}

interface CatalogMetaWrapper {
  __catalogMeta: {
    installed: boolean;
    authenticated?: boolean;
    source: string;
    defaultModel?: string;
    defaultEffort?: string;
    error?: string;
    probedAt: string;
  };
}

function isCustomModelId(id: string): boolean {
  const low = id.trim().toLowerCase();
  return !low || low.startsWith('custom:') || low.includes('://');
}

export function serializeCatalog(catalog: HarnessModelCatalog): unknown[] {
  const cleanModels = (catalog.models ?? []).filter((m) => m && typeof m.id === 'string' && !isCustomModelId(m.id));
  const meta: CatalogMetaWrapper = {
    __catalogMeta: {
      installed: Boolean(catalog.installed),
      authenticated: catalog.authenticated,
      source: catalog.source || 'local_cache',
      defaultModel: catalog.defaultModel,
      defaultEffort: catalog.defaultEffort,
      error: catalog.error,
      probedAt: catalog.probedAt || new Date().toISOString(),
    },
  };
  return [meta, ...cleanModels];
}

export function deserializeCatalog(
  hostId: string,
  harness: string,
  modelsJson: unknown[],
  updatedAt: Date | string,
): StoredHarnessCatalog {
  const items = Array.isArray(modelsJson) ? modelsJson : [];
  let meta: CatalogMetaWrapper['__catalogMeta'] | null = null;
  const models: ModelCatalogEntry[] = [];

  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const obj = raw as Record<string, unknown>;
    if ('__catalogMeta' in obj && obj.__catalogMeta && typeof obj.__catalogMeta === 'object') {
      meta = obj.__catalogMeta as CatalogMetaWrapper['__catalogMeta'];
      continue;
    }
    if (typeof obj.id === 'string' && !isCustomModelId(obj.id)) {
      models.push({
        id: obj.id,
        displayName: typeof obj.displayName === 'string' ? obj.displayName : undefined,
        provider: typeof obj.provider === 'string' ? obj.provider : undefined,
        description: typeof obj.description === 'string' ? obj.description : undefined,
        efforts: Array.isArray(obj.efforts)
          ? obj.efforts.filter((e): e is string => typeof e === 'string' && e.length > 0)
          : undefined,
        defaultEffort: typeof obj.defaultEffort === 'string' ? obj.defaultEffort : undefined,
        supportsImageInput: typeof obj.supportsImageInput === 'boolean' ? obj.supportsImageInput : undefined,
        isDefault: typeof obj.isDefault === 'boolean' ? obj.isDefault : undefined,
      });
    }
  }

  const updatedIso = updatedAt instanceof Date ? updatedAt.toISOString() : String(updatedAt);
  return {
    hostId,
    harness: harness as HarnessKind,
    installed: meta ? meta.installed : models.length > 0,
    authenticated: meta?.authenticated,
    source: meta?.source ?? (models.length > 0 ? 'local_cache' : 'unknown'),
    defaultModel: meta?.defaultModel ?? models.find((m) => m.isDefault)?.id ?? models[0]?.id,
    defaultEffort: meta?.defaultEffort ?? models.find((m) => m.isDefault)?.defaultEffort ?? models[0]?.defaultEffort,
    models,
    error: meta?.error,
    probedAt: meta?.probedAt ?? updatedIso,
    updatedAt: updatedIso,
  };
}

/**
 * Balanced-brace extractor for `~/.codex/models_cache.json` that succeeds even when
 * legacy `cc-host 0.1.0` truncates the file at 512KB.
 */
export function parseCodexModelsCacheText(
  raw: string,
  defaultModel?: string,
  defaultEffort?: string,
): ModelCatalogEntry[] {
  const rawModels: Array<Record<string, unknown>> = [];
  try {
    const full = JSON.parse(raw) as { models?: unknown[] };
    if (Array.isArray(full.models)) {
      for (const item of full.models) {
        if (item && typeof item === 'object') rawModels.push(item as Record<string, unknown>);
      }
    }
  } catch {
    // Truncated JSON fallback: walk complete objects inside `"models": [ ...`
    const mIdx = raw.indexOf('"models"');
    const arrStart = mIdx >= 0 ? raw.indexOf('[', mIdx) : raw.indexOf('[');
    if (arrStart >= 0) {
      let depth = 0;
      let inStr = false;
      let esc = false;
      let objStart = -1;
      for (let i = arrStart + 1; i < raw.length; i++) {
        const ch = raw[i];
        if (inStr) {
          if (esc) {
            esc = false;
          } else if (ch === '\\') {
            esc = true;
          } else if (ch === '"') {
            inStr = false;
          }
          continue;
        }
        if (ch === '"') {
          inStr = true;
        } else if (ch === '{') {
          if (depth === 0) objStart = i;
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0 && objStart >= 0) {
            try {
              const obj = JSON.parse(raw.slice(objStart, i + 1)) as Record<string, unknown>;
              rawModels.push(obj);
            } catch {
              // ignore malformed slice
            }
            objStart = -1;
          }
        } else if (ch === ']' && depth === 0) {
          break;
        }
      }
    }
  }

  const out: ModelCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const m of rawModels) {
    if (typeof m.visibility === 'string' && m.visibility.toLowerCase() === 'hide') continue;
    const id = String(m.slug ?? m.id ?? '').trim();
    if (!id || isCustomModelId(id) || seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());

    const efforts: string[] = [];
    if (Array.isArray(m.supported_reasoning_levels)) {
      for (const item of m.supported_reasoning_levels) {
        if (typeof item === 'string' && item) {
          efforts.push(item);
        } else if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          const e = String(rec.effort ?? rec.reasoningEffort ?? '').trim();
          if (e) efforts.push(e);
        }
      }
    }
    const modalities = Array.isArray(m.input_modalities) ? m.input_modalities : [];
    const supportsImageInput = modalities.some((x) => typeof x === 'string' && x.toLowerCase() === 'image');
    const isDefault = Boolean(defaultModel && id.toLowerCase() === defaultModel.toLowerCase());
    const supportsConfiguredEffort =
      Boolean(defaultEffort) &&
      (isDefault || efforts.some((e) => e.toLowerCase() === defaultEffort!.toLowerCase()));
    const defEff =
      (supportsConfiguredEffort ? defaultEffort : undefined) ||
      (typeof m.default_reasoning_level === 'string' && m.default_reasoning_level) ||
      efforts[0] ||
      'high';

    out.push({
      id,
      displayName: typeof m.display_name === 'string' && m.display_name ? m.display_name : id,
      provider: 'openai',
      description: typeof m.description === 'string' ? m.description : undefined,
      efforts: efforts.length > 0 ? efforts : undefined,
      defaultEffort: defEff,
      supportsImageInput,
      isDefault,
    });
  }

  // Sort default model first, then latest GPT-6.x / GPT-5.x models ahead of others
  out.sort((a, b) => {
    if (a.isDefault && !b.isDefault) return -1;
    if (!a.isDefault && b.isDefault) return 1;
    const aGpt = a.id.startsWith('gpt-') ? 0 : 1;
    const bGpt = b.id.startsWith('gpt-') ? 0 : 1;
    if (aGpt !== bGpt) return aGpt - bGpt;
    return b.id.localeCompare(a.id);
  });

  return out;
}

export function parseCodexConfigTomlDefaults(raw: string): { model?: string; effort?: string } {
  let model: string | undefined;
  let effort: string | undefined;
  let inSection = false;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) {
      inSection = true;
      continue;
    }
    if (inSection) continue;
    const idx = trimmed.indexOf('=');
    if (idx < 0) continue;
    const key = trimmed.slice(0, idx).trim();
    let val = trimmed.slice(idx + 1).trim();
    const commentIdx = val.indexOf(' #');
    if (commentIdx >= 0) val = val.slice(0, commentIdx).trim();
    val = val.replace(/^["']|["']$/g, '').trim();
    if (key === 'model' && !model && val && !isCustomModelId(val)) model = val;
    if (key === 'model_reasoning_effort' && !effort && val) effort = val;
  }
  return { model, effort };
}

type CatalogStatus = 'ready' | 'loading' | 'error' | 'empty';

export class ModelCatalogService {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private readonly refreshingHosts = new Map<string, Map<string, Promise<HarnessModelCatalog[]>>>();
  private readonly failedScopes = new Map<string, Set<string>>();
  private readonly hostWrites = new Map<string, Promise<void>>();
  private readonly applied = new Map<string, Map<string, number>>();
  private nextProbe = 0;
  private readonly lastSelfHealAtMs = new Map<string, number>();

  constructor(db: AppDb, hub: HostHub) {
    this.db = db;
    this.hub = hub;
    this.hub.setHostFrameHandler((hostId, frame) => this.handleHostFrame(hostId, frame));
    this.hub.onHostOnline((hostId) => {
      void this.refreshHostModels(hostId).catch(() => {});
    });
  }

  private async handleHostFrame(hostId: string, frame: WSFrame): Promise<void> {
    if (frame.type !== 'models.report') return;
    const payload = (frame.payload ?? {}) as Partial<ModelsReportPayload>;
    const catalogs = Array.isArray(payload.catalogs) ? payload.catalogs : [];
    if (catalogs.length > 0) {
      await this.upsertCatalogs(hostId, catalogs);
    }
  }

  // Polls and unsolicited reports share the same write path. Only serialize
  // persistence within one host, leaving RPCs and unrelated hosts independent.
  async upsertCatalogs(
    hostId: string,
    catalogs: HarnessModelCatalog[],
    generation = ++this.nextProbe,
  ): Promise<void> {
    const previous = this.hostWrites.get(hostId);
    const write = (previous ?? Promise.resolve()).catch(() => {}).then(async () => {
      const applied = this.applied.get(hostId) ?? new Map<string, number>();
      this.applied.set(hostId, applied);
      const current = catalogs.filter((cat) => cat?.harness && (applied.get(cat.harness) ?? 0) < generation);
      if (!current.length) return;
      await this.persistCatalogs(hostId, current);
      for (const cat of current) applied.set(cat.harness, generation);
    });
    this.hostWrites.set(hostId, write);
    try {
      await write;
    } finally {
      if (this.hostWrites.get(hostId) === write) this.hostWrites.delete(hostId);
    }
  }

  private async persistCatalogs(hostId: string, catalogs: HarnessModelCatalog[]): Promise<void> {
    const now = new Date();
    const sanitized: HarnessModelCatalog[] = [];
    for (const cat of catalogs) {
      if (!cat?.harness) continue;
      const cleanModels = (Array.isArray(cat.models) ? cat.models : []).filter(
        (m) => m && typeof m.id === 'string' && !isCustomModelId(m.id),
      );
      let cleanCat: HarnessModelCatalog = {
        ...cat,
        models: cleanModels,
        probedAt: cat.probedAt || now.toISOString(),
      };
      // Universal non-destructive catalog guard: if a host reports an empty RPC error
      // (e.g. transient `context canceled` on `agy` reconnect, or older `droid` lacking
      // `droid.list_models`) for ANY installed harness, never wipe existing DB models!
      // Preserve existing `(hostId, harness)` models first, else reuse a healthy cross-host
      // catalog for the same harness, else fall back to legacy local config/baselines.
      if (cat.installed && (cat.source === 'error' || cleanModels.length === 0)) {
        const existingRows = await this.db
          .select()
          .from(modelCatalogs)
          .where(and(eq(modelCatalogs.hostId, hostId), eq(modelCatalogs.harness, cat.harness)))
          .limit(1);
        const existingDeserialized =
          existingRows.length > 0
            ? deserializeCatalog(
                hostId,
                cat.harness,
                Array.isArray(existingRows[0].modelsJson) ? existingRows[0].modelsJson : [],
                existingRows[0].updatedAt,
              )
            : null;
        if (existingDeserialized && existingDeserialized.models.length > 0) {
          cleanCat = {
            ...existingDeserialized,
            probedAt: now.toISOString(),
            ...(cat.error ? { error: cat.error } : {}),
          };
        } else {
          const peerRows = await this.db
            .select()
            .from(modelCatalogs)
            .where(eq(modelCatalogs.harness, cat.harness))
            .orderBy(desc(modelCatalogs.updatedAt))
            .limit(10);
          const peerCatalogs = peerRows
            .filter((r) => r.hostId !== hostId)
            .map((r) =>
              deserializeCatalog(
                r.hostId,
                r.harness,
                Array.isArray(r.modelsJson) ? r.modelsJson : [],
                r.updatedAt,
              ),
            )
            .filter((c) => c.models.length > 0 && c.source !== 'error')
            .sort((a, b) => b.models.length - a.models.length);
          if (peerCatalogs.length > 0) {
            const bestPeer = peerCatalogs[0]!;
            cleanCat = {
              harness: cat.harness,
              installed: true,
              authenticated: bestPeer.authenticated ?? true,
              source: 'cross_host_cache',
              defaultModel: bestPeer.defaultModel,
              defaultEffort: bestPeer.defaultEffort,
              models: bestPeer.models,
              probedAt: now.toISOString(),
              ...(cat.error ? { error: cat.error } : {}),
            };
          } else {
            const fallback = await this.probeLegacyHostModels(
              hostId,
              cat.harness as HarnessKind,
            ).catch(() => []);
            if (fallback.length > 0 && fallback[0].models.length > 0) {
              cleanCat = {
                ...fallback[0],
                ...(cat.error ? { error: cat.error } : {}),
              };
            }
          }
        }
      }
      sanitized.push(cleanCat);
      const serialized = serializeCatalog(cleanCat);

      await this.db
        .insert(modelCatalogs)
        .values({
          id: `mcat_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
          hostId,
          harness: cleanCat.harness,
          modelsJson: serialized,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [modelCatalogs.hostId, modelCatalogs.harness],
          set: {
            modelsJson: serialized,
            updatedAt: now,
          },
        });
    }

    if (sanitized.length > 0) {
      this.hub.broadcastToClients(
        createWSFrame<ModelsReportPayload>('models.report', {
          hostId,
          catalogs: sanitized,
        }),
      );
    }
  }

  private async readHostFileText(hostId: string, baseDir: string, relPath: string): Promise<string | null> {
    try {
      const res = await this.hub.requestHost<{ content?: string }>(
        hostId,
        createWSFrame<WorktreeReadFileCommand>('git.worktree.read_file', {
          worktreePath: baseDir,
          relPath,
        }),
        6_000,
      );
      return typeof res?.content === 'string' && res.content.length > 0 ? res.content : null;
    } catch {
      return null;
    }
  }

  /**
   * Legacy fallback for connected `cc-host 0.1.0` hosts that do not advertise
   * the `models.catalog` capability yet: reads strictly non-secret local CLI
   * model cache / config files over existing `git.worktree.read_file`.
   */
  private async probeLegacyHostModels(
    hostId: string,
    filterHarness?: HarnessKind,
  ): Promise<HarnessModelCatalog[]> {
    const [hostRow] = await this.db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
    if (!hostRow || !this.hub.isHostOnline(hostId)) return [];

    const clis = (Array.isArray(hostRow.clisJson) ? hostRow.clisJson : []) as CLIProbeInfo[];
    const cliByKind = new Map<string, CLIProbeInfo>();
    for (const cli of clis) {
      if (cli?.kind) cliByKind.set(cli.kind, cli);
    }

    const targets: HarnessKind[] = filterHarness
      ? [filterHarness]
      : ['codex', 'claude', 'droid', 'antigravity', 'dsh'];
    const nowIso = new Date().toISOString();
    const out: HarnessModelCatalog[] = [];

    const probeAuthenticated = (cli: CLIProbeInfo | undefined): boolean | undefined =>
      typeof cli?.credentialPresent === 'boolean' ? cli.credentialPresent : undefined;

    for (const harness of targets) {
      const cli = cliByKind.get(harness);
      const installed = Boolean(cli?.installed);
      const credDir = cli?.credentialDir?.trim();

      if (!installed) {
        out.push({
          harness,
          installed: false,
          authenticated: false,
          source: 'not_installed',
          models: [],
          probedAt: nowIso,
        });
        continue;
      }

      if (harness === 'codex') {
        let cfgDefaults: { model?: string; effort?: string } = {};
        let models: ModelCatalogEntry[] = [];
        if (credDir) {
          const [tomlRaw, cacheRaw] = await Promise.all([
            this.readHostFileText(hostId, credDir, 'config.toml'),
            this.readHostFileText(hostId, credDir, 'models_cache.json'),
          ]);
          if (tomlRaw) cfgDefaults = parseCodexConfigTomlDefaults(tomlRaw);
          if (cacheRaw) models = parseCodexModelsCacheText(cacheRaw, cfgDefaults.model, cfgDefaults.effort);
        }
        if (cfgDefaults.model && !models.some((m) => m.id.toLowerCase() === cfgDefaults.model!.toLowerCase())) {
          models.unshift({
            id: cfgDefaults.model,
            displayName: cfgDefaults.model,
            provider: 'openai',
            efforts: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: cfgDefaults.effort || 'xhigh',
            supportsImageInput: true,
            isDefault: true,
          });
        }
        out.push({
          harness: 'codex',
          installed: true,
          authenticated: probeAuthenticated(cli),
          source: models.length > 0 ? 'local_cache' : 'local_config',
          defaultModel: cfgDefaults.model ?? models.find((m) => m.isDefault)?.id ?? models[0]?.id,
          defaultEffort: cfgDefaults.effort ?? models.find((m) => m.isDefault)?.defaultEffort ?? 'xhigh',
          models,
          probedAt: nowIso,
        });
      } else if (harness === 'claude') {
        const seen = new Set<string>();
        const discovered: string[] = [];
        let configuredDefault: string | undefined;

        const addId = (raw?: string) => {
          if (!raw) return;
          let id = raw.trim();
          if (isCustomModelId(id) || id.includes(' ')) return;
          if (id.toLowerCase().startsWith('anthropic/')) id = id.slice('anthropic/'.length);
          if (seen.has(id.toLowerCase())) return;
          seen.add(id.toLowerCase());
          discovered.push(id);
        };

        if (credDir) {
          const [settingsRaw, statsRaw] = await Promise.all([
            this.readHostFileText(hostId, credDir, 'settings.json'),
            this.readHostFileText(hostId, credDir, 'stats-cache.json'),
          ]);
          if (settingsRaw) {
            try {
              const cfg = JSON.parse(settingsRaw) as { model?: string; env?: Record<string, string> };
              if (typeof cfg.model === 'string' && !isCustomModelId(cfg.model)) {
                configuredDefault = cfg.model.trim();
                addId(configuredDefault);
              }
              if (cfg.env && typeof cfg.env === 'object') {
                for (const key of [
                  'ANTHROPIC_MODEL',
                  'ANTHROPIC_DEFAULT_OPUS_MODEL',
                  'ANTHROPIC_DEFAULT_SONNET_MODEL',
                  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
                ]) {
                  const val = cfg.env[key];
                  if (typeof val === 'string' && !isCustomModelId(val)) {
                    if (key === 'ANTHROPIC_MODEL' && !configuredDefault) configuredDefault = val.trim();
                    addId(val);
                  }
                }
              }
            } catch {
              // ignore malformed settings.json
            }
          }
          if (statsRaw) {
            try {
              const stats = JSON.parse(statsRaw) as { modelUsage?: Record<string, unknown> };
              if (stats.modelUsage && typeof stats.modelUsage === 'object') {
                for (const k of Object.keys(stats.modelUsage).sort()) {
                  addId(k);
                }
              }
            } catch {
              // ignore malformed stats-cache.json
            }
          }
        }

        const aliases: ModelCatalogEntry[] = [
          { id: 'opus', displayName: 'Claude Opus (Alias)', provider: 'anthropic', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
          { id: 'sonnet', displayName: 'Claude Sonnet (Alias)', provider: 'anthropic', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
          { id: 'haiku', displayName: 'Claude Haiku (Alias)', provider: 'anthropic', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', supportsImageInput: true },
          { id: 'fable', displayName: 'Claude Fable (Alias)', provider: 'anthropic', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
          { id: 'claude-fable-5', displayName: 'Claude Fable 5', provider: 'anthropic', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
          { id: 'claude-opus-4-7', displayName: 'Claude Opus 4.7', provider: 'anthropic', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
          { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', provider: 'anthropic', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
          { id: 'claude-sonnet-5', displayName: 'Claude Sonnet 5', provider: 'anthropic', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
          { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', provider: 'anthropic', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
          { id: 'claude-haiku-4-5-20251001', displayName: 'Claude Haiku 4.5', provider: 'anthropic', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', supportsImageInput: true },
        ];
        const outSeen = new Set<string>();
        const models: ModelCatalogEntry[] = [];
        for (const a of aliases) {
          outSeen.add(a.id);
          models.push({
            ...a,
            isDefault: configuredDefault ? a.id === configuredDefault.toLowerCase() : false,
          });
        }
        for (const id of discovered) {
          if (outSeen.has(id.toLowerCase())) continue;
          outSeen.add(id.toLowerCase());
          models.push({
            id,
            displayName: id,
            provider: 'anthropic',
            efforts: id.toLowerCase().includes('haiku') ? ['low', 'medium', 'high'] : ['low', 'medium', 'high', 'max'],
            defaultEffort: 'high',
            supportsImageInput: true,
            isDefault: Boolean(configuredDefault && id.toLowerCase() === configuredDefault.toLowerCase()),
          });
        }
        if (!models.some((m) => m.isDefault) && models.length > 0) {
          models[0].isDefault = true;
        }
        out.push({
          harness: 'claude',
          installed: true,
          authenticated: probeAuthenticated(cli),
          source: 'local_config',
          defaultModel: configuredDefault ?? models.find((m) => m.isDefault)?.id ?? 'opus',
          defaultEffort: 'high',
          models,
          probedAt: nowIso,
        });
      } else if (harness === 'droid') {
        let configuredDefault: string | undefined;
        let configuredEffort: string | undefined;
        if (credDir) {
          const settingsRaw = await this.readHostFileText(hostId, credDir, 'settings.json');
          if (settingsRaw) {
            try {
              const cfg = JSON.parse(settingsRaw) as { model?: string; reasoningEffort?: string };
              if (typeof cfg.model === 'string' && !isCustomModelId(cfg.model)) {
                configuredDefault = cfg.model.trim();
              }
              if (typeof cfg.reasoningEffort === 'string' && cfg.reasoningEffort.trim()) {
                configuredEffort = cfg.reasoningEffort.trim();
              }
            } catch {
              // ignore
            }
          }
        }
        const builtinFallback: ModelCatalogEntry[] = [
          ...FALLBACK_FACTORY_DROID_MODELS.map((m) => ({
            id: m.id,
            displayName: m.displayName || m.id,
            provider: m.id.startsWith('claude-')
              ? 'anthropic'
              : m.id.startsWith('gpt-')
                ? 'openai'
                : m.id.startsWith('gemini-')
                  ? 'google'
                  : 'factory',
            efforts: m.efforts ? [...m.efforts] : ['low', 'medium', 'high'],
            defaultEffort: m.defaultEffort || 'high',
            supportsImageInput: m.supportsImageInput ?? true,
          })),
          { id: 'claude-opus-4-6', displayName: 'Opus 4.6', provider: 'anthropic', efforts: ['off', 'low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
          { id: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', provider: 'anthropic', efforts: ['off', 'low', 'medium', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
          { id: 'gpt-5.4', displayName: 'GPT-5.4', provider: 'openai', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium', supportsImageInput: true },
          { id: 'claude-fable-5.1', displayName: 'Fable 5.1', provider: 'anthropic', efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', supportsImageInput: true },
        ];
        if (configuredDefault && !builtinFallback.some((m) => m.id.toLowerCase() === configuredDefault!.toLowerCase())) {
          builtinFallback.unshift({
            id: configuredDefault,
            displayName: configuredDefault,
            provider: 'factory',
            efforts: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: configuredEffort || 'high',
            supportsImageInput: true,
            isDefault: true,
          });
        } else if (configuredDefault) {
          for (const m of builtinFallback) {
            if (m.id.toLowerCase() === configuredDefault.toLowerCase()) m.isDefault = true;
          }
        } else {
          builtinFallback[0].isDefault = true;
        }
        out.push({
          harness: 'droid',
          installed: true,
          authenticated: probeAuthenticated(cli),
          source: 'local_config',
          defaultModel: configuredDefault ?? builtinFallback[0].id,
          defaultEffort: configuredEffort ?? 'high',
          models: builtinFallback,
          probedAt: nowIso,
        });
      } else if (harness === 'antigravity') {
        out.push({
          harness: 'antigravity',
          installed: true,
          authenticated: probeAuthenticated(cli),
          source: 'local_config',
          defaultModel: 'gemini-4-neon',
          defaultEffort: 'high',
          models: [
            { id: 'gemini-4-neon', displayName: 'Gemini Neon', provider: 'google', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsImageInput: true, isDefault: true },
            { id: 'gemini-4-carbon', displayName: 'Gemini Carbon', provider: 'google', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsImageInput: true },
            { id: 'gemini-helium', displayName: 'Gemini Helium', provider: 'google', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsImageInput: true },
            { id: 'gemini-4-hydrogen', displayName: 'Gemini Hydrogen', provider: 'google', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', supportsImageInput: true },
            { id: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)', provider: 'google', supportsImageInput: true },
            { id: 'gemini-pro-orchestrator', displayName: 'Orchestrator (Carbon)', provider: 'google', supportsImageInput: true },
            { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', provider: 'anthropic', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsImageInput: true },
            { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', provider: 'anthropic', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', supportsImageInput: true },
          ],
          probedAt: nowIso,
        });
      } else if (harness === 'dsh') {
        out.push({
          harness: 'dsh',
          installed: true,
          authenticated: probeAuthenticated(cli),
          source: 'local_config',
          defaultModel: 'deepseek-official/deepseek-v4-flash',
          defaultEffort: 'high',
          models: [
            { id: 'deepseek-official/deepseek-v4-flash', displayName: 'DeepSeek V4 Flash · DeepSeek API', provider: 'deepseek-official', efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true, isDefault: true },
            { id: 'deepseek-official/deepseek-v4-pro', displayName: 'DeepSeek V4 Pro · DeepSeek API', provider: 'deepseek-official', efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
            { id: 'deepseek-official/deepseek-reasoner', displayName: 'DeepSeek Reasoner · DeepSeek API', provider: 'deepseek-official', efforts: ['low', 'high', 'max'], defaultEffort: 'high', supportsImageInput: false },
            { id: 'deepseek-account/deepseek-flash', displayName: 'DeepSeek Flash · DeepSeek Account', provider: 'deepseek-account', efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high', supportsImageInput: true },
          ],
          probedAt: nowIso,
        });
      }
    }

    return out;
  }

  refreshHostModels(
    hostId: string,
    opts: { harness?: HarnessKind; force?: boolean } = {},
  ): Promise<HarnessModelCatalog[]> {
    const scope = opts.harness ?? '*';
    const flights = this.refreshingHosts.get(hostId) ?? new Map<string, Promise<HarnessModelCatalog[]>>();
    const pending = flights.get(scope);
    if (pending) return pending;
    if (!this.hub.isHostOnline(hostId)) return Promise.resolve([]);
    const generation = ++this.nextProbe;
    const refresh = this.pollHost(hostId, opts, generation).then((catalogs) => {
      const failed = this.failedScopes.get(hostId);
      failed?.delete(scope);
      if (scope === '*' || !failed?.size) this.failedScopes.delete(hostId);
      return catalogs;
    }).catch((err) => {
      const failed = this.failedScopes.get(hostId) ?? new Set<string>();
      failed.add(scope);
      this.failedScopes.set(hostId, failed);
      throw err;
    }).finally(() => {
      flights.delete(scope);
      if (!flights.size) this.refreshingHosts.delete(hostId);
    });
    flights.set(scope, refresh);
    this.refreshingHosts.set(hostId, flights);
    return refresh;
  }

  private async pollHost(
    hostId: string,
    opts: { harness?: HarnessKind; force?: boolean },
    generation: number,
  ): Promise<HarnessModelCatalog[]> {
    let catalogs: HarnessModelCatalog[] = [];
    if (this.hub.hasHostCapability(hostId, 'models.catalog')) {
      let resp: ModelsReportPayload | undefined;
      try {
        resp = await this.hub.requestHost<ModelsReportPayload>(
          hostId,
          createWSFrame<ModelsPollCommand>('models.poll', opts),
          30_000,
        );
      } catch {
        // A disconnected host can fail before the RPC is queued.
      }
      if (Array.isArray(resp?.catalogs)) {
        catalogs = resp.catalogs.filter((cat) => cat?.harness && (!opts.harness || cat.harness === opts.harness));
      } else {
        // A transport failure must not replace a working native catalog with
        // legacy "not installed" entries or built-in defaults.
        const cached = await this.listCatalogs(hostId);
        if (cached.some((cat) => (!opts.harness || cat.harness === opts.harness) && cat.models.length)) {
          throw new Error('Model catalog probe failed');
        }
        catalogs = await this.probeLegacyHostModels(hostId, opts.harness);
        catalogs = catalogs.filter((cat) => cat.models.length > 0);
        if (!catalogs.length) throw new Error('Model catalog probe failed');
      }
    } else {
      catalogs = await this.probeLegacyHostModels(hostId, opts.harness);
    }
    if (catalogs.length) await this.upsertCatalogs(hostId, catalogs, generation);
    return catalogs;
  }

  async listCatalogs(hostId?: string): Promise<StoredHarnessCatalog[]> {
    const rows = hostId
      ? await this.db
          .select()
          .from(modelCatalogs)
          .where(eq(modelCatalogs.hostId, hostId))
          .orderBy(desc(modelCatalogs.updatedAt))
      : await this.db.select().from(modelCatalogs).orderBy(desc(modelCatalogs.updatedAt));

    return rows.map((r) => deserializeCatalog(r.hostId, r.harness, r.modelsJson, r.updatedAt));
  }

  async catalogResponse(hostIds: string[], hostId?: string, harness?: HarnessKind) {
    const all = await this.listCatalogs(hostId);
    const items = harness ? all.filter((cat) => cat.harness === harness) : all;
    const byHost = new Map<string, StoredHarnessCatalog[]>();
    for (const item of items) {
      const group = byHost.get(item.hostId) ?? [];
      group.push(item);
      byHost.set(item.hostId, group);
    }
    const hostStates: Record<string, CatalogStatus> = Object.create(null);
    for (const id of new Set([...hostIds, ...byHost.keys()])) {
      const rows = byHost.get(id) ?? [];
      const flights = this.refreshingHosts.get(id);
      const failures = this.failedScopes.get(id);
      if (rows.some((cat) => cat.models.length > 0)) hostStates[id] = 'ready';
      else if (flights && (!harness || flights.has('*') || flights.has(harness))) hostStates[id] = 'loading';
      else if (
        (failures && (!harness || failures.has('*') || failures.has(harness))) ||
        rows.some((cat) => cat.source === 'error' || cat.error)
      ) hostStates[id] = 'error';
      else hostStates[id] = 'empty';
    }
    const states = Object.values(hostStates);
    const status = states.includes('ready') ? 'ready'
      : states.includes('loading') ? 'loading'
      : states.includes('error') ? 'error' : 'empty';
    return { items, status, hostStates };
  }

  async ensureOnlineHostsPopulated(targetHostId?: string): Promise<string[]> {
    const allHosts = targetHostId
      ? await this.db.select().from(hosts).where(eq(hosts.id, targetHostId))
      : await this.db.select().from(hosts);
    const nowMs = Date.now();
    const online = allHosts.filter((h) => !h.revokedAt && this.hub.isHostOnline(h.id));
    await Promise.allSettled(online.map(async (h) => {
      const existing = await this.listCatalogs(h.id);
      const fullProbe = this.refreshingHosts.get(h.id)?.get('*');
      if (fullProbe) {
        if (!existing.some((cat) => cat.models.length)) await fullProbe;
        return;
      }
      if (!existing.length) {
        await this.refreshHostModels(h.id);
        return;
      }
      const stuckHarnesses = existing.filter((cat) => cat.installed && (cat.source === 'error' || !cat.models.length));
      if (stuckHarnesses.length > 0) {
        const lastTry = this.lastSelfHealAtMs.get(h.id) ?? 0;
        if (nowMs - lastTry >= 60_000) {
          this.lastSelfHealAtMs.set(h.id, nowMs);
          await Promise.allSettled(stuckHarnesses.map((cat) =>
            this.refreshHostModels(h.id, { harness: cat.harness, force: true }),
          ));
        }
      }
    }));
    return online.map((h) => h.id);
  }
}

const refreshSchema = z.object({
  hostId: z.string().min(1).optional(),
  harness: z.enum(HARNESS_KINDS).optional(),
});

export function createModelRoutes(db: AppDb, hub: HostHub, modelService: ModelCatalogService): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.get('/', async (c) => {
    const hostId = c.req.query('hostId')?.trim() || undefined;
    const harness = z.enum(HARNESS_KINDS).optional().safeParse(c.req.query('harness'));
    if (!harness.success) return c.json({ error: 'Invalid harness' }, 400);
    const online = await modelService.ensureOnlineHostsPopulated(hostId);
    return c.json(await modelService.catalogResponse(online, hostId, harness.data));
  });

  router.post('/refresh', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = refreshSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid model refresh payload' }, 400);
    }

    const targetHosts = parsed.data.hostId
      ? await db.select().from(hosts).where(eq(hosts.id, parsed.data.hostId))
      : await db.select().from(hosts);

    const online = targetHosts.filter((h) => !h.revokedAt && hub.isHostOnline(h.id)).map((h) => h.id);
    const results = await Promise.allSettled(online.map((id) =>
      modelService.refreshHostModels(id, { harness: parsed.data.harness, force: true }),
    ));
    const failedHosts = online.filter((_, i) => results[i].status === 'rejected');
    const refreshedHosts = online.length - failedHosts.length;
    const response = await modelService.catalogResponse(online, parsed.data.hostId);
    return c.json({ ok: true, refreshedHosts, failedHosts, ...response });
  });

  return router;
}
