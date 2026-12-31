import type {
  AuditLogItem,
  AuthUser,
  CredentialItem,
  HostItem,
  ModelChannelItem,
  ModelGroupItem,
  PairingCodeResponse,
  ProjectItem,
  QuotaStateItem,
  StoredHarnessCatalogItem,
  WorktreeConfigInspectionItem,
} from '../../../lib/api';
import type { WsPhaseSnapshot } from '../../../lib/wsSupervisor';
import {
  FUZZ_LONG_CJK_TITLE,
  FUZZ_LONG_SUBTITLE,
  FUZZ_RAW_CLI_DIAGNOSTIC,
  FUZZ_RAW_ENUM_VERDICTS,
  FUZZ_UNBROKEN_MODEL_TOKEN,
  fuzzList,
} from '../fuzz';

export const FIXTURE_NOW_ISO = '2026-12-31T01:30:00.000Z';
const RESET_2H_ISO = '2026-12-31T03:30:00.000Z';
const RESET_4D_ISO = '2027-01-04T08:00:00.000Z';
const STALE_3H_ISO = '2026-12-30T22:10:00.000Z';

export const fixtureUser: AuthUser = {
  id: 'usr_owner_visual',
  username: 'gordon',
  displayName: 'Gordon',
  preferences: {
    theme: 'dark',
    themePreset: 'song_zen',
    defaultPermissionLevel: 'auto_in_worktree',
    defaultCloneRootWindows: 'E:/githome',
    defaultCloneRootMac: '~/githome',
    dndEnabled: true,
    dndStart: '23:00',
    dndEnd: '07:30',
  },
  createdAt: '2026-09-01T00:00:00.000Z',
};

export const wsConnected: WsPhaseSnapshot = {
  connected: true,
  phase: 'connected',
  rttMs: 26,
  attempt: 0,
  degraded: false,
};

export const wsOffline: WsPhaseSnapshot = {
  connected: false,
  phase: 'offline',
  rttMs: null,
  attempt: 4,
  degraded: true,
};

export const baseHosts: HostItem[] = [
  {
    id: 'host_mac',
    name: 'MacStudio-M4-Max',
    os: 'darwin',
    arch: 'arm64',
    version: '0.4.40',
    capabilities: [
      'channels.custom',
      'channels.bridge',
      'channels.probe',
      'channels.factory_subscription',
      'quota.codex_meta',
    ],
    online: true,
    lastSeenAt: FIXTURE_NOW_ISO,
    lastAckSeq: 1842,
    metrics: { activeSessions: 3 },
    clis: [
      { kind: 'codex', installed: true, version: '0.38.0' },
      { kind: 'claude', installed: true, version: '2.1.12' },
      { kind: 'droid', installed: true, version: '0.19.4' },
      { kind: 'antigravity', installed: true, version: '1.8.0' },
    ],
    cloneRoot: '~/githome',
    revokedAt: null,
    createdAt: '2026-10-01T08:00:00.000Z',
  },
  {
    id: 'host_win',
    name: 'Win11-Workstation',
    os: 'windows',
    arch: 'amd64',
    version: '0.4.40',
    capabilities: [
      'channels.custom',
      'channels.bridge',
      'channels.probe',
      'channels.factory_subscription',
      'quota.codex_meta',
    ],
    online: true,
    lastSeenAt: FIXTURE_NOW_ISO,
    lastAckSeq: 912,
    metrics: { activeSessions: 1 },
    clis: [
      { kind: 'codex', installed: true, version: '0.38.0' },
      { kind: 'claude', installed: true, version: '2.1.12' },
      { kind: 'dsh', installed: true, version: '1.2.0' },
    ],
    cloneRoot: 'E:/githome',
    revokedAt: null,
    createdAt: '2026-10-12T08:00:00.000Z',
  },
  {
    id: 'host_linux_off',
    name: 'Linux-CI-Runner',
    os: 'linux',
    arch: 'amd64',
    version: '0.4.32',
    capabilities: ['channels.custom'],
    online: false,
    lastSeenAt: STALE_3H_ISO,
    lastAckSeq: 403,
    metrics: { activeSessions: 0 },
    clis: [{ kind: 'claude', installed: true, version: '2.0.9' }],
    cloneRoot: '/srv/worktrees',
    stoppedAt: null,
    revokedAt: null,
    createdAt: '2026-11-01T08:00:00.000Z',
  },
];

export const offlineHosts: HostItem[] = baseHosts.map((h) => ({
  ...h,
  online: false,
  metrics: { activeSessions: 0 },
}));

