import { StrictMode, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../../styles/theme.css';
import '../../styles/dharma-light.css';
import '../../styles/session-rail.css';
import '../../features/automations/self-optimize.css';
import { ErrorBoundary } from '../../components/ui/ErrorBoundary';
import { Badge, Button, Card } from '../../components/ui/primitives';
import {
  DEFAULT_THEME_PRESET,
  THEME_PRESETS,
  normalizeThemePreset,
  type ThemeMode,
  type ThemePreset,
} from '../../lib/theme';
import { findFixtureById, getRegisteredFixtures, type FixtureModule } from './registry';

function parseInitialParams() {
  const sp = new URLSearchParams(window.location.search);
  const fixtureId = sp.get('fixture');
  const stateId = sp.get('state');
  const rawTheme = sp.get('theme');
  const theme: ThemeMode = rawTheme === 'light' ? 'light' : 'dark';
  const preset: ThemePreset = normalizeThemePreset(sp.get('preset') ?? DEFAULT_THEME_PRESET);
  const bare = sp.get('bare') === '1';
  const simWidth = sp.get('width');
  return { fixtureId, stateId, theme, preset, bare, simWidth };
}

function applyThemeAttributes(theme: ThemeMode, preset: ThemePreset) {
  document.documentElement.setAttribute('data-theme', theme);
  document.documentElement.setAttribute('data-theme-preset', preset);
}

const initial = parseInitialParams();
applyThemeAttributes(initial.theme, initial.preset);

declare global {
  interface Window {
    __CC_FIXTURE_CATALOG__?: Array<{
      fixtureId: string;
      title: string;
      kind?: string;
      auditRootSelector?: string;
      states: Array<{ id: string; title: string; viewport?: string }>;
      interactions?: FixtureModule['interactions'];
    }>;
  }
}

window.__CC_FIXTURE_CATALOG__ = getRegisteredFixtures().map((fx) => ({
  fixtureId: fx.fixtureId,
  title: fx.title,
  kind: fx.kind,
  auditRootSelector: fx.auditRootSelector,
  states: fx.states.map((s) => ({
    id: s.id,
    title: s.title,
    viewport: s.viewport,
  })),
  interactions: fx.interactions,
}));

function updateUrl(params: {
  fixture?: string | null;
  state?: string | null;
  theme: ThemeMode;
  preset: ThemePreset;
  width?: string | null;
}) {
  const url = new URL(window.location.href);
  if (params.fixture) url.searchParams.set('fixture', params.fixture);
  else url.searchParams.delete('fixture');
  if (params.state) url.searchParams.set('state', params.state);
  else url.searchParams.delete('state');
  url.searchParams.set('theme', params.theme);
  url.searchParams.set('preset', params.preset);
  if (params.width) url.searchParams.set('width', params.width);
  else url.searchParams.delete('width');
  window.history.replaceState({}, '', url.toString());
}

function FixtureGalleryApp() {
  const allFixtures = useMemo(() => getRegisteredFixtures(), []);
  const [fixtureId, setFixtureId] = useState<string | null>(initial.fixtureId);
  const [stateId, setStateId] = useState<string | null>(initial.stateId);
  const [theme, setTheme] = useState<ThemeMode>(initial.theme);
  const [preset, setPreset] = useState<ThemePreset>(initial.preset);
  const [simWidth, setSimWidth] = useState<string>(initial.simWidth ?? 'auto');
  const bare = initial.bare;

  useEffect(() => {
    applyThemeAttributes(theme, preset);
    if (!bare) {
      updateUrl({
        fixture: fixtureId,
        state: stateId,
        theme,
        preset,
        width: simWidth === 'auto' ? null : simWidth,
      });
    }
  }, [fixtureId, stateId, theme, preset, simWidth, bare]);

  const activeFixture: FixtureModule | null = useMemo(
    () => findFixtureById(fixtureId),
    [fixtureId],
  );

  const activeState = useMemo(() => {
    if (!activeFixture) return null;
    if (stateId) {
      const matched = activeFixture.states.find((s) => s.id === stateId);
      if (matched) return matched;
    }
    return activeFixture.states[0] ?? null;
  }, [activeFixture, stateId]);

  if (bare) {
    if (!activeFixture || !activeState) {
      return (
        <div
          data-fixture-error="not-found"
          style={{ padding: 16, color: 'var(--red)', fontSize: 'var(--fs-body, 14px)' }}
        >
          未找到对应夹具或状态（fixture={String(fixtureId)} / state={String(stateId)}）
        </div>
      );
    }
    return (
      <div
        id="fixture-stage"
        data-fixture-root={activeFixture.fixtureId}
        data-fixture-state={activeState.id}
        data-fixture-ready="1"
        style={{
          minHeight: '100vh',
          background: 'var(--bg)',
          color: 'var(--ink)',
          boxSizing: 'border-box',
          ...activeState.frameStyle,
        }}
      >
        {activeState.render()}
      </div>
    );
  }

  return (
    <div
      style={{
        minHeight: '100vh',
        background: 'var(--bg)',
        color: 'var(--ink)',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <header
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: '8px 14px',
          background: 'var(--surface)',
          borderBottom: '1px solid var(--line)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <Button
            type="button"
            size="sm"
            variant={activeFixture ? 'ghost' : 'primary'}
            onClick={() => {
              setFixtureId(null);
              setStateId(null);
            }}
          >
            夹具总览 ({allFixtures.length})
          </Button>
          {activeFixture && (
            <>
              <span style={{ color: 'var(--dim)', fontSize: 'var(--fs-meta, 12px)' }}>/</span>
              <strong style={{ fontSize: 'var(--fs-body, 14px)' }}>{activeFixture.title}</strong>
              <Badge tone="blue">{activeFixture.states.length} 状态</Badge>
            </>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {THEME_PRESETS.map((tp) =>
            (['dark', 'light'] as const).map((mode) => {
              const isCur = preset === tp.id && theme === mode;
              return (
                <Button
                  key={`${tp.id}-${mode}`}
                  type="button"
                  size="sm"
                  variant={isCur ? 'primary' : 'ghost'}
                  onClick={() => {
                    setPreset(tp.id);
                    setTheme(mode);
                  }}
                >
                  {tp.name}·{mode === 'dark' ? '深' : '浅'}
                </Button>
              );
            }),
          )}
          <span style={{ color: 'var(--line)' }}>|</span>
          {(['auto', '1280', '375', '320'] as const).map((w) => (
            <Button
              key={w}
              type="button"
              size="sm"
              variant={simWidth === w ? 'default' : 'ghost'}
              onClick={() => setSimWidth(w)}
            >
              {w === 'auto' ? '自适应' : `${w}px`}
            </Button>
          ))}
        </div>
      </header>

      {!activeFixture ? (
        <main
          style={{
            padding: 20,
            maxWidth: 1120,
            width: '100%',
            margin: '0 auto',
            display: 'grid',
            gap: 16,
          }}
        >
          <div>
            <h1 style={{ margin: 0, fontSize: 'var(--fs-display, 20px)', fontWeight: 600 }}>
              CC-AGENT 视觉夹具与设计语言模式画廊
            </h1>
            <p style={{ margin: '6px 0 0', fontSize: 'var(--fs-meta, 12px)', color: 'var(--dim)' }}>
              用于设计语言对比墙选优、组件全状态快照、动效胶片与 A/B 方案审查（仅开发期构建，不进入生产包）。
            </p>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))',
              gap: 12,
            }}
          >
            {allFixtures.map((fx) => (
              <Card
                key={fx.fixtureId}
                title={fx.title}
                subtitle={fx.description ?? fx.fixtureId}
                action={
                  <Badge
                    tone={
                      fx.kind === 'pattern-wall'
                        ? 'purple'
                        : fx.kind === 'ab-proposal'
                          ? 'amber'
                          : 'blue'
                    }
                  >
                    {fx.kind === 'pattern-wall'
                      ? '对比墙/模式'
                      : fx.kind === 'ab-proposal'
                        ? 'A/B 方案'
                        : '组件夹具'}
                  </Badge>
                }
              >
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {fx.states.map((st) => (
                    <Button
                      key={st.id}
                      type="button"
                      size="sm"
                      variant="default"
                      onClick={() => {
                        setFixtureId(fx.fixtureId);
                        setStateId(st.id);
                      }}
                    >
                      {st.title}
                    </Button>
                  ))}
                </div>
              </Card>
            ))}
          </div>
        </main>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          <nav
            aria-label="夹具状态切换"
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 6,
              padding: '8px 14px',
              background: 'var(--well)',
              borderBottom: '1px solid var(--line)',
            }}
          >
            {activeFixture.states.map((st) => (
              <Button
                key={st.id}
                type="button"
                size="sm"
                variant={activeState?.id === st.id ? 'primary' : 'ghost'}
                onClick={() => setStateId(st.id)}
              >
                {st.title}
              </Button>
            ))}
          </nav>

          {activeState?.description && (
            <div
              style={{
                padding: '6px 14px',
                fontSize: 'var(--fs-meta, 12px)',
                color: 'var(--dim)',
                borderBottom: '1px solid var(--line)',
              }}
            >
              {activeState.description}
            </div>
          )}

          <main
            style={{
              flex: 1,
              padding: simWidth === 'auto' ? 0 : 16,
              background: 'var(--well)',
              overflow: 'auto',
            }}
          >
            <div
              id="fixture-stage"
              data-fixture-root={activeFixture.fixtureId}
              data-fixture-state={activeState?.id ?? ''}
              data-fixture-ready="1"
              style={{
                width: simWidth === 'auto' ? '100%' : `${simWidth}px`,
                margin: simWidth === 'auto' ? '0' : '0 auto',
                background: 'var(--bg)',
                border: simWidth === 'auto' ? 'none' : '1px solid var(--line)',
                boxSizing: 'border-box',
                ...activeState?.frameStyle,
              }}
            >
              {activeState?.render()}
            </div>
          </main>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <FixtureGalleryApp />
    </ErrorBoundary>
  </StrictMode>,
);
