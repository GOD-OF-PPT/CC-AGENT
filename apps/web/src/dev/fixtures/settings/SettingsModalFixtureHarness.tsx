import { useEffect, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import type {
  AuditLogItem,
  CredentialItem,
  HostItem,
  ModelChannelItem,
  ModelGroupItem,
  ProjectItem,
  QuotaStateItem,
  StoredHarnessCatalogItem,
  WorktreeConfigInspectionItem,
} from '../../../lib/api';
import type { ThemeMode, ThemePreset } from '../../../lib/theme';
import { SettingsModal, type SettingsModalTab } from '../../../features/modals/SettingsModal';
import {
  baseCatalogs,
  baseChannels,
  baseGroups,
  baseHosts,
  baseQuotas,
  fixtureAuditLogs,
  fixtureCredentials,
  fixturePairingCode,
  fixtureProjects,
  fixtureUser,
  fixtureWorktreeInspection,
  offlineHosts,
  stressAuditLogs,
  stressCatalogs,
  stressChannels,
  stressCredentials,
  stressGroups,
  stressHosts,
  stressHosts24,
  stressQuotas,
  wsConnected,
  wsOffline,
} from './settingsFixtureData';
import './settings-fixture.css';

interface MockApiState {
  quotasMode: 'ready' | 'loading' | 'error';
  securityMode: 'ready' | 'loading' | 'error' | 'empty';
  quotas: QuotaStateItem[];
  groups: ModelGroupItem[];
  credentials: CredentialItem[];
  auditLogs: AuditLogItem[];
  worktreeConfig: WorktreeConfigInspectionItem;
}

const activeMockApi: { current: MockApiState } = {
  current: {
    quotasMode: 'ready',
    securityMode: 'ready',
    quotas: baseQuotas,
    groups: baseGroups,
    credentials: fixtureCredentials,
    auditLogs: fixtureAuditLogs,
    worktreeConfig: fixtureWorktreeInspection,
  },
};

let fetchMockInstalled = false;

function ensureFixtureFetchMock() {
  if (fetchMockInstalled || typeof window === 'undefined') return;
  fetchMockInstalled = true;
  const origFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    let pathname = rawUrl;
    try {
      pathname = new URL(rawUrl, window.location.origin).pathname;
    } catch {
      // keep raw path
    }
    if (!pathname.startsWith('/api/')) {
      return origFetch(input, init);
    }

    const mock = activeMockApi.current;
    const jsonResp = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });

    if (pathname === '/api/quotas') {
      if (mock.quotasMode === 'loading') {
        return new Promise<Response>(() => {
          // Intentionally unresolved for deterministic loading-state snapshot
        });
      }
      if (mock.quotasMode === 'error') {
        return jsonResp({ error: '无法连接配额采样服务（503 Service Unavailable）' }, 503);
      }
      return jsonResp({ items: mock.quotas, groups: mock.groups });
    }
    if (pathname === '/api/quotas/refresh') {
      return jsonResp({ ok: true, polledHosts: 2 });
    }
    if (pathname.startsWith('/api/quotas/')) {
      return jsonResp({ ok: true });
    }
    if (pathname === '/api/auth/credentials') {
      if (mock.securityMode === 'loading') {
        return new Promise<Response>(() => {});
      }
      if (mock.securityMode === 'error') {
        return jsonResp({ error: '无法连接认证服务（503 Service Unavailable）' }, 503);
      }
      return jsonResp({ items: mock.securityMode === 'empty' ? [] : mock.credentials });
    }
    if (pathname.startsWith('/api/audit-logs') || pathname.startsWith('/api/auth/audit-logs')) {
      if (mock.securityMode === 'loading') {
        return new Promise<Response>(() => {});
      }
      if (mock.securityMode === 'error') {
        return jsonResp({ error: '无法连接安全审计服务（503 Service Unavailable）' }, 503);
      }
      return jsonResp({ items: mock.securityMode === 'empty' ? [] : mock.auditLogs });
    }
    if (pathname.includes('/worktree-config')) {
      return jsonResp(mock.worktreeConfig);
    }
    if (pathname === '/api/hosts/pairing-codes' && (init?.method || 'GET').toUpperCase() === 'POST') {
      return jsonResp(fixturePairingCode);
    }
    if (pathname.startsWith('/api/hosts/pairing-codes/')) {
      return jsonResp({ status: 'ready' });
    }
    if (pathname === '/api/auth/preferences') {
      return jsonResp({ preferences: fixtureUser.preferences });
    }
    if (pathname === '/api/model-channels/probe') {
      return jsonResp({
        ok: true,
        executedVia: 'MacStudio-M4-Max',
        latencyMs: 142,
        inferenceOk: true,
        inferencePreview: 'OK',
        discoveredModels: [
          { id: 'anthropic/claude-opus-4-6', displayName: 'Claude Opus 4.6' },
          { id: 'anthropic/claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' },
          { id: 'deepseek/deepseek-r1', displayName: 'DeepSeek R1' },
          { id: 'openai/gpt-5.4', displayName: 'GPT-5.4' },
        ],
      });
    }
    if (pathname.startsWith('/api/model-channels')) {
      return jsonResp({ ok: true, items: baseChannels });
    }
    return jsonResp({ ok: true, items: [] });
  };
}

