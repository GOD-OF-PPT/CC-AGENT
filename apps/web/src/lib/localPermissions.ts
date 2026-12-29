import { isPermissionLevel, PERMISSION_LEVELS, type PermissionLevel } from '@cc-agent/protocol';

export type LocalPermissionTone = 'review' | 'auto' | 'turbo' | 'readonly';

export interface LocalPermissionMeta {
  level: PermissionLevel;
  /** Primary title shown in popover & desktop composer pill (aligned with native harness UX) */
  label: string;
  /** Ultra-compact 2-char label for narrow mobile bars (< 400px) */
  compactLabel: string;
  /** Extended label used in standalone settings / modal forms */
  settingOptionLabel: string;
  /** Clear single-line behavioral boundary subtitle */
  description: string;
  tone: LocalPermissionTone;
}

/**
 * Canonical menu display order:
 *   1. 请求审查 (approve_writes)
 *   2. 自动     (auto_in_worktree)
 *   3. 极速     (full_auto)
 *   4. 只读     (read_only)
 */
export const LOCAL_PERMISSION_MENU_ORDER: readonly PermissionLevel[] = [
  'approve_writes',
  'auto_in_worktree',
  'full_auto',
  'read_only',
] as const;

export const LOCAL_PERMISSION_META: Record<PermissionLevel, LocalPermissionMeta> = {
  approve_writes: {
    level: 'approve_writes',
    label: '请求审查',
    compactLabel: '审查',
    settingOptionLabel: '请求审查（写入或敏感操作前先询问）',
    description: '在沙箱中运行命令；执行敏感操作或文件修改前先询问。',
    tone: 'review',
  },
  auto_in_worktree: {
    level: 'auto_in_worktree',
    label: '自动',
    compactLabel: '自动',
    settingOptionLabel: '自动（工作区内自动运行 · 推荐默认）',
    description: '自动决定是否运行工作区内命令；推送、强删或跨目录前先询问。',
    tone: 'auto',
  },
  full_auto: {
    level: 'full_auto',
    label: '极速',
    compactLabel: '极速',
    settingOptionLabel: '极速（无限制运行所有命令；仍拦截关机/重启）',
    description: '无限制运行所有命令（含提交、推送与发布；仍拦截关机/重启）。',
    tone: 'turbo',
  },
  read_only: {
    level: 'read_only',
    label: '只读',
    compactLabel: '只读',
    settingOptionLabel: '只读（仅允许检索与只读命令）',
    description: '仅允许浏览代码与只读命令；拦截一切文件修改与写命令。',
    tone: 'readonly',
  },
};

export function getLocalPermissionMeta(level: PermissionLevel | string | null | undefined): LocalPermissionMeta {
  if (level && isPermissionLevel(level)) {
    return LOCAL_PERMISSION_META[level];
  }
  return LOCAL_PERMISSION_META.auto_in_worktree;
}

export function getLocalPermissionLabel(level: PermissionLevel | string | null | undefined): string {
  return getLocalPermissionMeta(level).label;
}

export function orderSupportedPermissionLevels(
  supported: readonly PermissionLevel[] | undefined,
  current: PermissionLevel,
): PermissionLevel[] {
  const base = Array.isArray(supported) && supported.length > 0 ? supported : PERMISSION_LEVELS;
  const set = new Set<PermissionLevel>(base);
  set.add(current);
  const ordered: PermissionLevel[] = [];
  for (const lvl of LOCAL_PERMISSION_MENU_ORDER) {
    if (set.has(lvl)) {
      ordered.push(lvl);
      set.delete(lvl);
    }
  }
  for (const rest of set) {
    ordered.push(rest);
  }
  return ordered;
}

export interface EffectivePermissionDefaultResult {
  /** Resolved initial permission level for a new draft or external takeover */
  level: PermissionLevel;
  /** Which tier supplied `level` */
  source: 'project' | 'settings' | 'detected';
  /** Configured default in Project/User Settings (used to render `来自设置 ⓘ` / `项目默认 ⓘ` badge) */
  settingLevel: PermissionLevel;
  settingSource: 'project' | 'settings';
}

export function resolveEffectivePermissionDefault(opts: {
  projectDefault?: PermissionLevel | string | null;
  userDefault?: PermissionLevel | string | null;
  externalDetected?: PermissionLevel | string | null;
}): EffectivePermissionDefaultResult {
  const validProject =
    opts.projectDefault && isPermissionLevel(opts.projectDefault) ? opts.projectDefault : null;
  const validUser =
    opts.userDefault && isPermissionLevel(opts.userDefault) ? opts.userDefault : null;
  const validDetected =
    opts.externalDetected && isPermissionLevel(opts.externalDetected) ? opts.externalDetected : null;

  const settingLevel: PermissionLevel = validProject ?? validUser ?? 'auto_in_worktree';
  const settingSource: 'project' | 'settings' = validProject ? 'project' : 'settings';

  if (validProject) {
    return {
      level: validProject,
      source: 'project',
      settingLevel,
      settingSource,
    };
  }
  if (settingLevel !== 'auto_in_worktree') {
    return {
      level: settingLevel,
      source: 'settings',
      settingLevel,
      settingSource,
    };
  }
  if (validDetected) {
    return {
      level: validDetected,
      source: validDetected === settingLevel ? 'settings' : 'detected',
      settingLevel,
      settingSource,
    };
  }
  return {
    level: settingLevel,
    source: 'settings',
    settingLevel,
    settingSource,
  };
}
