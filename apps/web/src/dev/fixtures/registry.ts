import type { CSSProperties, ReactNode } from 'react';

export type FixtureViewportKind = 'desktop' | 'mobile' | 'both';

export type FixtureInteractionAction =
  | 'hover'
  | 'focus'
  | 'click'
  | 'press'
  | 'longPress'
  | 'contextMenu'
  | 'keydown';

export interface FixtureFilmstripSpec {
  durationMs: number;
  steps?: number;
}

export interface FixtureInteraction {
  id: string;
  title: string;
  stateId: string;
  action: FixtureInteractionAction;
  selector: string;
  key?: string;
  holdMs?: number;
  viewport?: 'desktop' | '375' | '320';
  filmstrip?: FixtureFilmstripSpec;
}

export interface FixtureState {
  id: string;
  title: string;
  description?: string;
  category?: string;
  /** Marks high-entropy production-scale stress states (`fuzz.ts` / real snapshot payloads) */
  stress?: boolean;
  viewport?: FixtureViewportKind;
  frameStyle?: CSSProperties;
  render: () => ReactNode;
}

export interface FixtureModule {
  fixtureId: string;
  title: string;
  description?: string;
  kind?: 'component' | 'pattern-wall' | 'ab-proposal';
  auditRootSelector?: string;
  states: FixtureState[];
  interactions?: FixtureInteraction[];
}

const rawModules = import.meta.glob<{
  default?: FixtureModule;
  fixture?: FixtureModule;
  fixtures?: FixtureModule[];
}>('../../**/*.fixtures.tsx', { eager: true });

export function getRegisteredFixtures(): FixtureModule[] {
  const list: FixtureModule[] = [];
  for (const mod of Object.values(rawModules)) {
    if (Array.isArray(mod.fixtures)) {
      for (const item of mod.fixtures) {
        if (item?.fixtureId) list.push(item);
      }
      continue;
    }
    const candidate = mod.fixture ?? mod.default;
    if (candidate?.fixtureId) {
      list.push(candidate);
    }
  }
  return list.sort((a, b) => a.fixtureId.localeCompare(b.fixtureId));
}

export function findFixtureById(id: string | null | undefined): FixtureModule | null {
  if (!id) return null;
  return getRegisteredFixtures().find((f) => f.fixtureId === id) ?? null;
}