export interface SettingsScenario {
  id: string;
  title: string;
  description?: string;
  initialTab: SettingsModalTab;
  initialSubTab?: 'channels' | 'quotas' | 'catalogs';
  initialSecuritySubTab?: 'creds' | 'audit';
  openChannelForm?: boolean;
  emptyChannels?: boolean;
  emptyHosts?: boolean;
  openPairingWithCode?: boolean;
  openHostsPrefs?: boolean;
  openWorktreePanel?: boolean;
  openPwaGuide?: boolean;
  securityMode?: 'ready' | 'loading' | 'error' | 'empty';
  stressSecurity?: boolean;
  stressHostsCount24?: boolean;
  offline?: boolean;
  quotasMode?: 'ready' | 'loading' | 'error';
  stress?: boolean;
  constrained?: boolean;
  viewport?: 'desktop' | 'mobile' | 'both';
}

export const settingsScenarios: SettingsScenario[] = [
  {
    id: 'channels-ready',
    title: '模型与配额 · 自定义渠道（就绪）',
    initialTab: 'models',
    initialSubTab: 'channels',
  },
  {
    id: 'channels-empty',
    title: '模型与配额 · 自定义渠道（空态预设）',
    initialTab: 'models',
    initialSubTab: 'channels',
    emptyChannels: true,
  },
  {
    id: 'channels-form',
    title: '模型与配额 · 渠道编辑表单',
    initialTab: 'models',
    initialSubTab: 'channels',
    openChannelForm: true,
  },
  {
    id: 'stress-channels',
    title: '高熵压力 · 24 条自定义渠道与报错',
    initialTab: 'models',
    initialSubTab: 'channels',
    stress: true,
  },
  {
    id: 'quotas-ready',
    title: '模型与配额 · 实时额度与切换（就绪）',
    initialTab: 'quotas',
    initialSubTab: 'quotas',
  },
  {
    id: 'quotas-loading',
    title: '模型与配额 · 实时额度（加载态）',
    initialTab: 'quotas',
    initialSubTab: 'quotas',
    quotasMode: 'loading',
  },
  {
    id: 'quotas-error',
    title: '模型与配额 · 额度失败与离线（错误态）',
    initialTab: 'quotas',
    initialSubTab: 'quotas',
    quotasMode: 'error',
    offline: true,
  },
  {
    id: 'stress-quotas',
    title: '高熵压力 · 24 条额度快照与备选链',
    initialTab: 'quotas',
    initialSubTab: 'quotas',
    stress: true,
  },
  {
    id: 'catalogs-ready',
    title: '模型与配额 · 主机模型目录（就绪）',
    initialTab: 'models',
    initialSubTab: 'catalogs',
  },
  {
    id: 'stress-catalogs',
    title: '高熵压力 · 22 组主机目录 × 24 模型',
    initialTab: 'models',
    initialSubTab: 'catalogs',
    stress: true,
  },
  {
    id: 'constrained-models',
    title: '受限容器 (744px) · 高熵渠道防溢出',
    initialTab: 'models',
    initialSubTab: 'channels',
    stress: true,
    constrained: true,
    viewport: 'desktop',
  },
  {
    id: 'sibling-hosts',
    title: '同级 Tab 2 · 宿主机与连接',
    initialTab: 'hosts',
  },
  {
    id: 'sibling-appearance',
    title: '同级 Tab 3 · 外观与偏好',
    initialTab: 'appearance',
  },
  {
    id: 'sibling-security',
    title: '同级 Tab 4 · 安全与审计',
    initialTab: 'security',
  },
];

