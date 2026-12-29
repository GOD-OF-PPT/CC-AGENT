import { isPermissionLevel, type PermissionLevel } from '@cc-agent/protocol';
import type { AppDb } from '../db/index.js';
import { users } from '../db/schema.js';

export interface InheritedPermissionInput {
  projectDefault?: string | null;
  externalDetected?: string | null;
}

export function resolvePermissionCascade(opts: {
  projectDefault?: string | null;
  userDefault?: string | null;
  userHasExplicitDefault?: boolean;
  externalDetected?: string | null;
}): PermissionLevel {
  if (opts.projectDefault && isPermissionLevel(opts.projectDefault)) {
    return opts.projectDefault;
  }
  const validUserDefault =
    opts.userDefault && isPermissionLevel(opts.userDefault) ? opts.userDefault : null;
  if (validUserDefault && validUserDefault !== 'auto_in_worktree') {
    return validUserDefault;
  }
  if (opts.externalDetected && isPermissionLevel(opts.externalDetected)) {
    return opts.externalDetected;
  }
  return validUserDefault ?? 'auto_in_worktree';
}

/**
 * Resolves the effective default PermissionLevel on Cloud when an API caller omits
 * explicit `permissionLevel`:
 *   1. `project.defaultPermissionLevel` (when set on the target project)
 *   2. `owner.preferencesJson.defaultPermissionLevel` (when set by the user in Settings)
 *   3. `externalDetected` (e.g. `full_auto` detected from local external session transcript)
 *   4. `'auto_in_worktree'` safe platform baseline
 */
export async function resolveInheritedPermissionLevel(
  db: AppDb,
  input: InheritedPermissionInput = {},
): Promise<PermissionLevel> {
  if (input.projectDefault && isPermissionLevel(input.projectDefault)) {
    return input.projectDefault;
  }
  let userDefault: string | null = null;
  let userHasExplicitDefault = false;
  try {
    const [owner] = await db
      .select({ preferencesJson: users.preferencesJson })
      .from(users)
      .limit(1);
    const prefs =
      owner?.preferencesJson && typeof owner.preferencesJson === 'object'
        ? (owner.preferencesJson as Record<string, unknown>)
        : null;
    if (prefs && typeof prefs.defaultPermissionLevel === 'string') {
      userDefault = prefs.defaultPermissionLevel;
      userHasExplicitDefault = true;
    }
  } catch {
    // Fall back cleanly if users table is empty in unit harnesses
  }
  return resolvePermissionCascade({
    projectDefault: input.projectDefault,
    userDefault,
    userHasExplicitDefault,
    externalDetected: input.externalDetected,
  });
}
