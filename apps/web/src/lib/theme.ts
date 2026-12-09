export type ThemeMode = 'dark' | 'light';
export type ThemePreset = 'classic' | 'song_zen' | 'monochrome';
export type DharmaVariant = 'dunhuang' | 'song_zen';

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
export const DEFAULT_THEME_MODE: ThemeMode = 'light';
export const DEFAULT_THEME_PRESET: ThemePreset = 'song_zen';

export const THEME_PRESETS: readonly ThemePresetDefinition[] = [
  {
    id: 'classic',
    name: '敦煌金泥',
    englishName: 'Dunhuang Gilded Sutra · 方案 A',
    tagline: '盛唐敦煌白描佛陀莲台、乌丝泥金双界栏与四角回纹、宋代工笔小沙弥叩紫檀木鱼竖排诵完整三十二分《金刚经》。',
    darkLabel: '玄漆夜读',
    lightLabel: '敦煌金泥',
    swatches: {
      light: ['#dfd1b5', '#fcf9f2', '#9a6b21', '#a8372a'],
      dark: ['#0e1014', '#15181f', '#5865f2', '#f6f5f2'],
    },
  },
  {
    id: 'song_zen',
    name: '宋韵禅院',
    englishName: 'Song Zen Ink & Celadon · 方案 B',
    tagline: '南宋简笔圆相水墨佛陀、茶灰素宣与汝窑天青、竹节墨线角标、青瓷莲炉水墨小沙弥竖排诵完整三十二分《金刚经》。',
    darkLabel: '玄漆夜读',
    lightLabel: '宋韵水墨',
    swatches: {
      light: ['#e5e3da', '#faf9f5', '#3a6661', '#a43b2e'],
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
  if (value === 'monochrome') return 'monochrome';
  if (value === 'classic') return 'classic';
  if (value === 'song_zen') return 'song_zen';
  return DEFAULT_THEME_PRESET;
}

export function getNextThemePreset(current: ThemePreset): ThemePreset {
  if (current === 'classic') return 'song_zen';
  if (current === 'song_zen') return 'monochrome';
  return 'classic';
}

export function isDharmaLightTheme(theme: ThemeMode, preset: ThemePreset): boolean {
  return theme === 'light' && (preset === 'classic' || preset === 'song_zen');
}

export function getDharmaVariant(preset: ThemePreset): DharmaVariant {
  return preset === 'song_zen' ? 'song_zen' : 'dunhuang';
}

export function getThemePresetDefinition(preset: ThemePreset): ThemePresetDefinition {
  return (
    THEME_PRESETS.find((item) => item.id === preset) ??
    THEME_PRESETS.find((item) => item.id === DEFAULT_THEME_PRESET) ??
    THEME_PRESETS[0]!
  );
}

export function getThemeColorMeta(theme: ThemeMode, preset: ThemePreset): string {
  if (preset === 'monochrome') {
    return theme === 'light' ? '#ffffff' : '#111111';
  }
  if (preset === 'song_zen') {
    return theme === 'light' ? '#faf9f5' : '#111318';
  }
  return theme === 'light' ? '#fcf9f2' : '#111318';
}