export interface SettingsFixtureRenderProps {
  scenario: SettingsScenario;
  tab: SettingsModalTab;
  onTabChange: (t: SettingsModalTab) => void;
  hosts: HostItem[];
  quotas: QuotaStateItem[] | undefined;
  projects: ProjectItem[];
  modelCatalogs: StoredHarnessCatalogItem[];
  modelChannels: ModelChannelItem[];
  theme: ThemeMode;
  themePreset: ThemePreset;
  onToggleTheme: () => void;
  onSelectThemePreset: (preset: ThemePreset) => void;
}

export function SettingsModalFixtureHarness({
  scenario,
  renderModal,
}: {
  scenario: SettingsScenario;
  renderModal?: (props: SettingsFixtureRenderProps) => ReactNode;
}) {
  ensureFixtureFetchMock();

  const hosts = scenario.emptyHosts
    ? []
    : scenario.stressHostsCount24
      ? stressHosts24
      : scenario.offline
        ? offlineHosts
        : scenario.stress
          ? stressHosts
          : baseHosts;
  const channels = scenario.emptyChannels
    ? []
    : scenario.stress
      ? stressChannels
      : baseChannels;
  const catalogs = scenario.stress ? stressCatalogs : baseCatalogs;
  const quotasForApi = scenario.stress ? stressQuotas : baseQuotas;
  const groupsForApi = scenario.stress ? stressGroups : baseGroups;
  const liveQuotasProp =
    scenario.quotasMode === 'loading' || scenario.quotasMode === 'error'
      ? undefined
      : quotasForApi;

  // Update mock API synchronously before children mount so useEffect fetches see exact scenario data
  activeMockApi.current = {
    quotasMode: scenario.quotasMode ?? 'ready',
    securityMode: scenario.securityMode ?? 'ready',
    quotas: quotasForApi,
    groups: groupsForApi,
    credentials: scenario.stressSecurity ? stressCredentials : fixtureCredentials,
    auditLogs: scenario.stressSecurity ? stressAuditLogs : fixtureAuditLogs,
    worktreeConfig: fixtureWorktreeInspection,
  };

  const stageRef = useRef<HTMLDivElement | null>(null);
  const [tab, setTab] = useState<SettingsModalTab>(scenario.initialTab);
  const [user, setUser] = useState(fixtureUser);
  const [projects, setProjects] = useState(fixtureProjects);
  const [theme, setTheme] = useState<ThemeMode>(() =>
    document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark',
  );
  const [themePreset, setThemePreset] = useState<ThemePreset>(() => {
    const raw = document.documentElement.getAttribute('data-theme-preset');
    return raw === 'classic' || raw === 'monochrome' ? raw : 'song_zen';
  });

  // Switch sub-tab / open channel form deterministically when scenario requires it,
  // and mark internal scroll containers as overflow boundaries for honest DOM audit.
  useEffect(() => {
    const root = stageRef.current;
    if (!root) return;
    root.querySelectorAll<HTMLElement>('.v3-settings-content, .v3-settings-nav').forEach((el) => {
      el.setAttribute('data-visual-overflow-boundary', '1');
    });
    if (scenario.initialSubTab === 'catalogs') {
      const catTab = root.querySelector<HTMLButtonElement>('#cc-models-tab-catalogs');
      if (catTab && catTab.getAttribute('aria-selected') !== 'true') {
        flushSync(() => catTab.click());
      }
    }
    if (scenario.openChannelForm) {
      const editBtn = root.querySelector<HTMLButtonElement>('[data-channel-opener="edit:ch_openrouter"]');
      if (editBtn) {
        flushSync(() => editBtn.click());
      }
    }
    if (scenario.openPairingWithCode) {
      const openBtn = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('配对新主机'),
      );
      if (openBtn) {
        flushSync(() => openBtn.click());
      }
      const genBtn = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('生成配对码'),
      );
      if (genBtn) {
        genBtn.click();
      }
    }
    if (scenario.openHostsPrefs) {
      const prefsTab = root.querySelector<HTMLButtonElement>('#cc-hosts-tab-prefs');
      if (prefsTab && prefsTab.getAttribute('aria-selected') !== 'true') {
        flushSync(() => prefsTab.click());
      }
    }
    if (scenario.openWorktreePanel) {
      const wtBtn = root.querySelector<HTMLButtonElement>('.cc-settings-disclosure-head');
      if (wtBtn && wtBtn.getAttribute('aria-expanded') !== 'true') {
        flushSync(() => wtBtn.click());
      }
    }
    if (scenario.openPwaGuide) {
      const pwaBtn = root.querySelector<HTMLButtonElement>(
        'button.cc-settings-disclosure-head[aria-controls="cc-settings-pwa-panel"]',
      );
      if (pwaBtn && pwaBtn.getAttribute('aria-expanded') !== 'true') {
        flushSync(() => pwaBtn.click());
      }
    }
  }, [
    scenario.id,
    scenario.initialSubTab,
    scenario.openChannelForm,
    scenario.openPairingWithCode,
    scenario.openHostsPrefs,
    scenario.openWorktreePanel,
    scenario.openPwaGuide,
  ]);

  const sharedProps: SettingsFixtureRenderProps = {
    scenario,
    tab,
    onTabChange: setTab,
    hosts,
    quotas: liveQuotasProp,
    projects,
    modelCatalogs: catalogs,
    modelChannels: channels,
    theme,
    themePreset,
    onToggleTheme: () => setTheme((t) => (t === 'dark' ? 'light' : 'dark')),
    onSelectThemePreset: setThemePreset,
  };

  return (
    <div
      ref={stageRef}
      className={`settings-fixture-stage${scenario.constrained ? ' is-constrained' : ''}`}
      data-settings-scenario={scenario.id}
    >
      {renderModal ? (
        renderModal(sharedProps)
      ) : (
        <SettingsModal
          open={true}
          tab={tab}
          onTabChange={setTab}
          onClose={() => {}}
          user={user}
          hosts={hosts}
          quotas={liveQuotasProp}
          projects={projects}
          modelCatalogs={catalogs}
          modelChannels={channels}
          modelsRefreshing={false}
          wsSnapshot={scenario.offline ? wsOffline : wsConnected}
          theme={theme}
          themePreset={themePreset}
          onProbeWs={() => {}}
          onForceReconnectWs={() => {}}
          onRefreshHosts={async () => {}}
          onRefreshModels={async () => {}}
          onRefreshChannels={async () => {}}
          onProjectUpdated={(next) =>
            setProjects((prev) => prev.map((p) => (p.id === next.id ? next : p)))
          }
          onUserUpdated={setUser}
          onToggleTheme={sharedProps.onToggleTheme}
          onSelectThemePreset={sharedProps.onSelectThemePreset}
          onOpenShortcutsHelp={() => {}}
          onOpenSubscriptionBoard={() => {}}
          onLogout={async () => {}}
          onToast={() => {}}
          initialSecuritySubTab={scenario.initialSecuritySubTab}
        />
      )}
    </div>
  );
}