export const stressHosts: HostItem[] = [
  ...baseHosts,
  {
    id: 'host_sg_prod',
    name: 'SG-Cluster-UltraLongHostname-Primary-Node-04',
    os: 'linux',
    arch: 'arm64',
    version: '0.4.12',
    capabilities: [],
    online: true,
    lastSeenAt: FIXTURE_NOW_ISO,
    lastAckSeq: 2299,
    metrics: { activeSessions: 5 },
    clis: [
      { kind: 'codex', installed: true, version: '0.38.0' },
      { kind: 'claude', installed: true, version: '2.1.12' },
      { kind: 'droid', installed: true, version: '0.19.4' },
      { kind: 'antigravity', installed: true, version: '1.8.0' },
      { kind: 'dsh', installed: true, version: '1.2.0' },
    ],
    cloneRoot: '/mnt/nvme0/workspace/cc-agent-production-repositories/primary',
    revokedAt: null,
    createdAt: '2026-11-15T08:00:00.000Z',
  },
  {
    id: 'host_stopped',
    name: 'MacBook-Air-Travel',
    os: 'darwin',
    arch: 'arm64',
    version: '0.4.40',
    capabilities: ['channels.custom', 'channels.factory_subscription'],
    online: false,
    lastSeenAt: STALE_3H_ISO,
    lastAckSeq: 120,
    metrics: { activeSessions: 0 },
    clis: [{ kind: 'codex', installed: true, version: '0.38.0' }],
    cloneRoot: '~/code',
    stoppedAt: STALE_3H_ISO,
    revokedAt: null,
    createdAt: '2026-12-01T08:00:00.000Z',
  },
];

