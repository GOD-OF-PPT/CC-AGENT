export type ThemeMode = 'dark' | 'light';
export type ThemePreset = 'classic' | 'monochrome';

export interface ThemePresetDefinition {
  id: ThemePreset;
  name: string;
  englishName: string;
  tagline: string;
  darkLabel: string;
  lightLabel: string;
  swatches: {
    light: [string, string, string, string];
    dark: [string, string, string, string];
  };
}

export const THEME_PRESET_STORAGE_KEY = 'cc_theme_preset';
export const DEFAULT_THEME_PRESET: ThemePreset = 'classic';

export const THEME_PRESETS: readonly ThemePresetDefinition[] = [
  {
    id: 'classic',
    name: '梵境玄漆',
    englishName: 'Dharma & Lacquer',
    tagline: '敦煌金泥写经与白描莲台禅境（明亮）× 玄漆松烟夜读（深色）。',
    darkLabel: '玄漆夜读',
    lightLabel: '梵境禅光',
    swatches: {
      light: ['#e6dec8', '#fbf7ee', '#9a6b21', '#2e5f6d'],
      dark: ['#0e1014', '#15181f', '#5865f2', '#f6f5f2'],
    },
  },
  {
    id: 'monochrome',
    name: '精密单色',
    englishName: 'Monochrome Precision',
    tagline: '纯净无彩色灰阶、4–8px 利落硬朗轮廓、全屏无缝三栏与按活跃度分级降噪。',
    darkLabel: '单色纯炭',
    lightLabel: '单色纯白',
    swatches: {
      light: ['#f4f4f5', '#ffffff', '#0a0a0a', '#52525b'],
      dark: ['#090909', '#111111', '#fafafa', '#a1a1aa'],
    },
  },
] as const;

export function normalizeThemePreset(value: unknown): ThemePreset {
  return value === 'monochrome' ? 'monochrome' : 'classic';
}

export function getThemePresetDefinition(preset: ThemePreset): ThemePresetDefinition {
  return THEME_PRESETS.find((item) => item.id === preset) ?? THEME_PRESETS[0]!;
}

export function getThemeColorMeta(theme: ThemeMode, preset: ThemePreset): string {
  if (preset === 'monochrome') {
    return theme === 'light' ? '#ffffff' : '#111111';
  }
  return theme === 'light' ? '#fbf7ee' : '#111318';
}
