import path from 'node:path';

export class WorkspacePathForbiddenError extends Error {
  readonly status = 403 as const;

  constructor(message = '文件路径不在当前工作区或已登记项目目录内，无法预览') {
    super(message);
    this.name = 'WorkspacePathForbiddenError';
  }
}

export class WorkspacePathInvalidError extends Error {
  readonly status = 400 as const;

  constructor(message = '无效的文件路径') {
    super(message);
    this.name = 'WorkspacePathInvalidError';
  }
}

export class WorkspaceFileNotFoundError extends Error {
  readonly status = 404 as const;

  constructor(message = '未在当前工作区找到该文件') {
    super(message);
    this.name = 'WorkspaceFileNotFoundError';
  }
}

export interface WorkspaceFileAttempt {
  rootPath: string;
  relPath: string;
}

export interface ResolvedWorkspaceFileTargets {
  isAbsolute: boolean;
  normalizedPath: string;
  attempts: WorkspaceFileAttempt[];
}

export interface ResolveWorkspaceFileOptions {
  /** Candidate roots checked in order for relative paths (and also permitted for absolute paths). */
  relativeRoots: Array<string | null | undefined>;
  /** Additional permitted workspace/project roots when resolving explicit absolute paths. */
  allowedAbsoluteRoots?: Array<string | null | undefined>;
  /** Optional host user home directory (e.g. `C:\Users\KSG` or `/Users/gordon`) allowing non-sensitive agent/tool output files under `~` while strictly blocking credentials/secrets. */
  userHomeDir?: string | null;
  /** Whether to allow OS temp directories (`/tmp`, `/private/tmp`, `/var/folders`, `<home>/AppData/Local/Temp`, `C:/Temp`) for explicit absolute file paths. */
  allowSafeTempRoots?: boolean;
  isWin: boolean;
}

interface HostCliLike {
  kind?: string;
  harness?: string;
  credentialDir?: string;
}

const WIN_DRIVE_RE = /^[A-Za-z]:\//;
const LINE_HASH_SUFFIX_RE = /#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i;
const LINE_COLON_SUFFIX_RE = /:\d+(?::\d+)?$/;

const PROTECTED_HOME_TOP_DIRS = new Set([
  // CLI harness credential & conversation DB roots (safe media/worktree subdirs are whitelisted explicitly in allowedAbsoluteRoots)
  '.codex',
  '.factory',
  '.claude',
  '.gemini',
  '.dsh',
  '.cc-agent',
  '.antigravity',
  '.cursor',
  '.windsurf',
  '.continue',
  '.aider',
  // Security, cloud, browser, wallet, and system credential roots
  '.ssh',
  '.gnupg',
  '.gnupg2',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.password-store',
  '.op',
  '.1password',
  '.vault',
  '.pki',
  '.cert',
  '.certs',
  '.mozilla',
  '.thunderbird',
  '.purple',
  '.irssi',
  '.electrum',
  '.bitcoin',
  '.ethereum',
  '.solana',
  '.wrangler',
  '.cloudflare',
  '.vercel',
  '.netlify',
  '.supabase',
  '.railway',
  '.fly',
  '.heroku',
  '.ngrok',
  '.ngrok2',
  '.tailscale',
  // macOS Library (Keychains, Cookies, Safari, Mail, Application Support, etc.)
  'library',
]);

const PROTECTED_CONFIG_SUBDIRS = new Set([
  'gcloud',
  'gh',
  'hub',
  'op',
  '1password',
  'cc-agent',
  'antigravity',
  'factory',
  'claude',
  'codex',
  'gemini',
  'google-chrome',
  'chromium',
  'bravesoftware',
  'microsoft-edge',
  'stripe',
  'cloudflare',
  'wrangler',
  'vercel',
  'netlify',
  'supabase',
  'doctl',
  'helm',
  'rclone',
  'sops',
  'age',
  'bitwarden',
  'aws',
  'azure',
  'kube',
  'docker',
]);

const PROTECTED_LOCAL_SHARE_SUBDIRS = new Set([
  'keyrings',
  'keystore',
  'kwalletd',
  'op',
  '1password',
  'cc-agent',
  'antigravity',
]);