export const baseChannels: ModelChannelItem[] = [
  {
    id: 'ch_droid_1',
    slug: 'droid-sub-1',
    name: 'Droid 官方订阅主号',
    enabled: true,
    wireProtocol: 'factory_subscription',
    carrierHarness: 'droid',
    authMode: 'bearer',
    baseUrl: 'https://api.factory.ai',
    hasApiKey: true,
    apiKeyMasked: 'fk-a••••92f1',
    customHeaderKeys: [],
    models: [
      { id: 'claude-opus-5-5', displayName: 'Opus 5.5', isDefault: true },
      { id: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5' },
      { id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol' },
      { id: 'deepseek-v4.1-flash-1017', displayName: 'DeepSeek V4.1 Flash' },
    ],
    slotMapping: {},
    budget: {},
    maxOutputTokens: null,
    sortOrder: 0,
    lastProbedAt: FIXTURE_NOW_ISO,
    lastProbeOk: true,
    lastProbeError: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: FIXTURE_NOW_ISO,
    usageSummary: {
      period: 'monthly',
      sessions: 19,
      inputTokens: 820_000,
      outputTokens: 195_000,
      totalTokens: 1_015_000,
      estimatedCostUsd: 0,
      budgetUsedPercent: null,
      status: 'normal',
      factoryPools: {
        accountEmail: 'gordon.dev@studio.example.com',
        orgName: 'Studio Pro',
        sampledAt: FIXTURE_NOW_ISO,
        standard: {
          fiveHourUsedPct: 68,
          fiveHourResetAt: RESET_2H_ISO,
          weeklyUsedPct: 42,
          weeklyResetAt: RESET_4D_ISO,
          monthlyUsedPct: null,
          monthlyResetAt: null,
          effectiveUsedPct: 68,
          effectiveRemainingPct: 32,
          exhausted: false,
          warning: false,
          primaryResetAt: RESET_2H_ISO,
        },
        core: {
          fiveHourUsedPct: 12,
          fiveHourResetAt: RESET_2H_ISO,
          weeklyUsedPct: 18,
          weeklyResetAt: RESET_4D_ISO,
          monthlyUsedPct: null,
          monthlyResetAt: null,
          effectiveUsedPct: 18,
          effectiveRemainingPct: 82,
          exhausted: false,
          warning: false,
          primaryResetAt: RESET_4D_ISO,
        },
      },
    },
  },
  {
    id: 'ch_openrouter',
    slug: 'openrouter-prod',
    name: 'OpenRouter 聚合中转',
    enabled: true,
    wireProtocol: 'openai_chat_completions',
    carrierHarness: 'claude',
    authMode: 'bearer',
    baseUrl: 'https://openrouter.ai/api/v1',
    hasApiKey: true,
    apiKeyMasked: 'sk-or••••7e4b',
    customHeaderKeys: ['HTTP-Referer', 'X-Title'],
    models: [
      { id: 'anthropic/claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', isDefault: true, inputPricePer1M: 3, outputPricePer1M: 15 },
      { id: 'deepseek/deepseek-r1', displayName: 'DeepSeek R1', inputPricePer1M: 0.55, outputPricePer1M: 2.19 },
      { id: 'openai/gpt-5.4', displayName: 'GPT-5.4', inputPricePer1M: 2.5, outputPricePer1M: 10 },
    ],
    slotMapping: { opusModel: 'anthropic/claude-opus-4-6', haikuModel: 'deepseek/deepseek-chat' },
    budget: { period: 'monthly', maxCostUsd: 50, warnAtPercent: 80, autoSwitchOnExceed: true },
    maxOutputTokens: null,
    sortOrder: 1,
    lastProbedAt: FIXTURE_NOW_ISO,
    lastProbeOk: true,
    lastProbeError: null,
    createdAt: '2026-12-03T00:00:00.000Z',
    updatedAt: FIXTURE_NOW_ISO,
    usageSummary: {
      period: 'monthly',
      sessions: 34,
      inputTokens: 2_840_000,
      outputTokens: 610_000,
      totalTokens: 3_450_000,
      estimatedCostUsd: 42.18,
      budgetUsedPercent: 84.3,
      status: 'warning',
    },
  },
  {
    id: 'ch_anthropic_relay',
    slug: 'claude-corp-gateway',
    name: 'Anthropic 企业专线',
    enabled: true,
    wireProtocol: 'anthropic_messages',
    carrierHarness: 'claude',
    authMode: 'x_api_key',
    baseUrl: 'https://claude-gw.internal.example.com/v1',
    hasApiKey: true,
    apiKeyMasked: 'sk-ant••••31cc',
    customHeaderKeys: ['CF-Access-Client-Id'],
    models: [
      { id: 'claude-sonnet-4-6', isDefault: true },
      { id: 'claude-opus-4-6' },
    ],
    slotMapping: {},
    budget: {},
    maxOutputTokens: null,
    sortOrder: 2,
    lastProbedAt: FIXTURE_NOW_ISO,
    lastProbeOk: true,
    lastProbeError: null,
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: FIXTURE_NOW_ISO,
    usageSummary: {
      period: 'monthly',
      sessions: 12,
      inputTokens: 610_000,
      outputTokens: 140_000,
      totalTokens: 750_000,
      estimatedCostUsd: 9.45,
      budgetUsedPercent: null,
      status: 'normal',
    },
  },
  {
    id: 'ch_local_fail',
    slug: 'ollama-lab',
    name: '本地 Ollama 实验网关',
    enabled: false,
    wireProtocol: 'openai_chat_completions',
    carrierHarness: 'codex',
    authMode: 'none',
    baseUrl: 'http://127.0.0.1:11434/v1',
    hasApiKey: false,
    apiKeyMasked: '',
    customHeaderKeys: [],
    models: [{ id: 'qwen2.5-coder:32b', isDefault: true }],
    slotMapping: {},
    budget: {},
    maxOutputTokens: null,
    sortOrder: 3,
    lastProbedAt: STALE_3H_ISO,
    lastProbeOk: false,
    lastProbeError: 'ECONNREFUSED 127.0.0.1:11434 · 本地 Ollama 服务未启动',
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: STALE_3H_ISO,
    usageSummary: {
      period: 'monthly',
      sessions: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      budgetUsedPercent: null,
      status: 'normal',
    },
  },
];

export const stressChannels: ModelChannelItem[] = fuzzList((meta) => {
  const protocols = [
    'factory_subscription',
    'openai_chat_completions',
    'anthropic_messages',
    'openai_responses',
  ] as const;
  const harnesses = ['droid', 'claude', 'codex', 'dsh'] as const;
  const proto = protocols[meta.variant]!;
  const harness = proto === 'factory_subscription' ? 'droid' : harnesses[meta.variant]!;
  const isFactory = proto === 'factory_subscription';
  const hasError = meta.hasDiagnosticError || meta.index === 7;
  const isDisabled = meta.index % 5 === 4;
  const isBudgetWarn = meta.index % 4 === 1;
  const isBudgetExhausted = meta.index === 2 || meta.index === 9;

  return {
    id: `ch_stress_${meta.index}`,
    slug: `stress-channel-${meta.index}`,
    name: meta.isHighEntropy
      ? `[#${meta.index + 1}] ${FUZZ_LONG_CJK_TITLE}`
      : `自定义中转渠道 ${meta.index + 1} · 华东高速节点`,
    enabled: !isDisabled,
    wireProtocol: proto,
    carrierHarness: harness,
    authMode: isFactory ? 'bearer' : meta.index % 3 === 0 ? 'x_api_key' : 'bearer',
    baseUrl: isFactory
      ? 'https://api.factory.ai'
      : meta.isHighEntropy
        ? `https://gateway-asia-northeast-prod-cluster-0${meta.index}.internal.corp.example.com/v1/compat/router/stream`
        : `https://relay-${meta.index}.example.com/v1`,
    hasApiKey: true,
    apiKeyMasked: isFactory ? `fk-s••••${1000 + meta.index}` : `sk-p••••${2000 + meta.index}`,
    customHeaderKeys:
      meta.index % 2 === 0 && !isFactory
        ? ['CF-Access-Client-Id', 'X-Title', 'X-Workspace-Trace-Id']
        : [],
    models: [
      {
        id: meta.isHighEntropy ? FUZZ_UNBROKEN_MODEL_TOKEN : `gpt-5.4-preview-${meta.index}`,
        displayName: meta.isHighEntropy ? FUZZ_UNBROKEN_MODEL_TOKEN : `Model ${meta.index}`,
        isDefault: true,
      },
      { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' },
      { id: 'deepseek-v4.1-flash-1017', displayName: 'DeepSeek V4.1' },
    ],
    slotMapping: {},
    budget:
      isBudgetWarn || isBudgetExhausted
        ? { period: 'monthly', maxCostUsd: 100, warnAtPercent: 80, autoSwitchOnExceed: true }
        : {},
    maxOutputTokens: null,
    sortOrder: meta.index,
    lastProbedAt: FIXTURE_NOW_ISO,
    lastProbeOk: hasError ? false : true,
    lastProbeError: hasError
      ? `${FUZZ_RAW_CLI_DIAGNOSTIC} [${FUZZ_RAW_ENUM_VERDICTS[meta.index % FUZZ_RAW_ENUM_VERDICTS.length]}]`
      : null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: FIXTURE_NOW_ISO,
    usageSummary: {
      period: 'monthly',
      sessions: 8 + meta.index * 3,
      inputTokens: 450_000 + meta.index * 120_000,
      outputTokens: 110_000 + meta.index * 35_000,
      totalTokens: 560_000 + meta.index * 155_000,
      estimatedCostUsd: isBudgetExhausted ? 102.4 : isBudgetWarn ? 86.2 : 14.5 + meta.index,
      budgetUsedPercent: isBudgetExhausted ? 100 : isBudgetWarn ? 86 : null,
      status: isBudgetExhausted ? 'exhausted' : isBudgetWarn ? 'warning' : 'normal',
      ...(isFactory
        ? {
            factoryPools: {
              accountEmail: `team-account-long-alias-${meta.index}@enterprise-workspace.example.com`,
              orgName: 'Enterprise Multi-Host Org',
              sampledAt: FIXTURE_NOW_ISO,
              standard: {
                fiveHourUsedPct: meta.index === 0 ? 100 : 78,
                fiveHourResetAt: RESET_2H_ISO,
                weeklyUsedPct: 64,
                weeklyResetAt: RESET_4D_ISO,
                monthlyUsedPct: null,
                monthlyResetAt: null,
                effectiveUsedPct: meta.index === 0 ? 100 : 78,
                effectiveRemainingPct: meta.index === 0 ? 0 : 22,
                exhausted: meta.index === 0,
                warning: meta.index !== 0,
                primaryResetAt: RESET_2H_ISO,
              },
              core: {
                fiveHourUsedPct: 24,
                fiveHourResetAt: RESET_2H_ISO,
                weeklyUsedPct: 31,
                weeklyResetAt: RESET_4D_ISO,
                monthlyUsedPct: null,
                monthlyResetAt: null,
                effectiveUsedPct: 31,
                effectiveRemainingPct: 69,
                exhausted: false,
                warning: false,
                primaryResetAt: RESET_4D_ISO,
              },
            },
          }
        : {}),
    },
  };
}, 24);

export const baseQuotas: QuotaStateItem[] = [
  {
    id: 'q_mac_codex',
    hostId: 'host_mac',
    harness: 'codex',
    modelKey: 'codex-account',
    usedPercent: 28,
    status: 'normal',
    resetAt: RESET_2H_ISO,
    source: 'active_rpc',
    detail: {
      sampledAt: FIXTURE_NOW_ISO,
      accountMetaSampledAt: FIXTURE_NOW_ISO,
      planType: 'pro',
      accountEmail: 'gordon@studio.example.com',
      accountType: 'chatgpt',
      workspaceName: 'CC-AGENT Core',
      primaryWindowMinutes: 300,
      secondaryUsedPercent: 41,
      secondaryResetAt: RESET_4D_ISO,
      secondaryWindowMinutes: 10080,
      resetCredits: {
        availableCount: 2,
        credits: [
          {
            id: 'rc_1',
            title: '5h 限流重置卡',
            status: 'available',
            grantedAt: '2026-12-01T00:00:00.000Z',
            expiresAt: '2027-01-31T00:00:00.000Z',
          },
        ],
      },
    },
    updatedAt: FIXTURE_NOW_ISO,
  },
  {
    id: 'q_mac_claude',
    hostId: 'host_mac',
    harness: 'claude',
    modelKey: 'claude-account',
    usedPercent: 86,
    status: 'warning',
    resetAt: RESET_2H_ISO,
    source: 'active_rpc',
    detail: {
      sampledAt: FIXTURE_NOW_ISO,
      primaryWindowMinutes: 300,
      secondaryUsedPercent: 52,
      secondaryResetAt: RESET_4D_ISO,
      secondaryWindowMinutes: 10080,
    },
    updatedAt: FIXTURE_NOW_ISO,
  },
  {
    id: 'q_mac_droid_passive',
    hostId: 'host_mac',
    harness: 'droid',
    modelKey: 'channel:ch_droid_1',
    usedPercent: 100,
    status: 'exhausted',
    resetAt: RESET_2H_ISO,
    source: 'passive_event',
    detail: { sampledAt: FIXTURE_NOW_ISO },
    updatedAt: FIXTURE_NOW_ISO,
  },
  {
    id: 'q_win_codex',
    hostId: 'host_win',
    harness: 'codex',
    modelKey: 'codex-account',
    usedPercent: 14,
    status: 'normal',
    resetAt: RESET_2H_ISO,
    source: 'active_rpc',
    detail: {
      sampledAt: STALE_3H_ISO,
      planType: 'plus',
      accountEmail: 'win-dev@studio.example.com',
      primaryWindowMinutes: 300,
      secondaryUsedPercent: 19,
      secondaryResetAt: RESET_4D_ISO,
      secondaryWindowMinutes: 10080,
    },
    updatedAt: STALE_3H_ISO,
  },
  {
    id: 'q_win_claude',
    hostId: 'host_win',
    harness: 'claude',
    modelKey: 'channel:ch_openrouter',
    usedPercent: 84,
    status: 'warning',
    resetAt: RESET_4D_ISO,
    source: 'soft_budget',
    detail: { sampledAt: FIXTURE_NOW_ISO },
    updatedAt: FIXTURE_NOW_ISO,
  },
];

export const stressQuotas: QuotaStateItem[] = fuzzList((meta) => {
  const targetHost = stressHosts[meta.index % 4]!;
  const harnesses = ['codex', 'claude', 'droid', 'antigravity', 'dsh'] as const;
  const harness = harnesses[meta.index % harnesses.length]!;
  const exhausted = meta.variant === 0;
  const warning = meta.variant === 1;
  const isChan = meta.index % 3 === 1;
  return {
    id: `q_stress_${meta.index}`,
    hostId: targetHost.id,
    harness,
    modelKey: isChan
      ? `channel:ch_stress_${meta.index}`
      : meta.isHighEntropy
        ? FUZZ_UNBROKEN_MODEL_TOKEN
        : `${harness}-account-${meta.index}`,
    usedPercent: exhausted ? 100 : warning ? 88 : 22 + (meta.index % 45),
    status: exhausted ? 'exhausted' : warning ? 'warning' : 'normal',
    resetAt: RESET_2H_ISO,
    source: exhausted ? 'passive_event' : isChan ? 'soft_budget' : 'active_rpc',
    detail: {
      sampledAt: meta.index % 4 === 2 ? STALE_3H_ISO : FIXTURE_NOW_ISO,
      primaryWindowMinutes: 300,
      secondaryUsedPercent: exhausted ? 100 : 48,
      secondaryResetAt: RESET_4D_ISO,
      secondaryWindowMinutes: 10080,
      ...(harness === 'codex'
        ? {
            planType: 'pro',
            accountEmail: `codex-node-${meta.index}@enterprise.example.com`,
            accountMetaSampledAt: FIXTURE_NOW_ISO,
          }
        : {}),
    },
    updatedAt: FIXTURE_NOW_ISO,
  };
}, 24);

export const baseGroups: ModelGroupItem[] = [
  {
    id: 'grp_frontier',
    slug: 'frontier-coding',
    name: '旗舰编码等价组',
    kind: 'equivalence',
    members: [
      { harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
      { harness: 'claude', channelId: null, model: 'claude-opus-4-6', effort: 'high' },
      { harness: 'droid', channelId: 'ch_droid_1', model: 'claude-opus-5-5', effort: 'high' },
    ],
  },
  {
    id: 'grp_fast',
    slug: 'fast-triage',
    name: '高速巡检等价组',
    kind: 'equivalence',
    members: [
      { harness: 'claude', channelId: 'ch_openrouter', model: 'deepseek/deepseek-r1', effort: 'medium' },
      { harness: 'codex', channelId: null, model: 'gpt-5.3-codex', effort: 'medium' },
    ],
  },
  {
    id: 'grp_fallback',
    slug: 'default-fallback',
    name: '默认限流备选链',
    kind: 'fallback_chain',
    members: [
      { harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
      { harness: 'claude', channelId: null, model: 'claude-sonnet-4-6', effort: 'high' },
      { harness: 'claude', channelId: 'ch_openrouter', model: 'anthropic/claude-sonnet-4-6', effort: 'high' },
      { harness: 'droid', channelId: 'ch_droid_1', model: 'deepseek-v4.1-flash-1017', effort: 'medium' },
    ],
  },
];

export const stressGroups: ModelGroupItem[] = [
  {
    id: 'grp_s_frontier',
    slug: 'frontier-coding',
    name: `旗舰编码跨主机等价组 · ${FUZZ_LONG_CJK_TITLE.slice(0, 26)}`,
    kind: 'equivalence',
    members: [
      { harness: 'antigravity', channelId: null, model: FUZZ_UNBROKEN_MODEL_TOKEN, effort: 'xhigh' },
      { harness: 'claude', channelId: 'ch_stress_0', model: FUZZ_UNBROKEN_MODEL_TOKEN, effort: 'high' },
      { harness: 'droid', channelId: 'ch_deleted_legacy_999', model: 'claude-opus-5-5-thinking-20261230', effort: 'high' },
      { harness: 'codex', channelId: 'ch_stress_4', model: 'gpt-6.2-sol-enterprise-preview', effort: 'medium' },
    ],
  },
  {
    id: 'grp_s_fallback',
    slug: 'default-fallback',
    name: '默认限流自动兜底备选链（高熵多渠道顺序）',
    kind: 'fallback_chain',
    members: [
      { harness: 'codex', channelId: null, model: FUZZ_UNBROKEN_MODEL_TOKEN, effort: 'xhigh' },
      { harness: 'claude', channelId: 'ch_stress_1', model: 'anthropic/claude-opus-4-6-20261230', effort: 'high' },
      { harness: 'droid', channelId: 'ch_stress_0', model: 'claude-opus-5-5', effort: 'high' },
      { harness: 'claude', channelId: 'ch_stress_4', model: 'deepseek/deepseek-v4.1-flash-1017', effort: 'medium' },
      { harness: 'dsh', channelId: 'ch_stress_3', model: 'deepseek-reasoner-r2-long-context', effort: 'high' },
      { harness: 'droid', channelId: 'ch_deleted_missing', model: 'gpt-6.2-sol', effort: 'high' },
    ],
  },
];

export const baseCatalogs: StoredHarnessCatalogItem[] = [
  {
    hostId: 'host_mac',
    harness: 'codex',
    installed: true,
    source: 'live',
    probedAt: FIXTURE_NOW_ISO,
    updatedAt: FIXTURE_NOW_ISO,
    models: [
      { id: 'gpt-5.4', displayName: 'GPT-5.4' },
      { id: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex' },
      { id: 'o3', displayName: 'o3' },
      { id: 'o4-mini', displayName: 'o4-mini' },
    ],
  },
  {
    hostId: 'host_mac',
    harness: 'claude',
    installed: true,
    source: 'live',
    probedAt: FIXTURE_NOW_ISO,
    updatedAt: FIXTURE_NOW_ISO,
    models: [
      { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' },
      { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' },
      { id: 'claude-haiku-4-5', displayName: 'Claude Haiku 4.5' },
    ],
  },
  {
    hostId: 'host_mac',
    harness: 'antigravity',
    installed: true,
    source: 'live',
    probedAt: FIXTURE_NOW_ISO,
    updatedAt: FIXTURE_NOW_ISO,
    models: Array.from({ length: 18 }, (_, i) => ({
      id: `antigravity-gemini-model-tier-${i + 1}`,
      displayName: `Gemini Tier ${i + 1}`,
    })),
  },
  {
    hostId: 'host_win',
    harness: 'codex',
    installed: true,
    source: 'live',
    probedAt: FIXTURE_NOW_ISO,
    updatedAt: FIXTURE_NOW_ISO,
    models: [
      { id: 'gpt-5.4', displayName: 'GPT-5.4' },
      { id: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex' },
    ],
  },
  {
    hostId: 'host_linux_off',
    harness: 'claude',
    installed: true,
    source: 'cached',
    probedAt: STALE_3H_ISO,
    updatedAt: STALE_3H_ISO,
    models: [],
    error: '宿主机当前离线，尚未拉取到最新模型快照',
  },
];

export const stressCatalogs: StoredHarnessCatalogItem[] = fuzzList((meta) => {
  const harnesses = ['codex', 'claude', 'droid', 'antigravity', 'dsh'] as const;
  const host = stressHosts[meta.index % stressHosts.length]!;
  const harness =
    harnesses[(meta.index + Math.floor(meta.index / stressHosts.length)) % harnesses.length]!;
  const isError = meta.hasDiagnosticError || meta.index === 11;
  return {
    hostId: host.id,
    harness,
    installed: true,
    source: isError ? 'error' : meta.index % 3 === 0 ? 'live' : 'cached',
    probedAt: meta.index % 2 === 0 ? FIXTURE_NOW_ISO : STALE_3H_ISO,
    updatedAt: meta.index % 2 === 0 ? FIXTURE_NOW_ISO : STALE_3H_ISO,
    models: isError
      ? []
      : Array.from({ length: 24 }, (_, mIdx) => ({
          id:
            mIdx === 0 && meta.isHighEntropy
              ? FUZZ_UNBROKEN_MODEL_TOKEN
              : `${harness}/model-snapshot-${meta.index}-${mIdx + 1}-20261231`,
          displayName: `Model ${mIdx + 1}`,
        })),
    error: isError ? `${FUZZ_RAW_CLI_DIAGNOSTIC} (INFRA_ERROR)` : undefined,
  };
}, 22);

export const fixtureProjects: ProjectItem[] = [
  {
    id: 'proj_cc',
    hostId: 'host_mac',
    name: 'CC-AGENT',
    repoPath: '/Users/gordon/githome/CC-AGENT',
    defaultBranch: 'main',
    defaultPermissionLevel: 'auto_in_worktree',
    safeCommands: ['pnpm test'],
    createdAt: '2026-10-01T00:00:00.000Z',
  },
  {
    id: 'proj_pay',
    hostId: 'host_win',
    name: 'payments-gateway-service',
    repoPath: 'E:/githome/payments-gateway-service',
    defaultBranch: 'main',
    defaultPermissionLevel: null,
    safeCommands: ['go test ./...'],
    createdAt: '2026-10-15T00:00:00.000Z',
  },
];

export const fixtureWorktreeInspection: WorktreeConfigInspectionItem = {
  repoPath: '/Users/gordon/githome/CC-AGENT',
  configSource: 'cc-agent.yaml',
  sharedDirectories: ['node_modules', '.pnpm-store'],
  includePatterns: ['.env.local'],
  setupCommands: ['pnpm install --frozen-lockfile', 'pnpm protocol:gen'],
  setupHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  setupApproved: false,
};

export const fixtureCredentials: CredentialItem[] = [
  {
    id: 'cred_pk_1',
    kind: 'passkey',
    label: 'MacBook Pro Touch ID',
    credentialId: 'pk_mac_01',
    transports: ['internal'],
    lastUsedAt: FIXTURE_NOW_ISO,
    createdAt: '2026-10-01T08:00:00.000Z',
  },
  {
    id: 'cred_pk_2',
    kind: 'passkey',
    label: 'iPhone 16 Pro Face ID',
    credentialId: 'pk_ios_02',
    transports: ['hybrid', 'internal'],
    lastUsedAt: STALE_3H_ISO,
    createdAt: '2026-11-12T10:00:00.000Z',
  },
  {
    id: 'cred_totp',
    kind: 'totp',
    label: 'Authenticator TOTP',
    credentialId: null,
    transports: [],
    lastUsedAt: null,
    createdAt: '2026-09-01T00:00:00.000Z',
  },
  {
    id: 'cred_rc',
    kind: 'recovery_codes',
    label: '一次性恢复码',
    credentialId: null,
    transports: [],
    remainingRecoveryCodes: 8,
    lastUsedAt: null,
    createdAt: '2026-09-01T00:00:00.000Z',
  },
];

export const fixtureAuditLogs: AuditLogItem[] = fuzzList((meta) => ({
  id: `aud_${meta.index}`,
  actor: 'gordon',
  action: ['channel.update', 'host.pair', 'quota.refresh', 'auth.passkey.verify'][meta.variant]!,
  targetType: ['model_channel', 'host', 'quota', 'credential'][meta.variant]!,
  targetId: `tgt_${1000 + meta.index}_long_identifier`,
  detail: {
    summary: meta.isHighEntropy ? FUZZ_LONG_SUBTITLE : '操作完成',
    hostId: 'host_mac',
    latencyMs: 42 + meta.index * 5,
  },
  ip: `100.64.0.${10 + meta.index}`,
  userAgent: 'Mozilla/5.0',
  createdAt: FIXTURE_NOW_ISO,
}), 16);

export const fixturePairingCode: PairingCodeResponse = {
  id: 'pair_fixture_01',
  code: 'CC9K-4821',
  expiresAt: new Date(Date.now() + 8 * 60 * 1000 + 42 * 1000).toISOString(),
  cliCommand: 'cc-host pair --server https://cloud.cc-agent.example.com --code CC9K-4821 --name MacMini-Edge-01',
};

export const stressHosts24: HostItem[] = fuzzList((meta) => {
  const osList = ['darwin', 'windows', 'linux', 'darwin'] as const;
  const archList = ['arm64', 'amd64', 'amd64', 'arm64'] as const;
  const os = osList[meta.variant]!;
  const arch = archList[meta.variant]!;
  const isRevoked = meta.index === 17 || meta.index === 22;
  const isStopped = !isRevoked && (meta.index === 4 || meta.index === 11 || meta.index === 19);
  const isOffline = !isRevoked && !isStopped && meta.index % 5 === 3;
  const isOnline = !isRevoked && !isStopped && !isOffline;
  const needsUpgrade = !isRevoked && meta.index % 3 === 0;
  const activeSessions = isOnline ? (meta.index % 4 === 0 ? 4 : meta.index % 3 === 1 ? 2 : 0) : 0;

  return {
    id: `host_stress_${meta.index}`,
    name: meta.isHighEntropy
      ? `[#${meta.index + 1}] SG-Cluster-UltraLongHostname-Primary-Node-${meta.index + 1}-Prod-EastAsia`
      : `DevNode-${String(meta.index + 1).padStart(2, '0')}-${os === 'darwin' ? 'MacStudio' : os === 'windows' ? 'Win11' : 'LinuxCI'}`,
    os,
    arch,
    version: needsUpgrade ? '0.4.12' : '0.4.40',
    capabilities: needsUpgrade
      ? ['channels.custom']
      : [
          'channels.custom',
          'channels.bridge',
          'channels.probe',
          'channels.factory_subscription',
          'quota.codex_meta',
        ],
    online: isOnline,
    lastSeenAt: isOnline ? FIXTURE_NOW_ISO : STALE_3H_ISO,
    lastAckSeq: 1200 + meta.index * 73,
    metrics: { activeSessions },
    clis: [
      { kind: 'codex', installed: true, version: '0.38.0' },
      { kind: 'claude', installed: true, version: '2.1.12' },
      ...(meta.index % 2 === 0 ? [{ kind: 'droid' as const, installed: true, version: '0.19.4' }] : []),
      ...(meta.index % 3 !== 2 ? [{ kind: 'antigravity' as const, installed: true, version: '1.8.0' }] : []),
      ...(meta.index % 4 === 0 ? [{ kind: 'dsh' as const, installed: true, version: '1.2.0' }] : []),
    ],
    cloneRoot: meta.isHighEntropy
      ? `/mnt/nvme0/workspace/cc-agent-production-repositories/cluster-node-${meta.index + 1}/active-worktrees`
      : os === 'windows'
        ? `E:/githome/node-${meta.index + 1}`
        : `~/githome/node-${meta.index + 1}`,
    stoppedAt: isStopped ? STALE_3H_ISO : null,
    revokedAt: isRevoked ? STALE_3H_ISO : null,
    createdAt: '2026-11-01T08:00:00.000Z',
  };
}, 24);

export const stressCredentials: CredentialItem[] = [
  ...fuzzList(
    (meta) => ({
      id: `cred_stress_pk_${meta.index}`,
      kind: 'passkey' as const,
      label: meta.isHighEntropy
        ? `[#${meta.index + 1}] YubiKey-5C-NFC-Hardware-Security-Key-Enterprise-Workstation-Backup`
        : `开发机 Passkey 凭证 #${meta.index + 1} (${['macOS Touch ID', 'iPhone Face ID', 'Windows Hello', 'Linux FIDO2'][meta.variant]})`,
      credentialId: `pk_stress_${1000 + meta.index}`,
      transports: ['internal', 'hybrid'],
      lastUsedAt: meta.index % 2 === 0 ? FIXTURE_NOW_ISO : STALE_3H_ISO,
      createdAt: '2026-10-01T08:00:00.000Z',
    }),
    10,
  ),
  {
    id: 'cred_stress_totp',
    kind: 'totp',
    label: '1Password Authenticator TOTP（主备用）',
    credentialId: null,
    transports: [],
    lastUsedAt: FIXTURE_NOW_ISO,
    createdAt: '2026-09-01T00:00:00.000Z',
  },
  {
    id: 'cred_stress_rc',
    kind: 'recovery_codes',
    label: '一次性紧急恢复码',
    credentialId: null,
    transports: [],
    remainingRecoveryCodes: 2,
    lastUsedAt: null,
    createdAt: '2026-09-01T00:00:00.000Z',
  },
];

export const stressAuditLogs: AuditLogItem[] = fuzzList((meta) => {
  const actions = [
    'auth.passkey.verify_succeeded',
    'host.token.revoked',
    'channel.custom.updated',
    'worktree.setup_hash.approved',
    'quota.passive_lock.cleared',
    'session.remote.dispatched',
  ] as const;
  const targets = ['credential', 'host', 'model_channel', 'project', 'quota', 'session'] as const;
  const idx = meta.index % actions.length;
  return {
    id: `aud_stress_${meta.index}`,
    actor: meta.index % 5 === 0 ? 'system:watchdog' : 'gordon',
    action: actions[idx]!,
    targetType: targets[idx]!,
    targetId: meta.isHighEntropy
      ? `tgt_${meta.index}_ultra_long_resource_identifier_prod_asia_northeast_01`
      : `tgt_${2000 + meta.index}`,
    detail: {
      summary: meta.isHighEntropy ? FUZZ_LONG_CJK_TITLE : `审计追踪事件 #${meta.index + 1}`,
      hostId: `host_stress_${meta.index % 5}`,
      diagnostic: meta.hasDiagnosticError ? FUZZ_RAW_CLI_DIAGNOSTIC : undefined,
      latencyMs: 38 + meta.index * 4,
    },
    ip: meta.isHighEntropy ? '2409:8a55:1c20:8f40::1a2b:3c4d' : `100.64.1.${10 + meta.index}`,
    userAgent: 'Mozilla/5.0',
    createdAt: FIXTURE_NOW_ISO,
  };
}, 40);
