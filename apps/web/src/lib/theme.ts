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
    name: '宋韵玄漆',
    englishName: 'Classic Studio',
    tagline: '宋韵宣纸古风（明亮）× 玄漆松烟夜读（深色），保留既有双境设计。',
    darkLabel: '玄漆深色',
    lightLabel: '宋韵古风',
    swatches: {
      light: ['#e5dec9', '#faf6ec', '#b83b2b', '#356a72'],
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
  return theme === 'light' ? '#faf6ec' : '#111318';
}