const SENSITIVE_EXACT_FILENAMES = new Set([
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.vault-token',
  '.dockercfg',
  'ntuser.dat',
  '.bash_history',
  '.zsh_history',
  '.sh_history',
  '.python_history',
  '.node_repl_history',
  '.psql_history',
  '.mysql_history',
  '.rediscli_history',
  'cookies',
  'cookies.sqlite',
  'login data',
  'web data',
  'key3.db',
  'key4.db',
  'logins.json',
]);

const SAFE_ENV_FILENAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.test.example',
  '.env.dist',
]);

const SSH_PRIVATE_KEY_RE = /^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.[^.]+)?$/i;
const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|kdbx|jks|keystore|ovpn|kubeconfig)$/i;

function isSensitiveFileName(baseName: string): boolean {
  const lower = baseName.trim().toLowerCase();
  if (!lower) return true;
  if (SENSITIVE_EXACT_FILENAMES.has(lower)) return true;
  if ((lower === '.env' || lower.startsWith('.env.')) && !SAFE_ENV_FILENAMES.has(lower)) {
    return true;
  }
  if (SSH_PRIVATE_KEY_RE.test(lower) && !lower.endsWith('.pub')) {
    return true;
  }
  if (SENSITIVE_EXT_RE.test(lower)) {
    return true;
  }
  return false;
}

function isProtectedHomeSubpath(relSegs: string[]): boolean {
  if (relSegs.length === 0) return true;
  const seg0 = (relSegs[0] ?? '').toLowerCase();
  const seg1 = (relSegs[1] ?? '').toLowerCase();
  const seg2 = (relSegs[2] ?? '').toLowerCase();

  // Block dotfiles directly under `~/` (e.g. ~/.gitconfig, ~/.zshrc, ~/.claude.json).
  if (relSegs.length === 1 && seg0.startsWith('.')) {
    return true;
  }

  if (PROTECTED_HOME_TOP_DIRS.has(seg0)) {
    return true;
  }

  if (seg0 === '.config') {
    if (relSegs.length <= 1 || PROTECTED_CONFIG_SUBDIRS.has(seg1)) {
      return true;
    }
  }

  if (seg0 === '.local' && seg1 === 'share') {
    if (relSegs.length <= 2 || PROTECTED_LOCAL_SHARE_SUBDIRS.has(seg2)) {
      return true;
    }
  }

  // On Windows, block AppData entirely EXCEPT AppData/Local/Temp/<file...>.
  if (seg0 === 'appdata') {
    const isLocalTempFile = seg1 === 'local' && seg2 === 'temp' && relSegs.length >= 4;
    if (!isLocalTempFile) {
      return true;
    }
  }

  return isSensitiveFileName(relSegs[relSegs.length - 1] ?? '');
}

function matchPrefixSegments(
  reqSegs: string[],
  rootSegs: string[],
  caseInsensitive: boolean,
): boolean {
  if (reqSegs.length < rootSegs.length) return false;
  for (let i = 0; i < rootSegs.length; i += 1) {
    const a = reqSegs[i] ?? '';
    const b = rootSegs[i] ?? '';
    if (caseInsensitive ? a.toLowerCase() !== b.toLowerCase() : a !== b) {
      return false;
    }
  }
  return true;
}

function buildDirectParentAttempt(
  canonicalReq: string,
  useWinSep: boolean,
): WorkspaceFileAttempt | null {
  const lastSlash = canonicalReq.lastIndexOf('/');
  if (lastSlash <= 0) return null;
  const parentSlash = canonicalReq.slice(0, lastSlash);
  const baseName = canonicalReq.slice(lastSlash + 1);
  if (!parentSlash || !baseName || parentSlash === '/' || /^[A-Za-z]:$/.test(parentSlash)) {
    return null;
  }
  return {
    rootPath: useWinSep ? parentSlash.replace(/\//g, '\\') : parentSlash,
    relPath: baseName,
  };
}

function safeDecodeUriComponent(raw: string): string {
  if (!/%[0-9A-Fa-f]{2}/.test(raw)) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function normalizeAbsoluteSlashPath(slashPath: string): string {
  if (WIN_DRIVE_RE.test(slashPath)) {
    const drive = slashPath.slice(0, 2);
    const rest = path.posix.normalize(slashPath.slice(2));
    const cleanRest = rest.startsWith('/') ? rest : `/${rest}`;
    return cleanRest.length > 1 ? `${drive}${cleanRest.replace(/\/+$/, '')}` : `${drive}/`;
  }
  const normalized = path.posix.normalize(slashPath);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

function canonicalRootSlashPath(rawRoot: string): string | null {
  const trimmed = rawRoot.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  let slash = trimmed.replace(/\\/g, '/');
  if (slash.startsWith('//')) return null;
  slash = slash.replace(/^\/+([A-Za-z]:\/)/, '$1');
  if (/^[A-Za-z]:$/.test(slash)) {
    return null;
  }
  if (!slash.startsWith('/') && !WIN_DRIVE_RE.test(slash)) {
    return null;
  }
  const normalized = normalizeAbsoluteSlashPath(slash);
  // Never allow bare filesystem root ('/' or 'C:/') as a permissive workspace root.
  if (normalized === '/' || /^[A-Za-z]:\/$/.test(normalized)) {
    return null;
  }
  return normalized;
}

function isAbsolutePath(slashPath: string): boolean {
  return slashPath.startsWith('/') || WIN_DRIVE_RE.test(slashPath);
}

function splitPathSegments(canonicalAbsPath: string): string[] {
  return canonicalAbsPath.split('/');
}

/** Worktree roots must be registered to this project on the target host. */
export function resolveScopedWorkspaceDirectory(
  requestedPath: string,
  repoPath: string,
  worktreeRoots: readonly (string | null)[] = [],
): string {
  const root = canonicalRootSlashPath(repoPath);
  const raw = requestedPath.trim().replace(/\\/g, '/');
  const forbidden = () => new WorkspacePathForbiddenError('WORKSPACE_PATH_FORBIDDEN: cwd is outside the project or protected');
  if (!root || !raw || raw.startsWith('//') || /[\x00-\x1f]|%[\da-f]{2}/i.test(raw)) {
    throw forbidden();
  }
  const isWin = WIN_DRIVE_RE.test(root);
  const input = isWin ? raw.replace(/^\/([A-Za-z]:\/)/, '$1') : raw;
  if (isAbsolutePath(input) && WIN_DRIVE_RE.test(input) !== isWin) throw forbidden();
  const parts = input.replace(WIN_DRIVE_RE, '').split('/');
  if (parts.some((part) => part === '..' || part.includes(':') ||
    (isWin && part !== '.' && /[. ]$|[<>"|?*]/.test(part)))) {
    throw forbidden();
  }

  const target = normalizeAbsoluteSlashPath(isAbsolutePath(input) ? input : `${root}/${input}`);
  const segments = splitPathSegments(target);
  const project = splitPathSegments(root);
  const worktrees = [...project.slice(0, -1), '.cc-worktrees'];
  if (!matchPrefixSegments(segments, project, isWin)) {
    const inWorktree = worktreeRoots.some((registered) => {
      const canonical = registered && canonicalRootSlashPath(registered);
      if (!canonical) return false;
      const tree = splitPathSegments(canonical);
      return tree.length === worktrees.length + 1 &&
        matchPrefixSegments(tree, worktrees, isWin) && matchPrefixSegments(segments, tree, isWin);
    });
    if (!inWorktree) throw forbidden();
  }

  const system = segments[1]?.toLowerCase() ?? '';
  const systemRoots = isWin
    ? ['windows', 'program files', 'program files (x86)', 'programdata']
    : ['etc', 'bin', 'sbin', 'usr', 'sys', 'proc', 'dev', 'boot', 'root', 'system', 'private'];
  if (systemRoots.includes(system)) throw forbidden();
  for (let i = 1; i < segments.length; i++) {
    const name = segments[i]!.toLowerCase();
    const subpath = segments[i + 1]?.toLowerCase() ?? '';
    if (name === '.git' || name === 'appdata' || PROTECTED_HOME_TOP_DIRS.has(name) || isSensitiveFileName(name) ||
      (name === '.config' && PROTECTED_CONFIG_SUBDIRS.has(subpath)) ||
      (name === '.local' && subpath === 'share' && PROTECTED_LOCAL_SHARE_SUBDIRS.has(segments[i + 2]?.toLowerCase() ?? ''))) {
      throw forbidden();
    }
  }
  return isWin ? target.replace(/\//g, '\\') : target;
}

function dedupeRoots(
  candidates: Array<string | null | undefined>,
  isWin: boolean,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    if (!raw || !raw.trim()) continue;
    const trimmed = raw.trim();
    const keyBase = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
    const key = isWin || /^[A-Za-z]:/.test(keyBase) ? keyBase.toLowerCase() : keyBase;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/**
 * Safely resolves a requested file path (relative or absolute, including `file:///` URIs,
 * Windows drive paths, backslashes, and optional `#L10-L20` / `:42` suffixes) into
 * `(rootPath, relPath)` pairs suitable for `cc-host`'s `git.worktree.read_file`.
 *
 * Strictly confines access to the provided allowed workspace/project roots and rejects
 * path traversal or out-of-workspace absolute paths with `WorkspacePathForbiddenError` (403).
 */
export function resolveWorkspaceFileTargets(
  requestedPath: string,
  options: ResolveWorkspaceFileOptions,
): ResolvedWorkspaceFileTargets {
  const trimmed = requestedPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new WorkspacePathInvalidError('无效的文件路径');
  }

  let cleaned = trimmed;
  if (/^file:\/\//i.test(cleaned)) {
    if (/^file:\/\/localhost(?=\/|[A-Za-z]:)/i.test(cleaned)) {
      cleaned = cleaned.replace(/^file:\/\/localhost/i, '');
    } else if (/^file:\/\/(?=\/|[A-Za-z]:)/i.test(cleaned)) {
      cleaned = cleaned.replace(/^file:\/\//i, '');
    } else {
      throw new WorkspacePathForbiddenError();
    }
  }

  cleaned = cleaned.replace(LINE_HASH_SUFFIX_RE, '');
  cleaned = cleaned.replace(LINE_COLON_SUFFIX_RE, '');
  cleaned = safeDecodeUriComponent(cleaned);
  cleaned = cleaned.replace(/\\/g, '/').trim();

  if (!cleaned || cleaned.includes('\0')) {
    throw new WorkspacePathInvalidError('无效的文件路径');
  }

  // Reject UNC paths (`\\server\share` / `//server/share`) before slash normalization.
  if (cleaned.startsWith('//')) {
    throw new WorkspacePathForbiddenError();
  }

  // Strip leading slash before Windows drive letters (e.g. `/E:/githome/...` -> `E:/githome/...`).
  cleaned = cleaned.replace(/^\/+([A-Za-z]:\/)/, '$1');

  if (isAbsolutePath(cleaned)) {
    const canonicalReq = normalizeAbsoluteSlashPath(cleaned);
    if (canonicalReq === '/' || /^[A-Za-z]:\/$/.test(canonicalReq)) {
      throw new WorkspacePathForbiddenError();
    }

    const reqSegs = splitPathSegments(canonicalReq);
    const caseInsensitive = options.isWin || WIN_DRIVE_RE.test(canonicalReq);

    const allAllowed = dedupeRoots(
      [...options.relativeRoots, ...(options.allowedAbsoluteRoots ?? [])],
      options.isWin,
    );

    const matched: Array<{
      rootPath: string;
      relPath: string;
      segCount: number;
      rootLen: number;
    }> = [];

    for (const rootPath of allAllowed) {
      const canonicalRoot = canonicalRootSlashPath(rootPath);
      if (!canonicalRoot) continue;
      const rootSegs = splitPathSegments(canonicalRoot);
      if (reqSegs.length < rootSegs.length) continue;

      let prefixMatches = true;
      for (let i = 0; i < rootSegs.length; i += 1) {
        const a = reqSegs[i] ?? '';
        const b = rootSegs[i] ?? '';
        if (caseInsensitive ? a.toLowerCase() !== b.toLowerCase() : a !== b) {
          prefixMatches = false;
          break;
        }
      }
      if (!prefixMatches) continue;

      if (reqSegs.length === rootSegs.length) {
        throw new WorkspacePathForbiddenError('该路径为工作区目录而非文件，无法预览');
      }

      const relSegs = reqSegs.slice(rootSegs.length);
      if (relSegs.length === 0 || relSegs.some((s) => !s || s === '.' || s === '..')) {
        continue;
      }

      matched.push({
        rootPath,
        relPath: relSegs.join('/'),
        segCount: rootSegs.length,
        rootLen: canonicalRoot.length,
      });
    }

    if (matched.length === 0) {
      const useWinSep = options.isWin || WIN_DRIVE_RE.test(canonicalReq);

      // Safe fallback 1: OS temp directories (still subject to sensitive filename checks).
      if (options.allowSafeTempRoots) {
        const tempCandidates: string[] = [];
        if (useWinSep) {
          const canonHome = options.userHomeDir ? canonicalRootSlashPath(options.userHomeDir) : null;
          if (canonHome) {
            tempCandidates.push(`${canonHome}/AppData/Local/Temp`);
          }
          tempCandidates.push('C:/Temp', 'C:/tmp');
        } else {
          tempCandidates.push('/tmp', '/private/tmp', '/var/folders');
        }
        for (const tempRoot of tempCandidates) {
          const canonicalTemp = canonicalRootSlashPath(tempRoot);
          if (!canonicalTemp) continue;
          const tempSegs = splitPathSegments(canonicalTemp);
          if (!matchPrefixSegments(reqSegs, tempSegs, caseInsensitive)) continue;
          if (reqSegs.length === tempSegs.length) {
            throw new WorkspacePathForbiddenError('该路径为工作区目录而非文件，无法预览');
          }
          const relSegs = reqSegs.slice(tempSegs.length);
          if (relSegs.length === 0 || relSegs.some((s) => !s || s === '.' || s === '..')) {
            continue;
          }
          if (isSensitiveFileName(relSegs[relSegs.length - 1] ?? '')) {
            throw new WorkspacePathForbiddenError('该文件属于敏感凭据或密钥，禁止预览');
          }
          const attempt = buildDirectParentAttempt(canonicalReq, useWinSep);
          if (attempt) {
            return {
              isAbsolute: true,
              normalizedPath: canonicalReq,
              attempts: [attempt],
            };
          }
        }
      }

      // Safe fallback 2: Non-sensitive runtime/tool artifacts under host user home dir
      // (e.g. `C:/Users/KSG/.tuilan-qa/device-preview-.../pairing-code.txt`), while strictly
      // blocking CLI credential/DB roots, SSH/cloud keys, browser profiles, AppData/Roaming, and ~/Library.
      if (options.userHomeDir) {
        const canonicalHome = canonicalRootSlashPath(options.userHomeDir);
        if (canonicalHome) {
          const homeSegs = splitPathSegments(canonicalHome);
          if (matchPrefixSegments(reqSegs, homeSegs, caseInsensitive)) {
            if (reqSegs.length === homeSegs.length) {
              throw new WorkspacePathForbiddenError('该路径为工作区目录而非文件，无法预览');
            }
            const relSegs = reqSegs.slice(homeSegs.length);
            if (relSegs.length > 0 && !relSegs.some((s) => !s || s === '.' || s === '..')) {
              if (isProtectedHomeSubpath(relSegs)) {
                throw new WorkspacePathForbiddenError('该路径属于受保护的系统或凭据目录，禁止预览');
              }
              const attempt = buildDirectParentAttempt(canonicalReq, useWinSep);
              if (attempt) {
                return {
                  isAbsolute: true,
                  normalizedPath: canonicalReq,
                  attempts: [attempt],
                };
              }
            }
          }
        }
      }

      throw new WorkspacePathForbiddenError();
    }

    // Prefer the most specific root first (e.g. `E:/githome/jx3-brain` over `E:/githome`).
    matched.sort((a, b) => b.segCount - a.segCount || b.rootLen - a.rootLen);

    return {
      isAbsolute: true,
      normalizedPath: canonicalReq,
      attempts: matched.map(({ rootPath, relPath }) => ({ rootPath, relPath })),
    };
  }

  // Relative path resolution
  const normalizedRel = path.posix.normalize(cleaned.replace(/^(?:\.\/)+/, ''));
  if (
    !normalizedRel ||
    normalizedRel === '.' ||
    normalizedRel === '..' ||
    normalizedRel.startsWith('../') ||
    normalizedRel.startsWith('/') ||
    normalizedRel.split('/').some((seg) => seg === '..')
  ) {
    throw new WorkspacePathForbiddenError('文件路径超出当前工作区目录，无法预览');
  }

  const relRoots = dedupeRoots(options.relativeRoots, options.isWin);
  return {
    isAbsolute: false,
    normalizedPath: normalizedRel,
    attempts: relRoots.map((rootPath) => ({ rootPath, relPath: normalizedRel })),
  };
}

/**
 * Infers the host user's home directory (e.g. `C:\Users\KSG`, `/Users/gordon`, `/home/ubuntu`)
 * from host CLI `credentialDir` metadata, with safe fallback to known OS user-home prefixes
 * inside workspace/transcript paths when `clisJson` is empty.
 */
export function inferHostUserHomeDir(
  clisJson: unknown[] | null | undefined,
  fallbackPaths?: Array<string | null | undefined>,
  isWin?: boolean,
): string | null {
  if (Array.isArray(clisJson)) {
    for (const raw of clisJson) {
      const cli = raw as HostCliLike | null;
      if (!cli || typeof cli.credentialDir !== 'string' || !cli.credentialDir.trim()) continue;
      const cleaned = cli.credentialDir.trim().replace(/[\\/]+$/, '');
      const m = cleaned.match(/^(.*)[\\/]\.(?:claude|codex|factory|gemini|dsh|agents|cc-agent)$/i);
      const base = m?.[1]?.trim();
      if (base && canonicalRootSlashPath(base)) {
        return base;
      }
    }
  }

  if (Array.isArray(fallbackPaths)) {
    const winReserved = new Set(['public', 'default', 'default user', 'all users']);
    const macReserved = new Set(['shared', 'guest']);
    for (const raw of fallbackPaths) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const trimmed = raw.trim();
      const winMatch = trimmed.match(/^([A-Za-z]:[\\/]Users[\\/]([^\\/]+))(?:[\\/]|$)/i);
      if (winMatch?.[1] && winMatch[2] && !winReserved.has(winMatch[2].toLowerCase())) {
        return isWin ? winMatch[1].replace(/\//g, '\\') : winMatch[1];
      }
      const macMatch = trimmed.match(/^(\/Users\/([^/]+))(?:\/|$)/);
      if (macMatch?.[1] && macMatch[2] && !macReserved.has(macMatch[2].toLowerCase())) {
        return macMatch[1];
      }
      const linuxMatch = trimmed.match(/^(\/home\/([^/]+))(?:\/|$)/);
      if (linuxMatch?.[1] && linuxMatch[2]) {
        return linuxMatch[1];
      }
    }
  }

  return null;
}

/**
 * Derives `<codexCredentialDir>/worktrees` from host CLI metadata so Codex worktree
 * files remain previewable without exposing credentials inside `.codex` itself.
 */
export function resolveCodexWorktreesDir(
  clisJson: unknown[] | null | undefined,
  isWin: boolean,
): string | null {
  if (!Array.isArray(clisJson)) return null;
  let codexDir: string | null = null;
  let inferredHome: string | null = null;

  for (const raw of clisJson) {
    const cli = raw as HostCliLike | null;
    if (!cli || typeof cli.credentialDir !== 'string' || !cli.credentialDir.trim()) continue;
    const cleaned = cli.credentialDir.trim().replace(/[\\/]+$/, '');
    const kind = cli.kind ?? cli.harness;
    if (kind === 'codex') {
      codexDir = cleaned;
      break;
    }
    if (!inferredHome) {
      const m = cleaned.match(/^(.*)[\\/]\.(?:claude|codex|factory|gemini|dsh)$/i);
      if (m?.[1]) {
        inferredHome = m[1];
      }
    }
  }

  if (!codexDir && inferredHome) {
    const sep = inferredHome.includes('\\') || (isWin && !inferredHome.includes('/')) ? '\\' : '/';
    codexDir = `${inferredHome.replace(/[\\/]+$/, '')}${sep}.codex`;
  }

  if (!codexDir) return null;
  const sep = codexDir.includes('\\') || (isWin && !codexDir.includes('/')) ? '\\' : '/';
  return `${codexDir.replace(/[\\/]+$/, '')}${sep}worktrees`;
}

/**
 * Derives safe CLI generated-media subdirectories (e.g. `~/.factory/generated-images`,
 * `~/.codex/generated-images`, `~/.claude/generated-images`) from host CLI metadata so
 * images created by built-in CLI tools (`GenerateImage`, etc.) can be previewed inline
 * without ever exposing credential root directories (`.factory`, `.codex`, `.claude`, `.gemini`).
 */
export function resolveCliGeneratedMediaDirs(
  clisJson: unknown[] | null | undefined,
  isWin: boolean,
): string[] {
  if (!Array.isArray(clisJson)) return [];
  const byKind = new Map<string, string>();
  let inferredHome: string | null = null;

  for (const raw of clisJson) {
    const cli = raw as HostCliLike | null;
    if (!cli || typeof cli.credentialDir !== 'string' || !cli.credentialDir.trim()) continue;
    const cleaned = cli.credentialDir.trim().replace(/[\\/]+$/, '');
    const kind = String(cli.kind ?? cli.harness ?? '').toLowerCase();
    if (kind) {
      byKind.set(kind, cleaned);
    }
    if (!inferredHome) {
      const m = cleaned.match(/^(.*)[\\/]\.(?:claude|codex|factory|gemini|dsh)$/i);
      if (m?.[1]) {
        inferredHome = m[1];
      }
    }
  }

  const joinChild = (base: string, child: string): string => {
    const sep = base.includes('\\') || (isWin && !base.includes('/')) ? '\\' : '/';
    return `${base.replace(/[\\/]+$/, '')}${sep}${child}`;
  };

  const candidates: string[] = [];
  const factoryDir = byKind.get('droid') ?? (inferredHome ? joinChild(inferredHome, '.factory') : null);
  const codexDir = byKind.get('codex') ?? (inferredHome ? joinChild(inferredHome, '.codex') : null);
  const claudeDir = byKind.get('claude') ?? (inferredHome ? joinChild(inferredHome, '.claude') : null);
  const geminiDir = byKind.get('antigravity') ?? (inferredHome ? joinChild(inferredHome, '.gemini') : null);
  const dshDir = byKind.get('dsh') ?? (inferredHome ? joinChild(inferredHome, '.dsh') : null);

  if (factoryDir) {
    candidates.push(joinChild(factoryDir, 'generated-images'));
    candidates.push(joinChild(factoryDir, 'artifacts'));
  }
  if (codexDir) {
    candidates.push(joinChild(codexDir, 'generated-images'));
  }
  if (claudeDir) {
    candidates.push(joinChild(claudeDir, 'generated-images'));
  }
  if (geminiDir) {
    candidates.push(joinChild(geminiDir, 'generated-images'));
    candidates.push(joinChild(joinChild(geminiDir, 'antigravity'), 'brain'));
    candidates.push(joinChild(joinChild(geminiDir, 'antigravity-cli'), 'brain'));
  }
  if (dshDir) {
    candidates.push(joinChild(dshDir, 'attachments'));
    candidates.push(joinChild(dshDir, 'office-kit'));
  }

  return dedupeRoots(candidates, isWin);
}

/**
 * Converts a host-read file payload into a safe binary/SVG HTTP Response for `<img>` tags.
 * Returns null if the file is not an allowed previewable image.
 */
export function buildRawImageResponse(file: {
  path: string;
  content: string;
  isBase64?: boolean;
  mimeType?: string;
}): Response | null {
  if (file.isBase64) {
    const mime = (file.mimeType ?? '').trim().toLowerCase();
    const safeMime = mime.startsWith('image/') && mime !== 'image/svg+xml'
      ? mime
      : /\.png$/i.test(file.path)
        ? 'image/png'
        : /\.jpe?g$/i.test(file.path)
          ? 'image/jpeg'
          : /\.gif$/i.test(file.path)
            ? 'image/gif'
            : /\.webp$/i.test(file.path)
              ? 'image/webp'
              : /\.bmp$/i.test(file.path)
                ? 'image/bmp'
                : /\.ico$/i.test(file.path)
                  ? 'image/x-icon'
                  : null;
    if (!safeMime) return null;
    const buf = Buffer.from(file.content, 'base64');
    return new Response(buf, {
      status: 200,
      headers: {
        'content-type': safeMime,
        'content-length': String(buf.byteLength),
        'cache-control': 'private, max-age=300',
        'x-content-type-options': 'nosniff',
        'content-disposition': 'inline',
      },
    });
  }

  if (/\.svg$/i.test(file.path)) {
    const buf = Buffer.from(file.content, 'utf8');
    return new Response(buf, {
      status: 200,
      headers: {
        'content-type': 'image/svg+xml; charset=utf-8',
        'content-length': String(buf.byteLength),
        'cache-control': 'private, max-age=300',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        'content-disposition': 'inline',
      },
    });
  }

  return null;
}
