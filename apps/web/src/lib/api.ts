import type {
  ApprovalDecisionKind,
  CanonicalToolEventPayload,
  ChannelAuthMode,
  ChannelHeaderEntry,
  ChannelProbeReportPayload,
  ChannelWireProtocol,
  CLIProbeInfo,
  ComposerChipPayload,
  GitBranchItem,
  GitDiffFile,
  HarnessKind,
  HarnessModelCatalog,
  HostMetrics,
  ModelCatalogEntry,
  PermissionLevel,
  SkillCatalogEntry,
  TaskStatus,
  ThreadCheckpointPayload,
  ThreadQueueItemPayload,
  WorktreeConfigInspection,
  WorktreeFileMatch,
  WorktreeMode,
  WorktreeSetupProgressEvent,
} from '@cc-agent/protocol';

import type { ThemePreset } from './theme';

export type ComposerChipItem = ComposerChipPayload;
export type QueueItemContent = { prompt: string; chips: ComposerChipItem[] };
export type SteerIntent = 'native_only' | 'interrupt_and_resume';
export type QueuePromotionIntent = SteerIntent | 'send_when_idle';
export type QueueRemovalReceipt = { id: string; expiresAt: number; remainingMs?: number; count: number };
type QueueRemovalResponse = { items: ThreadQueueItem[]; queueRevision?: number; undo?: QueueRemovalReceipt };
export type ThreadQueueItem = ThreadQueueItemPayload;
export type SkillCatalogItem = SkillCatalogEntry;
export type FileSearchMatch = WorktreeFileMatch;
export type ThreadCheckpointItem = ThreadCheckpointPayload;
export type WorktreeConfigInspectionItem = WorktreeConfigInspection;
export type WorktreeSetupProgressItem = WorktreeSetupProgressEvent;
export type GitBranchListItem = GitBranchItem;

export interface UserPreferences {
  theme: 'dark' | 'light';
  themePreset?: ThemePreset;
  defaultPermissionLevel?: PermissionLevel;
  defaultCloneRootWindows: string;
  defaultCloneRootMac: string;
  dndEnabled: boolean;
  dndStart: string;
  dndEnd: string;
}

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  preferences: UserPreferences;
  createdAt: string;
}

export interface AuthStatusResponse {
  bootstrapped: boolean;
  authenticated: boolean;
  cfAccessEnabled: boolean;
  user: AuthUser | null;
  csrfToken: string | null;
}

export interface CredentialItem {
  id: string;
  kind: 'passkey' | 'totp' | 'recovery_codes';
  label: string;
  credentialId: string | null;
  transports: string[];
  remainingRecoveryCodes?: number;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface AuditLogItem {
  id: string;
  actor: string;
  action: string;
  targetType: string;
  targetId: string | null;
  detail: Record<string, unknown>;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
}

export interface HostItem {
  id: string;
  name: string;
  os: string;
  arch: string;
  version: string;
  capabilities?: string[];
  online: boolean;
  lastSeenAt: string | null;
  lastAckSeq: number;
  metrics: Partial<HostMetrics>;
  clis: CLIProbeInfo[];
  cloneRoot: string | null;
  stoppedAt?: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface PairingCodeResponse {
  id: string;
  code: string;
  expiresAt: string;
  cliCommand: string;
}

let currentCsrfToken: string | null = null;
const authExpiredListeners = new Set<() => void>();

export function setCsrfToken(token: string | null): void {
  currentCsrfToken = token;
}

export function getCsrfToken(): string | null {
  return currentCsrfToken;
}

export function subscribeAuthExpired(listener: () => void): () => void {
  authExpiredListeners.add(listener);
  return () => {
    authExpiredListeners.delete(listener);
  };
}

function notifyAuthExpired(): void {
  for (const listener of authExpiredListeners) {
    try {
      listener();
    } catch {
      // isolate listener errors
    }
  }
}

export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly isTimeout?: boolean;
  readonly isNetwork?: boolean;
  readonly retryAfterMs?: number;

  constructor(
    status: number,
    message: string,
    body?: unknown,
    opts?: { isTimeout?: boolean; isNetwork?: boolean; retryAfterMs?: number },
  ) {
    super(message);
    this.status = status;
    this.body = body;
    this.isTimeout = opts?.isTimeout;
    this.isNetwork = opts?.isNetwork;
    this.retryAfterMs = opts?.retryAfterMs;
  }
}

export interface ApiFetchInit extends RequestInit {
  /** Request timeout in ms. Defaults to 30000ms. Pass 0 to disable. */
  timeoutMs?: number;
}

const DEFAULT_API_TIMEOUT_MS = 30_000;

export async function apiFetch<T>(path: string, init: ApiFetchInit = {}): Promise<T> {
  const { timeoutMs = DEFAULT_API_TIMEOUT_MS, signal: externalSignal, ...restInit } = init;
  const method = (restInit.method ?? 'GET').toUpperCase();
  const headers = new Headers(restInit.headers);
  if (restInit.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  if (currentCsrfToken && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    headers.set('x-csrf-token', currentCsrfToken);
  }

  let controller: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  let onExternalAbort: (() => void) | null = null;
  let effectiveSignal = externalSignal ?? undefined;

  if (timeoutMs > 0 && typeof AbortController !== 'undefined') {
    controller = new AbortController();
    effectiveSignal = controller.signal;
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        onExternalAbort = () => controller?.abort(externalSignal.reason);
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    timer = setTimeout(() => {
      if (controller?.signal.aborted) return;
      timedOut = true;
      controller?.abort();
    }, timeoutMs);
  }

  let res: Response;
  let text: string;
  try {
    res = await fetch(path, {
      ...restInit,
      method,
      headers,
      credentials: 'include',
      ...(effectiveSignal ? { signal: effectiveSignal } : {}),
    });
    text = await res.text();
  } catch (err) {
    if (timedOut) {
      throw new ApiError(408, '请求超时，请检查网络或宿主机连接后重试', undefined, {
        isTimeout: true,
      });
    }
    if (externalSignal?.aborted) throw externalSignal.reason;
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    throw new ApiError(0, '网络连接异常，请检查网络后重试', undefined, {
      isNetwork: true,
    });
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }

  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/auth/')) {
      notifyAuthExpired();
    }
    const msg =
      typeof data === 'object' && data !== null && 'error' in data && typeof (data as { error: unknown }).error === 'string'
        ? (data as { error: string }).error
        : `HTTP ${res.status}`;
    const retryAfter = res.status === 429 ? res.headers.get('retry-after') : null;
    const delay = retryAfter === null ? NaN : /^\d+$/.test(retryAfter)
      ? Number(retryAfter) * 1000
      : Date.parse(retryAfter) - Date.now();
    throw new ApiError(res.status, msg, data, Number.isFinite(delay) ? { retryAfterMs: Math.max(0, delay) } : undefined);
  }

  return data as T;
}

export const authApi = {
  async status(): Promise<AuthStatusResponse> {
    const res = await apiFetch<AuthStatusResponse>('/api/auth/status');
    setCsrfToken(res.csrfToken);
    return res;
  },

  bootstrapStart(payload: { bootstrapToken: string; username?: string; displayName?: string }) {
    return apiFetch<{
      userId: string;
      username: string;
      displayName: string;
      totpSecret: string;
      otpauthUri: string;
      challengeId: string;
      webauthnOptions: unknown;
    }>('/api/auth/bootstrap/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async bootstrapComplete(payload: {
    bootstrapToken: string;
    userId: string;
    username: string;
    displayName: string;
    totpSecret: string;
    totpCode: string;
    passkeyLabel?: string;
    challengeId?: string;
    passkeyResponse?: unknown;
  }) {
    const res = await apiFetch<{ user: AuthUser; csrfToken: string; recoveryCodes: string[] }>(
      '/api/auth/bootstrap/complete',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
    setCsrfToken(res.csrfToken);
    return res;
  },

  loginPasskeyOptions() {
    return apiFetch<{ challengeId: string; options: unknown }>('/api/auth/login/passkey/options', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  async loginPasskeyVerify(challengeId: string, response: unknown) {
    const res = await apiFetch<{ user: AuthUser; csrfToken: string }>(
      '/api/auth/login/passkey/verify',
      {
        method: 'POST',
        body: JSON.stringify({ challengeId, response }),
      },
    );
    setCsrfToken(res.csrfToken);
    return res;
  },

  async loginTotp(code: string) {
    const res = await apiFetch<{ user: AuthUser; csrfToken: string; usedRecoveryCode: boolean }>(
      '/api/auth/login/totp',
      {
        method: 'POST',
        body: JSON.stringify({ code }),
      },
    );
    setCsrfToken(res.csrfToken);
    return res;
  },

  async logout() {
    await apiFetch<{ ok: true }>('/api/auth/logout', { method: 'POST', body: JSON.stringify({}) });
    setCsrfToken(null);
  },

  listCredentials() {
    return apiFetch<{ items: CredentialItem[] }>('/api/auth/credentials');
  },

  addPasskeyOptions() {
    return apiFetch<{ challengeId: string; options: unknown }>('/api/auth/passkeys/options', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  addPasskeyVerify(challengeId: string, response: unknown, label?: string) {
    return apiFetch<{ id: string; label: string; credentialId: string }>('/api/auth/passkeys/verify', {
      method: 'POST',
      body: JSON.stringify({ challengeId, response, label }),
    });
  },

  deletePasskey(id: string) {
    return apiFetch<{ ok: true }>(`/api/auth/passkeys/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  updatePreferences(patch: Partial<UserPreferences>) {
    return apiFetch<{ preferences: UserPreferences }>('/api/auth/preferences', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  listAuditLogs(limit = 50, offset = 0) {
    const qs = offset > 0 ? `?limit=${limit}&offset=${offset}` : `?limit=${limit}`;
    return apiFetch<{ items: AuditLogItem[] }>(`/api/audit-logs${qs}`);
  },
};

export function isWindowsOs(os: string | null | undefined): boolean {
  const low = (os ?? '').trim().toLowerCase();
  if (!low || low.includes('darwin') || low.includes('mac')) return false;
  return low.startsWith('win') || low.includes('windows');
}

export function formatHostOsShort(os: string | null | undefined): string {
  const raw = (os ?? '').trim();
  const low = raw.toLowerCase();
  if (isWindowsOs(low)) return 'Win';
  if (low.includes('darwin') || low.includes('mac')) return 'Mac';
  if (low.includes('linux')) return 'Linux';
  return raw || 'OS';
}

export function buildHostResumeCommand(host: Pick<HostItem, 'os'>): string {
  return isWindowsOs(host.os)
    ? 'cc-host service start'
    : '~/.local/bin/cc-host service start || cc-host service start';
}

export const hostsApi = {
  list() {
    return apiFetch<{ items: HostItem[] }>('/api/hosts');
  },

  stop(id: string) {
    return apiFetch<{ ok: true; id: string; stoppedAt: string; rpcAcked: boolean }>(
      `/api/hosts/${encodeURIComponent(id)}/stop`,
      { method: 'POST', body: JSON.stringify({}) },
    );
  },

  createPairingCode(labelHint?: string) {
    return apiFetch<PairingCodeResponse>('/api/hosts/pairing-codes', {
      method: 'POST',
      body: JSON.stringify(labelHint ? { labelHint } : {}),
    });
  },

  update(id: string, patch: { name?: string; cloneRoot?: string; maxConcurrentTasks?: number | null }) {
    return apiFetch<{ ok: true }>(`/api/hosts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  revoke(id: string) {
    return apiFetch<{ ok: true; revokedAt: string }>(`/api/hosts/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  rotateToken(id: string) {
    return apiFetch<{ ok: true; hostId: string; deviceToken: string }>(
      `/api/hosts/${encodeURIComponent(id)}/rotate-token`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
  },

  listDirs(id: string, dirPath?: string) {
    const qs = dirPath && dirPath.trim() ? `?path=${encodeURIComponent(dirPath.trim())}` : '';
    return apiFetch<HostBrowseDirsResponse>(`/api/hosts/${encodeURIComponent(id)}/dirs${qs}`);
  },

  releaseIdleSessions(id: string, harness?: HarnessKind) {
    return apiFetch<{
      ok: true;
      releasedCount: number;
      releasedSessionIds: string[];
      skippedBusyCount: number;
    }>(`/api/hosts/${encodeURIComponent(id)}/release-idle-sessions`, {
      method: 'POST',
      body: JSON.stringify(harness ? { harness } : {}),
    });
  },
};

export interface ProjectItem {
  id: string;
  hostId: string;
  name: string;
  repoPath: string;
  githubRepo?: string | null;
  defaultBranch: string;
  defaultPermissionLevel?: PermissionLevel | null;
  safeCommands: string[];
  deployCommand?: string | null;
  maxConcurrentTasks?: number | null;
  createdAt: string;
}

export type HandoffDisposalPolicy =
  | 'merge_push_deploy'
  | 'merge_and_push'
  | 'merge'
  | 'commit'
  | 'create_pr'
  | 'require_human_approval'
  | 'report_only';

export interface HandoffContractPayload {
  retryContractId?: string;
  reviewerTaskId?: string | null;
  reviewerHarness?: HarnessKind;
  reviewerModel?: string;
  summary?: string;
  criteria?: string;
  disposalPolicy?: HandoffDisposalPolicy;
  deployCommand?: string | null;
  maxRounds?: number;
  triggerMode?: 'immediate' | 'on_turn_settle';
}

export interface HandoffContractSummaryItem {
  id: string;
  sourceTaskId: string;
  sourceTitle?: string | null;
  reviewerTaskId: string;
  reviewerTitle?: string | null;
  reviewerHarness?: HarnessKind | null;
  reviewerModel?: string | null;
  reviewerStatus?: string | null;
  correlationId: string;
  triggerMode: 'immediate' | 'on_turn_settle';
  criteria: string;
  disposalPolicy: HandoffDisposalPolicy;
  deployCommand?: string | null;
  maxRounds: number;
  currentRound: number;
  autoCreatedReviewer: boolean;
  deliveryError?: string;
  disposalScope?: {
    policy: HandoffDisposalPolicy;
    onHumanApproval?: HandoffDisposalPolicy;
    includesDeploy: boolean;
    hasDeployOverride: boolean;
  };
  status:
    | 'armed'
    | 'delivery_failed'
    | 'dispatching'
    | 'in_review'
    | 'changes_requested'
    | 'approved'
    | 'disposed'
    | 'escalated'
    | 'cancelled';
  lastSummary?: string | null;
  verdictSummary?: string | null;
  disposalResult?: Record<string, unknown>;
  pendingApprovalId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CrossSessionEventMeta {
  messageId: string;
  contractId?: string | null;
  correlationId: string;
  roundNo: number;
  maxRounds?: number;
  kind:
    | 'message'
    | 'acceptance_request'
    | 'verdict_approved'
    | 'verdict_changes_requested'
    | 'verdict_escalated';
  fromTaskId?: string | null;
  fromTitle?: string | null;
  fromHarness?: string | null;
  toTaskId: string;
  toTitle?: string | null;
  disposalPolicy?: string | null;
  disposalResult?: Record<string, unknown> | null;
}

export interface TaskHandoffOverview {
  asSource: HandoffContractSummaryItem[];
  asReviewer: HandoffContractSummaryItem[];
  messages: Array<{
    id: string;
    direction: 'inbound' | 'outbound';
    fromTaskId?: string | null;
    fromTitle?: string | null;
    toTaskId: string;
    toTitle?: string | null;
    contractId?: string | null;
    correlationId: string;
    roundNo: number;
    kind: string;
    body: string;
    deliveryStatus: string;
    createdAt: string;
    deliveredAt?: string | null;
  }>;
}

export type StandardRole = 'orchestrator' | 'designer' | 'implementer' | 'reviewer' | 'supervisor';

export interface ExecutorFallbackItem {
  hostId?: string | null;
  harness: HarnessKind;
  channelId?: string | null;
  model: string;
  effort?: string;
}

export interface RoleBindingItem {
  role: StandardRole;
  label: string;
  hostId?: string | null;
  harness: HarnessKind;
  channelId?: string | null;
  model: string;
  effort: string;
  permissionLevel: PermissionLevel;
  fallbacks: ExecutorFallbackItem[];
}

export interface TeamTemplateItem {
  id: string;
  slug: string;
  name: string;
  description: string;
  roles: RoleBindingItem[];
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PreparedHandoffItem {
  source: 'explicit_skill' | 'auto_snapshot';
  path?: string;
  tempPath?: string;
  focusArgs?: string;
  fromHarness: string;
  atMessageEventId: string | null;
  capturedAt: string;
}

export interface StagedSwitchItem {
  fromHarness: string;
  fromChannelId?: string | null;
  fromModel?: string;
  fromEffort?: string;
  targetHarness: HarnessKind;
  targetChannelId: string | null;
  targetModel: string;
  targetEffort: string;
  collaborationMode: 'plan' | 'default';
  bridgeMcpNames: string[];
  bridgeSkillSlugs: string[];
  ruleFilesToAnchor?: string[];
  handoffSource?: 'explicit_skill' | 'auto_snapshot';
  handoffPath?: string;
  handoffTempPath?: string;
  wasPausedFromRunning?: boolean;
  forceFreshSession?: boolean;
  reason?: string;
  stagedAt: string;
}

export interface SwitchPreflightWarningItem {
  kind:
    | 'non_portable_mcp'
    | 'missing_mcp_env'
    | 'non_portable_plugin'
    | 'legacy_host'
    | 'directory_occupied'
    | 'missing_image_capability';
  name: string;
  message: string;
}

export interface SwitchConflictingTaskItem {
  taskId: string;
  title: string;
  harness: string;
}

export interface SwitchRecommendedAlternativeItem {
  harness: HarnessKind;
  model: string;
  effort: string;
  remainingPercent: number | null;
  warningCount: number;
  autoBridgeCount: number;
  compatible: boolean;
}

export interface SwitchPreflightResponse {
  status: 'compatible' | 'needs_confirmation' | 'blocked';
  blockReason?: string;
  sourceHarness: string;
  targetHarness: HarnessKind;
  hostSupportsBridge: boolean;
  detectedDependencies: {
    usedMcpServers: string[];
    usedSkills: string[];
  };
  autoBridgeMcps: string[];
  autoBridgeSkills: string[];
  ruleFilesToAnchor: string[];
  warnings: SwitchPreflightWarningItem[];
  conflictingTasks?: SwitchConflictingTaskItem[];
  recommendedAlternatives: SwitchRecommendedAlternativeItem[];
  willResumeNativeThread?: boolean;
}

export type GoalModeStatus = 'active' | 'verifying' | 'paused' | 'blocked' | 'completed';

export interface GoalAcceptanceCriterion {
  id: string;
  title: string;
  passes: boolean;
  evidence?: string;
  locked?: boolean;
  updatedAt?: string;
}

export type GoalIterationOutcome =
  | 'launched'
  | 'continued_missing_sentinel'
  | 'continued_unchecked_ac'
  | 'continued_verify_failed'
  | 'continued_fallback_switch'
  | 'context_rotated'
  | 'paused_executor_error'
  | 'blocked_thrash'
  | 'blocked_max_iterations'
  | 'completed';

export interface GoalIterationRecord {
  round: number;
  ts: string;
  sessionId?: string | null;
  outcome: GoalIterationOutcome;
  reason: string;
  verifyExitCode?: number | null;
  verifyOutputSnippet?: string;
  diffFingerprint?: string;
}

export interface TaskGoalContract {
  version: 2;
  status: GoalModeStatus;
  objective: string;
  acceptanceCriteria: GoalAcceptanceCriterion[];
  verifyCommand?: string | null;
  completionPromise: string;
  currentIteration: number;
  maxIterations: number;
  autoRotateContext: boolean;
  contextRotatePercent: number;
  consecutiveNoProgress: number;
  lastDiffFingerprint?: string | null;
  lastVerifyFailureHash?: string | null;
  lastDecisionReason?: string | null;
  lastVerifiedAt?: string | null;
  lastVerifyOk?: boolean | null;
  lastVerifyOutput?: string | null;
  history: GoalIterationRecord[];
  createdAt: string;
  updatedAt: string;
  completedAt?: string | null;
}

export interface GoalConfigInput {
  enabled?: boolean;
  objective?: string;
  acceptanceCriteria?: Array<{
    id?: string;
    title: string;
    passes?: boolean;
    evidence?: string;
    locked?: boolean;
  }>;
  verifyCommand?: string | null;
  maxIterations?: number;
  autoRotateContext?: boolean;
  contextRotatePercent?: number;
  completionPromise?: string;
}

export interface GoalActionPayload extends Omit<GoalConfigInput, 'enabled'> {
  action?: 'arm' | 'update' | 'pause' | 'resume' | 'stop' | 'verify_now';
  reviveNow?: boolean;
}

export interface TaskAcceptanceSummary {
  id: string;
  sourceTaskId: string;
  reviewerTaskId: string;
  reviewerTitle?: string | null;
  reviewerHarness?: HarnessKind | null;
  reviewerModel?: string | null;
  reviewerStatus?: string | null;
  correlationId?: string;
  triggerMode?: 'immediate' | 'on_turn_settle' | string;
  criteria?: string;
  disposalPolicy?: HandoffDisposalPolicy | string;
  deployCommand?: string | null;
  reworkPolicy?: string;
  maxRounds?: number;
  currentRound?: number;
  autoCreatedReviewer?: boolean;
  status?:
    | 'armed'
    | 'in_review'
    | 'changes_requested'
    | 'approved'
    | 'disposed'
    | 'escalated'
    | 'cancelled'
    | string;
  lastSummary?: string | null;
  verdictSummary?: string | null;
  findings?: unknown[];
  disposalResult?: Record<string, unknown>;
  pendingApprovalId?: string | null;
  escalationReason?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface TaskItem {
  id: string;
  projectId: string;
  hostId: string;
  title: string;
  description: string;
  status: TaskStatus;
  acceptance?: TaskAcceptanceSummary | null;
  handoffContractId?: string | null;
  handoffStatus?: string | null;
  currentRound?: number | null;
  maxRounds?: number | null;
  reviewerTaskId?: string | null;
  verdict?: string | null;
  verdictSummary?: string | null;
  escalationReason?: string | null;
  mode: WorktreeMode;
  branchName: string | null;
  worktreePath: string | null;
  baseBranch: string;
  harness: HarnessKind;
  channelId?: string | null;
  originalHarness?: string | null;
  originalChannelId?: string | null;
  originalModel?: string | null;
  model: string;
  effort: string;
  permissionLevel: PermissionLevel;
  queueOrder: number;
  queuedOffline: boolean;
  source?: string;
  sourceRef?: Record<string, unknown>;
  prUrl?: string | null;
  prNumber?: number | null;
  parentTaskId?: string | null;
  role?: StandardRole | null;
  teamTemplateId?: string | null;
  lifecycleState?: 'active' | 'settled';
  isResident?: boolean;
  residentKind?: string | null;
  pinnedAt?: string | null;
  pinOrder?: number | null;
  lastVisitedAt?: string | null;
  autoSwitchEnabled?: boolean;
  safeReturnEnabled?: boolean;
  watchdogEnabled?: boolean;
  goal?: TaskGoalContract | null;
  originKind?: 'managed' | 'external_resumed';
  originExternalId?: string | null;
  stagedSwitch?: StagedSwitchItem | null;
  preparedHandoff?: PreparedHandoffItem | null;
  collaborationMode?: 'plan' | 'default';
  anchoredHarnesses?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface DiffCommentItem {
  id: string;
  taskId: string;
  filePath: string;
  lineNumber: number;
  endLine?: number | null;
  side: string;
  body: string;
  sentToAgent: boolean;
  resolvedAt?: string | null;
  createdAt: string;
}

export interface LazyEventDetailResponse {
  id: string;
  seq: number;
  sessionId: string | null;
  eventType: string;
  toolName?: string;
  command?: string;
  filePath?: string;
  fullOutput: string;
  totalByteSize: number;
  truncatedToCap: boolean;
  createdAt: string;
}

export interface TaskTurnIndexItem {
  id: string;
  seq: number;
  turnNumber: number;
  preview: string;
  text: string;
  timestamp: string;
  source: 'live' | 'imported';
}

export interface TaskSupervisorSummary {
  sessionCount: number;
  wakeCount: number;
}

export interface TaskEventGapItem {
  id: string;
  afterEventId: string;
  beforeEventId: string;
  cursor: string;
}

export interface TaskSearchHitItem {
  id: string;
  role: 'user' | 'assistant';
  snippet: string;
  timestamp: string;
  turnId: string | null;
  turnNumber: number | null;
  source: 'live' | 'imported';
}

export interface TaskSupervisorEntryItem {
  id: string;
  sessionId: string;
  wakeAt: string;
  reason: string;
  note?: string;
  replyText: string;
  toolCount: number;
  errorMessage?: string;
  harness: string;
  model: string;
  status: string;
}

export interface TaskEventsPagination {
  hasMore: boolean;
  nextCursor: string | null;
  totalEvents: number;
  historyTruncatedByHost?: boolean;
}

export type TaskHistoryPageResponse =
  | {
      kind: 'events';
      mode?: 'anchor';
      anchorEventId?: string;
      events: TaskDetailResponse['events'];
      hasMore: boolean;
      nextCursor: string | null;
      hasGapAfter?: boolean;
      gapAfterCursor?: string | null;
      gapFilled?: boolean;
      totalEvents: number;
      historyTruncatedByHost?: boolean;
    }
  | {
      kind: 'imported';
      messages: ExternalPreviewMessage[];
      hasMore: boolean;
      nextCursor: string | null;
      historyTruncatedByHost?: boolean;
    };

export interface TaskDetailResponse {
  task: TaskItem;
  sessions: Array<{
    id: string;
    harness: HarnessKind;
    role?: string | null;
    channelId?: string | null;
    model: string;
    effort: string;
    status: string;
    externalThreadId: string | null;
    parentSessionId: string | null;
    handoffSummary: string | null;
    startedAt?: string | null;
    endedAt?: string | null;
  }>;
  events: Array<{
    id: string;
    seq: number;
    sessionId: string | null;
    eventType: string;
    payload: Record<string, unknown>;
    createdAt: string;
  }>;
  eventsPagination?: TaskEventsPagination;
  turnIndex?: TaskTurnIndexItem[];
  supervisorSummary?: TaskSupervisorSummary;
  eventGaps?: TaskEventGapItem[];
  approvals: Array<{
    id: string;
    taskId: string;
    sessionId: string;
    hostId: string;
    harness: HarnessKind;
    category: string;
    title: string;
    commandText: string | null;
    filePath: string | null;
    rawInputJson?: unknown;
    status: 'pending' | 'allowed' | 'denied';
    decisionNote: string | null;
    requestedAt: string;
    resolvedAt: string | null;
  }>;
  comments: DiffCommentItem[];
  artifacts: Array<{
    id: string;
    kind: string;
    title: string;
    filePath: string | null;
    mimeType?: string | null;
    contentText?: string | null;
    metaJson?: Record<string, unknown>;
    createdAt: string;
  }>;
  switches: Array<{
    id: string;
    fromHarness: HarnessKind;
    toHarness: HarnessKind;
    fromChannelId?: string | null;
    toChannelId?: string | null;
    reason: string;
    handoffMarkdown: string;
    createdAt: string;
  }>;
  queueItems?: ThreadQueueItem[];
  checkpoints?: ThreadCheckpointItem[];
  handoffOverview?: TaskHandoffOverview;
}

export interface HostBrowseDirEntry {
  name: string;
  path: string;
  hidden: boolean;
  alreadyRegistered: boolean;
  projectId?: string;
  registeredName?: string;
  markers: string[];
}

export interface HostBrowseDirsResponse {
  hostId: string;
  hostName: string;
  os: string;
  currentPath: string;
  parentPath: string | null;
  currentRegisteredProjectId: string | null;
  currentMarkers: string[];
  quickRoots: Array<{ label: string; path: string }>;
  entries: HostBrowseDirEntry[];
}

export interface ProjectFileEntry {
  path: string;
  isDir: boolean;
  size: number;
}

export const projectsApi = {
  list(hostId?: string) {
    const qs = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    return apiFetch<{ items: ProjectItem[] }>(`/api/projects${qs}`);
  },
  discover(hostId?: string) {
    return apiFetch<{
      ok: true;
      syncedHosts: number;
      totalDiscovered: number;
      projectsDiscovered: number;
    }>('/api/projects/discover', {
      method: 'POST',
      body: JSON.stringify(hostId ? { hostId } : {}),
    });
  },
  files(id: string, subPath?: string) {
    const qs = subPath ? `?subPath=${encodeURIComponent(subPath)}` : '';
    return apiFetch<{
      projectId: string;
      repoPath: string;
      subPath: string;
      items: ProjectFileEntry[];
    }>(`/api/projects/${encodeURIComponent(id)}/files${qs}`);
  },
  searchFiles(id: string, q: string, limit = 20) {
    const sp = new URLSearchParams();
    if (q) sp.set('q', q);
    sp.set('limit', String(limit));
    return apiFetch<{ items: FileSearchMatch[] }>(
      `/api/projects/${encodeURIComponent(id)}/search-files?${sp.toString()}`,
    );
  },
  readFile(id: string, filePath: string) {
    return apiFetch<{
      projectId: string;
      rootPath?: string;
      path: string;
      content: string;
      size: number;
      truncated: boolean;
      isBase64?: boolean;
      mimeType?: string;
    }>(`/api/projects/${encodeURIComponent(id)}/file-content?path=${encodeURIComponent(filePath)}`, {
      timeoutMs: 15_000,
      cache: 'no-store',
    });
  },
  rawFileUrl(id: string, filePath: string) {
    return `/api/projects/${encodeURIComponent(id)}/file-raw?path=${encodeURIComponent(filePath)}`;
  },
  create(payload: {
    hostId: string;
    name: string;
    repoPath: string;
    defaultBranch?: string;
    defaultPermissionLevel?: PermissionLevel | null;
    safeCommands?: string[];
  }) {
    return apiFetch<ProjectItem & { alreadyExisted?: boolean }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  update(
    id: string,
    patch: {
      name?: string;
      githubRepo?: string | null;
      defaultBranch?: string;
      defaultPermissionLevel?: PermissionLevel | null;
      safeCommands?: string[];
      deployCommand?: string | null;
      maxConcurrentTasks?: number | null;
    },
  ) {
    return apiFetch<{ ok: true; id: string }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },
  delete(id: string) {
    return apiFetch<{ ok: true }>(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  previewSyncRules(id: string, targetFiles?: string[]) {
    return apiFetch<{
      sourceFile: string;
      applied: boolean;
      files: Array<{ targetFile: string; changed: boolean; unifiedDiff: string; before: string; after: string }>;
    }>(`/api/projects/${encodeURIComponent(id)}/sync-rules/preview`, {
      method: 'POST',
      body: JSON.stringify({ targetFiles }),
    });
  },
  applySyncRules(id: string, targetFiles?: string[]) {
    return apiFetch<{
      sourceFile: string;
      applied: boolean;
      files: Array<{ targetFile: string; changed: boolean; unifiedDiff: string }>;
    }>(`/api/projects/${encodeURIComponent(id)}/sync-rules/apply`, {
      method: 'POST',
      body: JSON.stringify({ targetFiles }),
    });
  },
  inspectWorktreeConfig(id: string) {
    return apiFetch<WorktreeConfigInspectionItem>(
      `/api/projects/${encodeURIComponent(id)}/worktree-config`,
    );
  },
  branches(id: string) {
    return apiFetch<{ branches: GitBranchListItem[]; source: 'live' | 'fallback' }>(
      `/api/projects/${encodeURIComponent(id)}/branches`,
    );
  },
  approveWorktreeSetup(id: string, setupHash: string) {
    return apiFetch<WorktreeConfigInspectionItem>(
      `/api/projects/${encodeURIComponent(id)}/worktree-config/approve`,
      {
        method: 'POST',
        body: JSON.stringify({ setupHash }),
      },
    );
  },
};

export const SCRATCH_CHAT_PROJECT_PREFIX = 'proj_chat_';

export function isScratchChatProject(project: { id: string } | null | undefined): boolean {
  return Boolean(project?.id?.startsWith(SCRATCH_CHAT_PROJECT_PREFIX));
}

export const tasksApi = {
  list(params?: { q?: string; hostId?: string; projectId?: string; status?: string; role?: string; parentTaskId?: string }) {
    const sp = new URLSearchParams();
    if (params?.q) sp.set('q', params.q);
    if (params?.hostId) sp.set('hostId', params.hostId);
    if (params?.projectId) sp.set('projectId', params.projectId);
    if (params?.status) sp.set('status', params.status);
    if (params?.role) sp.set('role', params.role);
    if (params?.parentTaskId) sp.set('parentTaskId', params.parentTaskId);
    const qs = sp.toString() ? `?${sp.toString()}` : '';
    return apiFetch<{ items: TaskItem[] }>(`/api/tasks${qs}`);
  },
  create(payload: {
    projectId?: string | null;
    hostId?: string | null;
    title?: string;
    description?: string;
    chatOnly?: boolean;
    mode?: WorktreeMode;
    baseBranch?: string;
    harness?: HarnessKind;
    channelId?: string | null;
    model?: string;
    effort?: string;
    permissionLevel?: PermissionLevel;
    teamTemplateId?: string | null;
    role?: StandardRole | null;
    parentTaskId?: string | null;
    approveSetupHash?: string;
    skipSetupScript?: boolean;
    asyncStart?: boolean;
    collaborationMode?: 'plan' | 'default';
    autoSwitchEnabled?: boolean;
    safeReturnEnabled?: boolean;
    watchdogEnabled?: boolean;
    goal?: GoalConfigInput;
    handoffContract?: HandoffContractPayload;
    workflowBlueprint?: {
      id?: string;
      name: string;
      steps?: Array<{ name: string; role?: string }>;
    };
  }) {
    return apiFetch<TaskItem>('/api/tasks', { method: 'POST', body: JSON.stringify(payload) });
  },
  getGoal(id: string) {
    return apiFetch<{
      goal: TaskGoalContract | null;
      suggestedVerifyCommands: string[];
    }>(`/api/tasks/${encodeURIComponent(id)}/goal`);
  },
  updateGoal(id: string, payload: GoalActionPayload) {
    return apiFetch<{
      ok: true;
      goal: TaskGoalContract | null;
      verifyResult?: { ok: boolean; exitCode: number; output: string };
    }>(`/api/tasks/${encodeURIComponent(id)}/goal`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },
  setWatchdog(
    id: string,
    payload: { enabled: boolean; prompt?: string; cronExpr?: string; reviveNow?: boolean },
  ) {
    return apiFetch<{
      ok: true;
      taskId: string;
      watchdogEnabled: boolean;
      automationId: string | null;
      task: TaskItem | null;
    }>(`/api/tasks/${encodeURIComponent(id)}/watchdog`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },
  detail(id: string, opts?: { eventsLimit?: number; mobile?: boolean; includePayloads?: boolean }) {
    const sp = new URLSearchParams();
    if (typeof opts?.eventsLimit === 'number' && Number.isFinite(opts.eventsLimit)) {
      sp.set('eventsLimit', String(Math.floor(opts.eventsLimit)));
    }
    if (opts?.mobile) {
      sp.set('mobile', '1');
    }
    if (opts?.includePayloads) {
      sp.set('includePayloads', '1');
    }
    const qs = sp.toString() ? `?${sp.toString()}` : '';
    return apiFetch<TaskDetailResponse>(`/api/tasks/${encodeURIComponent(id)}${qs}`);
  },
  history(
    id: string,
    opts: {
      before?: string;
      after?: string;
      anchor?: string;
      limit?: number;
      minTurns?: number;
    },
  ) {
    const sp = new URLSearchParams();
    if (opts.before) sp.set('before', opts.before);
    if (opts.after) sp.set('after', opts.after);
    if (opts.anchor) sp.set('anchor', opts.anchor);
    if (typeof opts.limit === 'number' && Number.isFinite(opts.limit)) {
      sp.set('limit', String(Math.floor(opts.limit)));
    }
    if (typeof opts.minTurns === 'number' && Number.isFinite(opts.minTurns) && opts.minTurns > 0) {
      sp.set('minTurns', String(Math.floor(opts.minTurns)));
    }
    return apiFetch<TaskHistoryPageResponse>(
      `/api/tasks/${encodeURIComponent(id)}/history?${sp.toString()}`,
    );
  },
  search(id: string, q: string, limit = 40) {
    const sp = new URLSearchParams();
    if (q) sp.set('q', q);
    sp.set('limit', String(Math.floor(limit)));
    return apiFetch<{ items: TaskSearchHitItem[]; totalMatches: number }>(
      `/api/tasks/${encodeURIComponent(id)}/search?${sp.toString()}`,
    );
  },
  supervisorEvents(id: string) {
    return apiFetch<{
      sessions: TaskDetailResponse['sessions'];
      items: TaskSupervisorEntryItem[];
      notes: Array<{
        id: string;
        taskId: string;
        action: string;
        summary: string;
        targetRole?: string | null;
        createdAt: string;
      }>;
    }>(`/api/tasks/${encodeURIComponent(id)}/supervisor-events`);
  },
  sendMessage(
    id: string,
    prompt: string,
    attachments?: Array<{ name: string; mimeType: string; dataBase64: string }>,
    options?: {
      chips?: ComposerChipItem[];
      dispatchMode?: 'auto' | 'queue' | 'steer';
      steerIntent?: SteerIntent;
      /** Raw Host wire prompt while `prompt` stays the redacted visible event text. */
      wirePromptOverride?: string;
      targetHarness?: HarnessKind;
      targetChannelId?: string | null;
      targetModel?: string;
      targetEffort?: string;
      collaborationMode?: 'plan' | 'default';
      handoffContract?: HandoffContractPayload;
      goal?: GoalConfigInput;
    },
  ) {
    return apiFetch<{
      sessionId?: string;
      queued?: boolean;
      item?: ThreadQueueItem;
      items?: ThreadQueueItem[];
      queueRevision?: number;
      steered?: boolean;
      recordingIncomplete?: boolean;
      mode?: string;
      switched?: boolean;
      handoffMode?: string;
      estimatedTokens?: number;
    }>(`/api/tasks/${encodeURIComponent(id)}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        prompt,
        attachments,
        ...(options?.wirePromptOverride ? { wirePromptOverride: options.wirePromptOverride } : {}),
        ...(options?.chips && options.chips.length > 0 ? { chips: options.chips } : {}),
        ...(options?.dispatchMode ? { dispatchMode: options.dispatchMode } : {}),
        ...(options?.steerIntent ? { steerIntent: options.steerIntent } : {}),
        ...(options?.targetHarness ? { targetHarness: options.targetHarness } : {}),
        ...(options?.targetChannelId !== undefined ? { targetChannelId: options.targetChannelId } : {}),
        ...(options?.targetModel ? { targetModel: options.targetModel } : {}),
        ...(options?.targetEffort ? { targetEffort: options.targetEffort } : {}),
        ...(options?.collaborationMode ? { collaborationMode: options.collaborationMode } : {}),
        ...(options?.handoffContract ? { handoffContract: options.handoffContract } : {}),
        ...(options?.goal ? { goal: options.goal } : {}),
      }),
    });
  },
  listQueue(id: string) {
    return apiFetch<{ items: ThreadQueueItem[]; paused: boolean; queueRevision?: number }>(
      `/api/threads/${encodeURIComponent(id)}/queue`,
    );
  },
  updateQueueItem(
    id: string,
    itemId: string,
    patch: { prompt?: string; chips?: ComposerChipItem[]; position?: number; expectedContent?: QueueItemContent },
  ) {
    return apiFetch<{ item?: ThreadQueueItem | null; items: ThreadQueueItem[]; queueRevision?: number }>(
      `/api/threads/${encodeURIComponent(id)}/queue/${encodeURIComponent(itemId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
  },
  deleteQueueItem(id: string, itemId: string) {
    return apiFetch<QueueRemovalResponse>(
      `/api/threads/${encodeURIComponent(id)}/queue/${encodeURIComponent(itemId)}`,
      { method: 'DELETE' },
    );
  },
  reorderQueue(id: string, orderedIds: string[], expectedRevision?: number) {
    return apiFetch<{ items: ThreadQueueItem[] }>(
      `/api/threads/${encodeURIComponent(id)}/queue/reorder`,
      {
        method: 'POST',
        body: JSON.stringify({ orderedIds, expectedRevision }),
      },
    );
  },
  clearQueue(id: string) {
    return apiFetch<QueueRemovalResponse>(
      `/api/threads/${encodeURIComponent(id)}/queue`,
      { method: 'DELETE' },
    );
  },
  undoQueueRemoval(id: string, removalId: string) {
    return apiFetch<{ restored: number; items: ThreadQueueItem[]; queueRevision?: number }>(
      `/api/threads/${encodeURIComponent(id)}/queue/undo-remove`,
      { method: 'POST', body: JSON.stringify({ removalId }) },
    );
  },
  promoteQueueItem(id: string, itemId: string, intent: QueuePromotionIntent, expectedContent?: QueueItemContent) {
    return apiFetch<{
      sessionId: string; steered: boolean; mode: string; items?: ThreadQueueItem[];
      queueRevision?: number; recordingIncomplete?: boolean;
    }>(
      `/api/threads/${encodeURIComponent(id)}/queue/${encodeURIComponent(itemId)}/promote`,
      {
        method: 'POST',
        body: JSON.stringify({ intent, expectedContent }),
      },
    );
  },
  closeUnconfirmedPromotion(id: string, itemId: string) {
    return apiFetch<{ closed: boolean; items: ThreadQueueItem[]; queueRevision: number }>(
      `/api/threads/${encodeURIComponent(id)}/queue/${encodeURIComponent(itemId)}/close-unconfirmed`,
      { method: 'POST' },
    );
  },
  resumeQueue(id: string) {
    return apiFetch<{ dispatched: boolean; items: ThreadQueueItem[] }>(
      `/api/threads/${encodeURIComponent(id)}/queue/resume`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
  },
  searchFiles(id: string, q: string, limit = 20) {
    const sp = new URLSearchParams();
    if (q) sp.set('q', q);
    sp.set('limit', String(limit));
    return apiFetch<{ items: FileSearchMatch[] }>(
      `/api/threads/${encodeURIComponent(id)}/search-files?${sp.toString()}`,
    );
  },
  interrupt(id: string) {
    return apiFetch<{ ok: true }>(`/api/tasks/${encodeURIComponent(id)}/interrupt`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },
  releaseLock(id: string) {
    return apiFetch<{
      ok: true;
      released: boolean;
      alreadyReleased?: boolean;
      sessionId?: string;
      releasedCount?: number;
    }>(`/api/tasks/${encodeURIComponent(id)}/release-lock`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },
  diff(id: string) {
    return apiFetch<{ files: GitDiffFile[]; totalAdditions: number; totalDeletions: number }>(
      `/api/tasks/${encodeURIComponent(id)}/diff`,
    );
  },
  files(id: string) {
    return apiFetch<{ items: Array<{ path: string; isDir: boolean; size: number }> }>(
      `/api/tasks/${encodeURIComponent(id)}/files`,
    );
  },
  readFile(id: string, filePath: string) {
    return apiFetch<{
      rootPath?: string;
      path: string;
      content: string;
      size: number;
      truncated: boolean;
      isBase64?: boolean;
      mimeType?: string;
    }>(`/api/tasks/${encodeURIComponent(id)}/file-content?path=${encodeURIComponent(filePath)}`, {
      timeoutMs: 15_000,
      cache: 'no-store',
    });
  },
  rawFileUrl(id: string, filePath: string) {
    return `/api/tasks/${encodeURIComponent(id)}/file-raw?path=${encodeURIComponent(filePath)}`;
  },
  updateSettings(
    id: string,
    patch: {
      title?: string;
      description?: string;
      harness?: HarnessKind;
      channelId?: string | null;
      model?: string;
      effort?: string;
      permissionLevel?: PermissionLevel;
    },
  ) {
    return apiFetch<{ ok: true; id: string }>(`/api/tasks/${encodeURIComponent(id)}/settings`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },
  updateLifecycle(
    id: string,
    patch: {
      lifecycleState?: 'active' | 'settled';
      pinned?: boolean;
      pinOrder?: number | null;
      markVisited?: boolean;
    },
  ) {
    return apiFetch<TaskItem>(`/api/tasks/${encodeURIComponent(id)}/lifecycle`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },
  getEventDetail(id: string, seq: number) {
    return apiFetch<LazyEventDetailResponse>(
      `/api/threads/${encodeURIComponent(id)}/events/${encodeURIComponent(String(seq))}/detail`,
    );
  },
  finish(
    id: string,
    action:
      | 'commit'
      | 'commit_and_push'
      | 'merge'
      | 'merge_and_push'
      | 'merge_push_deploy'
      | 'discard',
    commitMessage?: string,
    deployCommand?: string | null,
  ) {
    return apiFetch<{ ok: true; status: string; result?: Record<string, unknown> }>(
      `/api/tasks/${encodeURIComponent(id)}/finish`,
      {
        method: 'POST',
        body: JSON.stringify({
          action,
          commitMessage,
          ...(deployCommand !== undefined ? { deployCommand } : {}),
        }),
      },
    );
  },
  handoffContracts(id: string) {
    return apiFetch<TaskHandoffOverview>(`/api/tasks/${encodeURIComponent(id)}/handoff-contracts`);
  },
  createHandoffContract(id: string, payload: HandoffContractPayload) {
    return apiFetch<{
      ok: true;
      contract: HandoffContractSummaryItem;
      reviewerTask: {
        taskId: string;
        title: string;
        harness: HarnessKind;
        model: string;
        autoCreated: boolean;
      };
      delivery?: string;
    }>(`/api/tasks/${encodeURIComponent(id)}/handoff-contracts`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  cancelHandoffContract(id: string, contractId: string) {
    return apiFetch<{ ok: true; contractId: string; status: 'cancelled' }>(
      `/api/tasks/${encodeURIComponent(id)}/handoff-contracts/${encodeURIComponent(contractId)}`,
      { method: 'DELETE' },
    );
  },
  sendCrossMessage(
    id: string,
    payload: {
      targetTaskId: string;
      message: string;
      attachMyContext?: boolean;
      deliveryMode?: 'auto' | 'queue';
    },
  ) {
    return apiFetch<{
      ok: true;
      messageId: string;
      targetTaskId: string;
      delivery: 'queued' | 'delivered';
    }>(`/api/tasks/${encodeURIComponent(id)}/cross-message`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  addComment(
    id: string,
    payload: { filePath: string; lineNumber: number; endLine?: number; side?: string; body: string },
  ) {
    return apiFetch<DiffCommentItem>(`/api/tasks/${encodeURIComponent(id)}/comments`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  resolveComment(id: string, commentId: string, resolved: boolean) {
    return apiFetch<DiffCommentItem>(
      `/api/tasks/${encodeURIComponent(id)}/comments/${encodeURIComponent(commentId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ resolved }),
      },
    );
  },
  deleteComment(id: string, commentId: string) {
    return apiFetch<{ ok: true }>(
      `/api/tasks/${encodeURIComponent(id)}/comments/${encodeURIComponent(commentId)}`,
      { method: 'DELETE' },
    );
  },
  sendComments(id: string) {
    return apiFetch<{ ok: true; sentCount: number }>(`/api/tasks/${encodeURIComponent(id)}/comments/send`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },
  listCheckpoints(id: string) {
    return apiFetch<{ items: ThreadCheckpointItem[] }>(
      `/api/threads/${encodeURIComponent(id)}/checkpoints`,
    );
  },
  captureCheckpoint(id: string, label?: string) {
    return apiFetch<ThreadCheckpointItem>(`/api/threads/${encodeURIComponent(id)}/checkpoints`, {
      method: 'POST',
      body: JSON.stringify(label ? { label } : {}),
    });
  },
  checkpointDiff(id: string, turnSeq: number, scope: 'turn' | 'working' = 'turn') {
    return apiFetch<{ files: GitDiffFile[]; totalAdditions: number; totalDeletions: number }>(
      `/api/threads/${encodeURIComponent(id)}/checkpoints/${encodeURIComponent(String(turnSeq))}/diff?scope=${scope}`,
    );
  },
  rewind(id: string, payload: { turnSeq: number; restoreFiles: boolean }) {
    return apiFetch<{
      ok: true;
      turnSeq: number;
      restoreFiles: boolean;
      restoredFiles: number;
      refName: string;
      conversationMode: 'native_rollback' | 'portable_handoff_reset';
    }>(`/api/threads/${encodeURIComponent(id)}/rewind`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  resetContext(id: string, action: 'compact' | 'clear') {
    return apiFetch<{
      ok: true;
      action: 'compact' | 'clear';
      sessionId?: string;
      estimatedTokens?: number;
    }>(`/api/tasks/${encodeURIComponent(id)}/context`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    });
  },
  fork(id: string, payload: { fromEventId?: string; fromSeq?: number; title?: string } = {}) {
    return apiFetch<TaskItem>(`/api/tasks/${encodeURIComponent(id)}/fork`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  switchPreflight(
    id: string,
    payload: {
      targetHarness: HarnessKind;
      targetHostId?: string | null;
      targetChannelId?: string | null;
      targetModel?: string;
    },
  ) {
    return apiFetch<SwitchPreflightResponse>(
      `/api/tasks/${encodeURIComponent(id)}/switch-preflight`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  },
  switchExecutor(
    id: string,
    payload: {
      targetHarness: HarnessKind;
      targetChannelId?: string | null;
      targetModel?: string;
      targetEffort?: string;
      executionMode?: 'stage' | 'resume_interrupted' | 'execute';
      collaborationMode?: 'plan' | 'default';
      bridgeMcpNames?: string[];
      bridgeSkillSlugs?: string[];
      interruptConflictingTasks?: boolean;
      forceFreshSession?: boolean;
      followUpPrompt?: string;
      reason?: string;
    },
  ) {
    return apiFetch<{
      ok: true;
      sessionId: string;
      staged?: boolean;
      handoffPath: string;
      handoffTempPath?: string;
      handoffSource?: 'explicit_skill' | 'auto_snapshot';
      handoffMode?: 'full_portable_handoff' | 'delta_since_target_last_seen';
      wasPausedFromRunning?: boolean;
      bridgedMcps?: string[];
      bridgedSkills?: string[];
    }>(`/api/tasks/${encodeURIComponent(id)}/switch-executor`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  draftPr(id: string) {
    return apiFetch<{ title: string; body: string }>(`/api/tasks/${encodeURIComponent(id)}/pr/draft`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },
  createPr(id: string, payload: { title: string; body: string; commitMessage?: string }) {
    return apiFetch<{ ok: true; number: number; url: string; title: string; branchName: string }>(
      `/api/tasks/${encodeURIComponent(id)}/pr`,
      { method: 'POST', body: JSON.stringify(payload) },
    );
  },
  readArtifact(id: string, relPath: string, asBase64 = false, signal?: AbortSignal) {
    return apiFetch<{ path: string; relPath: string; exists: boolean; content: string; size: number }>(
      `/api/tasks/${encodeURIComponent(id)}/artifacts/read?path=${encodeURIComponent(relPath)}&base64=${asBase64}`,
      { signal, cache: 'no-store' },
    );
  },
  writeArtifact(id: string, payload: { relPath: string; content: string; kind?: string; title?: string; isBase64?: boolean }) {
    return apiFetch<{ id: string; path: string; relPath: string }>(
      `/api/tasks/${encodeURIComponent(id)}/artifacts/write`,
      { method: 'POST', body: JSON.stringify(payload) },
    );
  },
  getLedger(id: string) {
    return apiFetch<{
      exists: boolean;
      filePath: string;
      content: string;
      preservedNotes: string;
      meta: Record<string, unknown>;
    }>(`/api/tasks/${encodeURIComponent(id)}/ledger`);
  },
  refreshLedger(id: string) {
    return apiFetch<{
      markdown: string;
      preservedNotes: string;
      completedCount: number;
      pendingCount: number;
      changedFileCount: number;
      turnCount: number;
      estimatedTokens: number;
      artifactId: string;
      writtenToDisk: boolean;
    }>(`/api/tasks/${encodeURIComponent(id)}/ledger/refresh`, { method: 'POST' });
  },
  updateLedgerNotes(id: string, notes: string) {
    return apiFetch<{
      markdown: string;
      preservedNotes: string;
      artifactId: string;
      writtenToDisk: boolean;
    }>(`/api/tasks/${encodeURIComponent(id)}/ledger/notes`, {
      method: 'PUT',
      body: JSON.stringify({ notes }),
    });
  },
  startCrossReview(id: string, payload: { reviewerHarness: HarnessKind; reviewerModel?: string; focusNote?: string }) {
    return apiFetch<{ ok: true; sessionId: string; reviewerHarness: HarnessKind }>(
      `/api/tasks/${encodeURIComponent(id)}/cross-review`,
      { method: 'POST', body: JSON.stringify(payload) },
    );
  },
  applyCrossReview(id: string, targetHarness?: HarnessKind) {
    return apiFetch<{ ok: true; sessionId: string }>(
      `/api/tasks/${encodeURIComponent(id)}/cross-review/apply`,
      { method: 'POST', body: JSON.stringify(targetHarness ? { targetHarness } : {}) },
    );
  },
  manualHandoff(id: string, payload: { targetHarness: HarnessKind; targetModel?: string; note?: string }) {
    return apiFetch<{ ok: true; sessionId: string; handoffMarkdown: string }>(
      `/api/tasks/${encodeURIComponent(id)}/handoff`,
      { method: 'POST', body: JSON.stringify(payload) },
    );
  },
  generateImage(id: string, payload: { prompt: string; refs?: string[]; size?: string; n?: number }) {
    return apiFetch<{ ok: true; sessionId: string; backend: string }>(
      `/api/tasks/${encodeURIComponent(id)}/capabilities/generate-image`,
      { method: 'POST', body: JSON.stringify(payload) },
    );
  },
  adoptArtifact(id: string, artifactId: string) {
    return apiFetch<{ ok: true; id: string; status: string }>(
      `/api/tasks/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(artifactId)}/adopt`,
      { method: 'POST', body: JSON.stringify({}) },
    );
  },
  implementArtifact(
    id: string,
    artifactId: string,
    payload: { targetHarness?: HarnessKind; targetModel?: string; prompt?: string } = {},
  ) {
    return apiFetch<{ ok: true; sessionId: string; harness: HarnessKind }>(
      `/api/tasks/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(artifactId)}/implement`,
      { method: 'POST', body: JSON.stringify(payload) },
    );
  },
  getPlan(id: string) {
    return apiFetch<TaskPlanResponse>(`/api/tasks/${encodeURIComponent(id)}/plan`);
  },
  updatePlan(id: string, steps: PlanStepItem[], expectedUpdatedAt: string) {
    return apiFetch<{ ok: true; id: string; updatedAt?: string; status: string; steps: PlanStepItem[] }>(
      `/api/tasks/${encodeURIComponent(id)}/plan`,
      { method: 'PUT', body: JSON.stringify({ steps, expectedUpdatedAt }) },
    );
  },
  approvePlan(id: string, expectedUpdatedAt: string) {
    return apiFetch<{ ok: true; planId: string; status: string; dispatchFailedSteps?: number[]; dispatchedSubtaskIds: string[] }>(
      `/api/tasks/${encodeURIComponent(id)}/plan/approve`,
      { method: 'POST', body: JSON.stringify({ expectedUpdatedAt }) },
    );
  },
  rejectPlan(id: string, feedbackNote: string, expectedUpdatedAt: string) {
    return apiFetch<{ ok: true; planId: string; status: string }>(
      `/api/tasks/${encodeURIComponent(id)}/plan/reject`,
      { method: 'POST', body: JSON.stringify({ feedbackNote, expectedUpdatedAt }) },
    );
  },
  getTimeline(id: string) {
    return apiFetch<TaskTimelineResponse>(`/api/tasks/${encodeURIComponent(id)}/timeline`);
  },
  wakeSupervisor(id: string, reason: 'manual' | 'event' | 'periodic' | 'stall' = 'manual') {
    return apiFetch<{
      ok: true;
      sessionId?: string | null;
      skippedByQuotaProtection?: boolean;
      sharedQuotaProtection?: TaskTimelineResponse['sharedQuotaProtection'];
      progress?: { completedSteps: number; totalSteps: number };
    }>(`/api/tasks/${encodeURIComponent(id)}/supervisor/wake`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },
  addSupervisorNote(
    id: string,
    payload: {
      action: 'post_note' | 'request_changes' | 'pause_task' | 'escalate' | 'approve_milestone';
      summary: string;
      targetRole?: string;
      requiresConfirmation?: boolean;
    },
  ) {
    return apiFetch<{ ok: true; noteId: string; action: string }>(
      `/api/tasks/${encodeURIComponent(id)}/supervisor/notes`,
      { method: 'POST', body: JSON.stringify(payload) },
    );
  },
};

export const approvalsApi = {
  list(status?: string) {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return apiFetch<{ items: TaskDetailResponse['approvals'] }>(`/api/approvals${qs}`);
  },
  decide(id: string, decision: ApprovalDecisionKind, note?: string) {
    return apiFetch<{ ok: true; status: string }>(`/api/approvals/${encodeURIComponent(id)}/decide`, {
      method: 'POST',
      body: JSON.stringify({ decision, note }),
    });
  },
};

export const pushApi = {
  vapidPublicKey() {
    return apiFetch<{ publicKey: string }>('/api/push/vapid-public-key');
  },
  subscribe(sub: { endpoint: string; keys: { p256dh: string; auth: string } }) {
    return apiFetch<{ ok: true; id: string }>('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify(sub),
    });
  },
};

export interface CodexResetCreditItem {
  id: string;
  resetType?: string;
  status?: string;
  title?: string | null;
  description?: string | null;
  grantedAt?: string | null;
  expiresAt?: string | null;
}

export interface CodexResetCreditsSummary {
  availableCount: number;
  credits?: CodexResetCreditItem[] | null;
}

export interface CodexCreditsSnapshot {
  hasCredits?: boolean;
  unlimited?: boolean;
  balance?: string | null;
}

export interface CodexIndividualLimitSnapshot {
  limit?: string;
  used?: string;
  remainingPercent?: number;
  resetsAt?: string | null;
}

export interface CodexExtraBucketSnapshot {
  limitId: string;
  limitName?: string | null;
  normalModelSlug?: string | null;
  primaryUsedPercent?: number;
  primaryWindowDurationMins?: number;
  primaryResetAt?: string | null;
  secondaryUsedPercent?: number;
  secondaryWindowDurationMins?: number;
  secondaryResetAt?: string | null;
}

export interface CodexCustomProviderMeta {
  id: string;
  name?: string | null;
  baseUrlHost?: string | null;
  wireApi?: string | null;
}

export interface CodexLocalChatgptAuthMeta {
  email?: string | null;
  planType?: string | null;
  accountType?: string | null;
  workspaceName?: string | null;
}

export interface CodexRpcMismatchMeta {
  reason?: string;
  ignoredPlanType?: string;
  ignoredUsedPercent?: number;
  ignoredWindowDurationMins?: number;
  ignoredAccountEmail?: string;
  detectedAt?: string;
}

export interface QuotaStateItem {
  id: string;
  hostId: string;
  harness: HarnessKind;
  modelKey: string;
  usedPercent: number | null;
  status: 'normal' | 'warning' | 'exhausted' | 'unknown';
  resetAt: string | null;
  source: string;
  detail?: {
    sampledAt?: string;
    accountMetaSampledAt?: string;
    providerMode?: 'native' | 'custom' | string;
    customProvider?: CodexCustomProviderMeta;
    localChatgptAuth?: CodexLocalChatgptAuthMeta;
    rpcMismatch?: CodexRpcMismatchMeta;
    planType?: string;
    limitId?: string;
    limitName?: string;
    accountEmail?: string;
    accountType?: string;
    workspaceName?: string;
    accountId?: string;
    userId?: string;
    subscriptionActiveStart?: string;
    subscriptionActiveUntil?: string;
    ordinaryUsageAllowed?: boolean;
    spendControlReached?: boolean;
    rateLimitReachedType?: string;
    credits?: CodexCreditsSnapshot;
    resetCredits?: CodexResetCreditsSummary;
    individualLimit?: CodexIndividualLimitSnapshot;
    extraBuckets?: CodexExtraBucketSnapshot[];
    primaryUsedPercent?: number;
    primaryResetAt?: string;
    secondaryUsedPercent?: number;
    secondaryResetAt?: string;
    window5hPercent?: number;
    window5hResetAt?: string;
    windowDurationMins?: number;
    weeklyPercent?: number;
    weeklyResetAt?: string;
    secondaryWindowDurationMins?: number;
    [k: string]: unknown;
  };
  updatedAt: string;
}

export interface ModelGroupItem {
  id: string;
  slug: string;
  name: string;
  kind: 'equivalence' | 'fallback_chain';
  members: Array<{ harness: HarnessKind; channelId?: string | null; model: string; effort: string }>;
}

export const quotasApi = {
  get() {
    return apiFetch<{ items: QuotaStateItem[]; groups: ModelGroupItem[] }>('/api/quotas');
  },
  refresh() {
    return apiFetch<{ ok: true; polledHosts: number }>('/api/quotas/refresh', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },
  updateGroup(slug: string, members: ModelGroupItem['members']) {
    return apiFetch<{ ok: true }>(`/api/quotas/groups/${encodeURIComponent(slug)}`, {
      method: 'PUT',
      body: JSON.stringify({ members }),
    });
  },
  deleteState(id: string) {
    return apiFetch<{ ok: true }>(`/api/quotas/state/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },
};

export interface StoredHarnessCatalogItem extends HarnessModelCatalog {
  hostId: string;
  updatedAt: string;
}

export type {
  CanonicalToolEventPayload,
  ChannelAuthMode,
  ChannelHeaderEntry,
  ChannelProbeReportPayload,
  ChannelWireProtocol,
  ModelCatalogEntry,
};

export type CarrierHarnessKind = 'claude' | 'codex' | 'droid' | 'dsh';

export interface ChannelModelDef {
  id: string;
  displayName?: string;
  efforts?: string[];
  defaultEffort?: string;
  supportsImageInput?: boolean;
  contextWindowTokens?: number;
  inputPricePer1M?: number;
  outputPricePer1M?: number;
  isDefault?: boolean;
}

export interface ChannelSlotMappingDef {
  defaultModel?: string;
  opusModel?: string;
  sonnetModel?: string;
  haikuModel?: string;
  smallFastModel?: string;
}

export interface ChannelBudgetDef {
  period?: 'daily' | 'weekly' | 'monthly' | 'total';
  maxTokens?: number | null;
  maxCostUsd?: number | null;
  warnAtPercent?: number;
  autoSwitchOnExceed?: boolean;
}

export interface FactoryPoolQuotaSnapshot {
  fiveHourUsedPct: number | null;
  fiveHourResetAt: string | null;
  weeklyUsedPct: number | null;
  weeklyResetAt: string | null;
  monthlyUsedPct: number | null;
  monthlyResetAt: string | null;
  effectiveUsedPct: number;
  effectiveRemainingPct: number;
  exhausted: boolean;
  warning: boolean;
  primaryResetAt: string | null;
}

export interface FactoryDualPoolSummary {
  standard: FactoryPoolQuotaSnapshot;
  core: FactoryPoolQuotaSnapshot;
  overagePreference?: string | null;
  extraUsageBalanceCents?: number | null;
  extraUsageAllowed?: boolean | null;
  accountEmail?: string | null;
  orgName?: string | null;
  sampledAt: string;
}

export interface ModelChannelItem {
  id: string;
  slug: string;
  name: string;
  enabled: boolean;
  wireProtocol: ChannelWireProtocol;
  carrierHarness: CarrierHarnessKind;
  authMode: ChannelAuthMode;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  customHeaderKeys: string[];
  models: ChannelModelDef[];
  slotMapping: ChannelSlotMappingDef;
  budget: ChannelBudgetDef;
  maxOutputTokens: number | null;
  sortOrder: number;
  lastProbedAt: string | null;
  lastProbeOk: boolean | null;
  lastProbeError: string | null;
  createdAt: string;
  updatedAt: string;
  usageSummary: {
    period: 'daily' | 'weekly' | 'monthly' | 'total';
    sessions: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
    budgetUsedPercent: number | null;
    status: 'normal' | 'warning' | 'exhausted';
    factoryPools?: FactoryDualPoolSummary;
  };
}

export interface ModelChannelInput {
  name: string;
  slug?: string;
  enabled?: boolean;
  wireProtocol?: ChannelWireProtocol;
  carrierHarness: CarrierHarnessKind;
  authMode?: ChannelAuthMode;
  baseUrl: string;
  apiKey?: string | null;
  customHeaders?: ChannelHeaderEntry[];
  models?: ChannelModelDef[];
  slotMapping?: ChannelSlotMappingDef;
  budget?: ChannelBudgetDef;
  maxOutputTokens?: number | null;
  sortOrder?: number;
}

export interface ChannelProbeRequest {
  channelId?: string;
  preferredHostId?: string | null;
  wireProtocol?: ChannelWireProtocol;
  carrierHarness?: CarrierHarnessKind;
  authMode?: ChannelAuthMode;
  baseUrl?: string;
  apiKey?: string;
  customHeaders?: ChannelHeaderEntry[];
  testModel?: string;
  verifyInference?: boolean;
}

export type ChannelProbeResult = ChannelProbeReportPayload & {
  executedVia: string;
};

export const modelChannelsApi = {
  list() {
    return apiFetch<{ items: ModelChannelItem[] }>('/api/model-channels');
  },
  create(payload: ModelChannelInput) {
    return apiFetch<ModelChannelItem>('/api/model-channels', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  update(id: string, patch: Partial<ModelChannelInput>) {
    return apiFetch<ModelChannelItem>(`/api/model-channels/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },
  remove(id: string) {
    return apiFetch<{ ok: true; id: string }>(`/api/model-channels/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },
  probe(payload: ChannelProbeRequest) {
    return apiFetch<ChannelProbeResult>('/api/model-channels/probe', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
};

export const modelsApi = {
  list(hostId?: string) {
    const qs = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    return apiFetch<{ items: StoredHarnessCatalogItem[] }>(`/api/models${qs}`);
  },
  refresh(payload: { hostId?: string; harness?: HarnessKind } = {}) {
    return apiFetch<{ ok: true; refreshedHosts: number; items: StoredHarnessCatalogItem[] }>(
      '/api/models/refresh',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  },
};

export interface ExternalPreviewImage {
  mimeType: string;
  dataUrl: string;
}

export interface ExternalContextMeta {
  hasAgentsMd?: boolean;
  hasClaudeMd?: boolean;
  shell?: string;
  detectedModel?: string;
  detectedEffort?: string;
  detectedPermissionLevel?: PermissionLevel;
}

export interface ExternalPreviewMessage {
  id?: string;
  role: 'user' | 'assistant' | 'tool' | 'system' | 'reasoning';
  text: string;
  phase?: 'commentary' | 'final_answer';
  timestamp?: string;
  endTimestamp?: string;
  images?: ExternalPreviewImage[];
  toolMeta?: CanonicalToolEventPayload;
}

export interface ExternalSessionItem {
  id: string;
  hostId: string;
  harness: HarnessKind;
  externalId: string;
  title: string;
  cwd: string | null;
  updatedAt: string;
  activeWriting: boolean;
  lifecycleState?: 'active' | 'settled';
  takenOverTaskId?: string | null;
  divergedAfterTakeover?: boolean;
  snippet?: string | null;
  detectedModel?: string | null;
  detectedEffort?: string | null;
  detectedPermissionLevel?: PermissionLevel | null;
  syncedAt: string;
}

export interface ExternalSessionPreviewResponse {
  item: ExternalSessionItem;
  projectId: string | null;
  online: boolean;
  messages: ExternalPreviewMessage[];
  contextMeta?: ExternalContextMeta;
  hasMore?: boolean;
  nextCursor?: string | null;
  totalMessages?: number;
  historyTruncatedByHost?: boolean;
}

export const externalApi = {
  list(q?: string) {
    const qs = q ? `?q=${encodeURIComponent(q)}` : '';
    return apiFetch<{ items: ExternalSessionItem[] }>(`/api/external-sessions${qs}`);
  },
  updateLifecycle(id: string, patch: { lifecycleState: 'active' | 'settled' }) {
    return apiFetch<{ ok: true; id: string; lifecycleState: 'active' | 'settled' }>(
      `/api/external-sessions/${encodeURIComponent(id)}/lifecycle`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
  },
  sync(hostId?: string) {
    return apiFetch<{
      ok: true;
      syncedHosts: number;
      totalDiscovered: number;
      projectsDiscovered?: number;
    }>('/api/external-sessions/sync', {
      method: 'POST',
      body: JSON.stringify(hostId ? { hostId } : {}),
    });
  },
  preview(id: string, opts?: { before?: string; limit?: number }) {
    const sp = new URLSearchParams();
    if (opts?.before) sp.set('before', opts.before);
    if (typeof opts?.limit === 'number' && Number.isFinite(opts.limit)) {
      sp.set('limit', String(Math.floor(opts.limit)));
    }
    const qs = sp.toString() ? `?${sp.toString()}` : '';
    return apiFetch<ExternalSessionPreviewResponse>(
      `/api/external-sessions/${encodeURIComponent(id)}/preview${qs}`,
    );
  },
  files(id: string, subPath?: string) {
    const qs = subPath ? `?subPath=${encodeURIComponent(subPath)}` : '';
    return apiFetch<{
      sessionId: string;
      rootPath: string;
      subPath: string;
      items: ProjectFileEntry[];
    }>(`/api/external-sessions/${encodeURIComponent(id)}/files${qs}`);
  },
  readFile(id: string, filePath: string) {
    return apiFetch<{
      sessionId: string;
      rootPath: string;
      path: string;
      content: string;
      size: number;
      truncated: boolean;
      isBase64?: boolean;
      mimeType?: string;
    }>(`/api/external-sessions/${encodeURIComponent(id)}/file-content?path=${encodeURIComponent(filePath)}`, {
      timeoutMs: 15_000,
      cache: 'no-store',
    });
  },
  rawFileUrl(id: string, filePath: string) {
    return `/api/external-sessions/${encodeURIComponent(id)}/file-raw?path=${encodeURIComponent(filePath)}`;
  },
  switchPreflight(
    id: string,
    payload: {
      targetHarness: HarnessKind;
      targetHostId?: string | null;
      targetChannelId?: string | null;
      targetModel?: string;
    },
  ) {
    return apiFetch<SwitchPreflightResponse>(
      `/api/external-sessions/${encodeURIComponent(id)}/switch-preflight`,
      { method: 'POST', body: JSON.stringify(payload) },
    );
  },
  takeover(
    id: string,
    opts: {
      force?: boolean;
      projectId?: string;
      initialPrompt?: string;
      resumeInterrupted?: boolean;
      targetHarness?: HarnessKind;
      targetChannelId?: string | null;
      model?: string;
      effort?: string;
      permissionLevel?: PermissionLevel;
      collaborationMode?: 'plan' | 'default';
      bridgeMcpNames?: string[];
      bridgeSkillSlugs?: string[];
      attachments?: Array<{ name: string; mimeType: string; dataBase64: string }>;
    } = {},
  ) {
    return apiFetch<{ ok: true; taskId: string; sessionId: string; harness: HarnessKind; externalThreadId: string }>(
      `/api/external-sessions/${encodeURIComponent(id)}/takeover`,
      { method: 'POST', body: JSON.stringify(opts) },
    );
  },
};

export interface GithubRepoItem {
  name: string;
  nameWithOwner: string;
  description: string;
  url: string;
  sshUrl: string;
  defaultBranch: string;
  isPrivate: boolean;
  updatedAt: string;
}

export interface GithubIssueItem {
  number: number;
  title: string;
  body: string;
  url: string;
  state: string;
  author: string;
  labels: string[];
  comments: Array<{ author: string; body: string }>;
  updatedAt: string;
}

export interface GithubPRItem {
  number: number;
  title: string;
  body: string;
  url: string;
  headRefName: string;
  baseRefName: string;
  author: string;
  updatedAt: string;
}

export interface GithubPRCommentItem {
  id: string;
  kind: string;
  author: string;
  path?: string;
  line?: number;
  body: string;
  createdAt?: string;
}

export const githubApi = {
  listRepos(hostId: string, limit = 30) {
    return apiFetch<{ items: GithubRepoItem[] }>(
      `/api/github/repos?hostId=${encodeURIComponent(hostId)}&limit=${limit}`,
    );
  },
  cloneRepo(payload: { hostId: string; nameWithOwner: string; cloneUrl?: string; repoName?: string; cloneRoot?: string }) {
    return apiFetch<ProjectItem>('/api/github/clone', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  listIssues(projectId: string) {
    return apiFetch<{ items: GithubIssueItem[] }>(`/api/github/projects/${encodeURIComponent(projectId)}/issues`);
  },
  createTaskFromIssue(
    projectId: string,
    issueNumber: number,
    payload: {
      title?: string;
      body?: string;
      url?: string;
      comments?: Array<{ author?: string; body: string }>;
      harness?: HarnessKind;
      channelId?: string | null;
      model?: string;
      effort?: string;
      permissionLevel?: PermissionLevel;
    },
  ) {
    return apiFetch<TaskItem>(
      `/api/github/projects/${encodeURIComponent(projectId)}/issues/${issueNumber}/task`,
      { method: 'POST', body: JSON.stringify(payload) },
    );
  },
  listPrs(projectId: string) {
    return apiFetch<{ items: GithubPRItem[] }>(`/api/github/projects/${encodeURIComponent(projectId)}/prs`);
  },
  listPrComments(projectId: string, prNumber: number) {
    return apiFetch<{
      number: number;
      title: string;
      url: string;
      headRefName: string;
      baseRefName: string;
      comments: GithubPRCommentItem[];
    }>(`/api/github/projects/${encodeURIComponent(projectId)}/prs/${prNumber}/comments`);
  },
  createPrFixTask(
    projectId: string,
    prNumber: number,
    payload: {
      prTitle?: string;
      prUrl?: string;
      headRefName: string;
      baseRefName?: string;
      comments: Array<{ id?: string; author?: string; path?: string; line?: number; body: string }>;
      harness?: HarnessKind;
      channelId?: string | null;
      model?: string;
      effort?: string;
      permissionLevel?: PermissionLevel;
    },
  ) {
    return apiFetch<TaskItem>(
      `/api/github/projects/${encodeURIComponent(projectId)}/prs/${prNumber}/fix-task`,
      { method: 'POST', body: JSON.stringify(payload) },
    );
  },
};

export interface WorkflowStepDef {
  name: string;
  role?: string;
  hostId?: string | null;
  harness: HarnessKind;
  channelId?: string | null;
  model: string;
  effort: string;
  permissionLevel: PermissionLevel;
  promptTemplate: string;
  outputArtifact?: string;
  reviewGate?: boolean;
  loopBackToStep?: number;
  maxLoops?: number | null;
  fallbacks?: ExecutorFallbackItem[];
  pinnedExecutor?: boolean;
}

export interface WorkflowItem {
  id: string;
  slug: string;
  name: string;
  description: string;
  steps: WorkflowStepDef[];
  isBuiltin: boolean;
  updatedAt: string;
}

export interface WorkflowStepRunSummary {
  id: string;
  stepIndex: number;
  stepName: string;
  harness: string;
  channelId?: string | null;
  role?: string | null;
  model: string;
  status: string;
  iteration: number;
  verdict?: string | null;
  outputArtifactPath?: string | null;
  startedAt: string;
  endedAt: string | null;
}

export interface WorkflowRunItem {
  id: string;
  workflowId: string;
  taskId: string;
  status: string;
  currentStepIndex: number;
  loopCount: number;
  autoSwitchEnabled: boolean;
  startedAt: string;
  endedAt: string | null;
  workflowName?: string;
  totalSteps?: number;
  taskTitle?: string | null;
  projectId?: string | null;
  taskStatus?: string | null;
  steps?: WorkflowStepRunSummary[];
}

export const workflowsApi = {
  list() {
    return apiFetch<{ items: WorkflowItem[] }>('/api/workflows');
  },
  create(payload: { slug: string; name: string; description?: string; steps: WorkflowStepDef[] }) {
    return apiFetch<WorkflowItem>('/api/workflows', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  update(id: string, payload: { name?: string; description?: string; steps?: WorkflowStepDef[] }) {
    return apiFetch<WorkflowItem>(`/api/workflows/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },
  saveSteps(id: string, payload: { steps: WorkflowStepDef[] }) {
    return apiFetch<WorkflowItem>(`/api/workflows/${encodeURIComponent(id)}/steps`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },
  resetSteps(id: string) {
    return apiFetch<WorkflowItem>(`/api/workflows/${encodeURIComponent(id)}/steps`, {
      method: 'DELETE',
    });
  },
  delete(id: string) {
    return apiFetch<{ ok: true }>(`/api/workflows/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },
  run(
    workflowId: string,
    payload: {
      projectId: string;
      title: string;
      description?: string;
      teamTemplateId?: string | null;
      mode?: 'worktree' | 'main_dir';
      maxLoops?: number | null;
      stepsOverride?: WorkflowStepDef[];
      autoSwitchEnabled?: boolean;
      safeReturnEnabled?: boolean;
    },
  ) {
    return apiFetch<{ runId: string; taskId: string; workflowId: string; status: string }>(
      `/api/workflows/${encodeURIComponent(workflowId)}/run`,
      { method: 'POST', body: JSON.stringify(payload) },
    );
  },
  listRuns() {
    return apiFetch<{ items: WorkflowRunItem[] }>('/api/workflows/runs');
  },
  getRun(runId: string) {
    return apiFetch<{ run: WorkflowRunItem; steps: WorkflowStepRunSummary[] }>(
      `/api/workflows/runs/${encodeURIComponent(runId)}`,
    );
  },
  cancelRun(runId: string) {
    return apiFetch<{ ok: true; id: string; status: string }>(
      `/api/workflows/runs/${encodeURIComponent(runId)}/cancel`,
      { method: 'POST' },
    );
  },
  resumeRun(
    runId: string,
    payload?: {
      overrideHarness?: HarnessKind;
      overrideChannelId?: string | null;
      overrideModel?: string;
      overrideEffort?: string;
      autoSwitchEnabled?: boolean;
    },
  ) {
    return apiFetch<{
      ok: true;
      id: string;
      status: string;
      stepIndex: number;
      harness: HarnessKind;
      channelId: string | null;
      model: string;
    }>(`/api/workflows/runs/${encodeURIComponent(runId)}/resume`, {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    });
  },
};

export interface AutomationItem {
  id: string;
  projectId: string;
  hostId: string;
  name: string;
  cronExpr: string;
  timezone: string;
  mode: 'task' | 'workflow' | 'watchdog_task' | 'wake_task' | 'backlog_drain';
  workflowId: string | null;
  targetTaskId?: string | null;
  prompt: string;
  drainMode?: 'serial' | 'parallel';
  maxConcurrency?: number;
  harness: HarnessKind;
  channelId?: string | null;
  model: string;
  effort: string;
  offlinePolicy: 'queue' | 'skip';
  enabled: boolean;
  lastRunAt: string | null;
  runAt?: string | null;
  maxRuns?: number | null;
  runCount?: number;
}

export interface UsageSummaryResponse {
  disclaimer: string;
  days: number;
  totals: {
    sessions: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    rateLimits: number;
    imageCalls: number;
  };
  byHarness: Array<{
    harness: string;
    sessions: number;
    inputTokens: number;
    outputTokens: number;
    rateLimits: number;
    imageCalls: number;
  }>;
  byChannel?: Array<{
    channelId: string;
    channelName: string;
    carrierHarness: string;
    wireProtocol: string;
    sessions: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
    rateLimits: number;
  }>;
}

export const automationsApi = {
  list() {
    return apiFetch<{
      items: AutomationItem[];
      recentRuns: Array<{ id: string; automationId: string; taskId: string | null; status: string; note: string | null; triggeredAt: string }>;
    }>('/api/automations');
  },
  create(payload: {
    projectId?: string;
    name: string;
    cronExpr: string;
    delaySeconds?: number;
    runAt?: string | null;
    maxRuns?: number | null;
    timezone?: string;
    mode?: 'task' | 'workflow' | 'watchdog_task' | 'wake_task' | 'backlog_drain';
    targetTaskId?: string | null;
    prompt: string;
    drainMode?: 'serial' | 'parallel';
    maxConcurrency?: number;
    harness?: HarnessKind;
    channelId?: string | null;
    model?: string;
    effort?: string;
    offlinePolicy?: 'queue' | 'skip';
  }) {
    return apiFetch<AutomationItem>('/api/automations', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  update(
    id: string,
    payload: {
      name?: string;
      cronExpr?: string;
      mode?: 'task' | 'workflow' | 'watchdog_task' | 'wake_task' | 'backlog_drain';
      targetTaskId?: string | null;
      offlinePolicy?: 'queue' | 'skip';
      enabled?: boolean;
      prompt?: string;
      drainMode?: 'serial' | 'parallel';
      maxConcurrency?: number;
    },
  ) {
    return apiFetch<{ ok: true; id: string }>(`/api/automations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },
  trigger(id: string) {
    return apiFetch<{ ok: true; runId: string; status: string; taskId: string | null }>(
      `/api/automations/${encodeURIComponent(id)}/trigger`,
      { method: 'POST', body: JSON.stringify({}) },
    );
  },
  delete(id: string) {
    return apiFetch<{ ok: true }>(`/api/automations/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
};

export interface UsageTokenMetrics {
  uncachedInputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  actualCostUsd: number;
  subscriptionEquivalentUsd: number;
  equivalentCostUsd: number;
}

export interface UsageAnalyticsSeriesPoint {
  bucket: string;
  label: string;
  uncachedInputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  actualCostUsd: number;
  subscriptionEquivalentUsd: number;
  turns: number;
  byHarness: Record<string, number>;
  byOrchestration: Record<string, number>;
}

export interface UsageAnalyticsResponse {
  disclaimer: string;
  range: {
    from: string;
    to: string;
    granularity: 'hour' | 'day' | 'week' | 'month';
  };
  totals: UsageTokenMetrics & {
    tasks: number;
    sessions: number;
    turns: number;
    exactTurns: number;
    estimatedTurns: number;
    avgTokensPerTurn: number;
    rateLimits: number;
    imageCalls: number;
  };
  series: UsageAnalyticsSeriesPoint[];
  byHarness: Array<
    UsageTokenMetrics & {
      harness: string;
      sessions: number;
      turns: number;
      rateLimits: number;
      imageCalls: number;
    }
  >;
  byChannel: Array<
    UsageTokenMetrics & {
      channelId: string;
      channelName: string;
      billingKind: 'subscription' | 'byok_api';
      channelKind?: 'byok_api' | 'subscription_channel' | 'native_cli';
      carrierHarness: string;
      wireProtocol: string;
      enabled?: boolean;
      isDeleted?: boolean;
      providerHint?: string | null;
      sessions: number;
      turns: number;
      rateLimits: number;
    }
  >;
  byModel: Array<
    UsageTokenMetrics & {
      model: string;
      harness: string;
      effort: string;
      sessions: number;
      turns: number;
      avgTokensPerTurn: number;
      reasoningSharePercent: number;
    }
  >;
  byProject: Array<
    UsageTokenMetrics & {
      projectId: string;
      projectName: string;
      hostId: string;
      hostName: string;
      tasks: number;
      turns: number;
    }
  >;
  byHost: Array<
    UsageTokenMetrics & {
      hostId: string;
      hostName: string;
      online: boolean;
      tasks: number;
      turns: number;
    }
  >;
  byOrchestration: Array<
    UsageTokenMetrics & {
      source: string;
      tasks: number;
      sessions: number;
      turns: number;
    }
  >;
  byRole: Array<
    UsageTokenMetrics & {
      role: string;
      sessions: number;
      turns: number;
    }
  >;
  topTasks: Array<
    UsageTokenMetrics & {
      taskId: string;
      title: string;
      projectId: string | null;
      projectName: string;
      harnesses: string[];
      orchestrationSource: string;
      turns: number;
      lastActiveAt: string | null;
    }
  >;
}

export interface TaskUsageTurnItem {
  id: string;
  turnIndex: number;
  sessionId: string | null;
  harness: string;
  model: string;
  effort: string;
  billingKind: 'subscription' | 'byok_api';
  sessionRole: string;
  uncachedInputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  contextUsedTokens: number | null;
  contextWindowTokens: number | null;
  actualCostUsd: number;
  equivalentCostUsd: number;
  isEstimated: boolean;
  recordedAt: string;
}

export interface TaskUsageSummaryResponse {
  taskId: string;
  totals: UsageTokenMetrics & {
    turns: number;
    exactTurns: number;
    estimatedTurns: number;
  };
  byHarness: Array<
    UsageTokenMetrics & {
      harness: string;
      channelId: string | null;
      channelName: string | null;
      billingKind: 'subscription' | 'byok_api';
      turns: number;
      sharePercent: number;
    }
  >;
  turns: TaskUsageTurnItem[];
}

export interface ModelPricingOverrideItem {
  id: string;
  modelPattern: string;
  displayName: string;
  inputPricePer1M: number;
  cacheWritePricePer1M: number;
  cacheReadPricePer1M: number;
  outputPricePer1M: number;
  updatedAt: string;
}

export interface ModelPricingCatalogResponse {
  publicPresets: Array<{
    pattern: string;
    displayName: string;
    provider: string;
    matchers: string[];
    inputPricePer1M: number;
    cacheWritePricePer1M: number;
    cacheReadPricePer1M: number;
    outputPricePer1M: number;
  }>;
  overrides: ModelPricingOverrideItem[];
}

export const usageApi = {
  summary(days = 30) {
    return apiFetch<UsageSummaryResponse>(`/api/usage/summary?days=${days}`);
  },
  analytics(params: {
    days?: number;
    from?: string;
    to?: string;
    granularity?: 'hour' | 'day' | 'week' | 'month';
    tzOffsetMinutes?: number;
    projectId?: string;
    hostId?: string;
    harness?: string;
    channelId?: string;
    billingKind?: 'subscription' | 'byok_api';
    model?: string;
    orchestrationSource?: string;
    sessionRole?: string;
  } = {}) {
    const q = new URLSearchParams();
    if (params.days !== undefined) q.set('days', String(params.days));
    if (params.from) q.set('from', params.from);
    if (params.to) q.set('to', params.to);
    if (params.granularity) q.set('granularity', params.granularity);
    if (params.tzOffsetMinutes !== undefined) q.set('tzOffsetMinutes', String(params.tzOffsetMinutes));
    if (params.projectId) q.set('projectId', params.projectId);
    if (params.hostId) q.set('hostId', params.hostId);
    if (params.harness) q.set('harness', params.harness);
    if (params.channelId) q.set('channelId', params.channelId);
    if (params.billingKind) q.set('billingKind', params.billingKind);
    if (params.model) q.set('model', params.model);
    if (params.orchestrationSource) q.set('orchestrationSource', params.orchestrationSource);
    if (params.sessionRole) q.set('sessionRole', params.sessionRole);
    const qs = q.toString();
    return apiFetch<UsageAnalyticsResponse>(`/api/usage/analytics${qs ? `?${qs}` : ''}`);
  },
  taskSummary(taskId: string) {
    return apiFetch<TaskUsageSummaryResponse>(`/api/usage/tasks/${encodeURIComponent(taskId)}`);
  },
  pricing() {
    return apiFetch<ModelPricingCatalogResponse>('/api/usage/pricing');
  },
  upsertPricing(payload: {
    modelPattern: string;
    displayName?: string;
    inputPricePer1M: number;
    cacheWritePricePer1M?: number;
    cacheReadPricePer1M?: number;
    outputPricePer1M: number;
  }) {
    return apiFetch<{ ok: true; item: ModelPricingOverrideItem }>('/api/usage/pricing', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },
  deletePricing(id: string) {
    return apiFetch<{ ok: true }>(`/api/usage/pricing/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },
  subscriptions(params: { hostId?: string; tzOffsetMinutes?: number } = {}) {
    const q = new URLSearchParams();
    if (params.hostId) q.set('hostId', params.hostId);
    if (params.tzOffsetMinutes !== undefined) {
      q.set('tzOffsetMinutes', String(params.tzOffsetMinutes));
    }
    const qs = q.toString();
    return apiFetch<SubscriptionQuotaDashboardResponse>(
      `/api/usage/subscriptions${qs ? `?${qs}` : ''}`,
    );
  },
  upsertSubscriptionPlan(payload: UpsertSubscriptionPlanPayload) {
    return apiFetch<{ ok: true; config: Record<string, unknown> }>('/api/usage/subscriptions/plan', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },
};

export interface SubscriptionPlanPoolBudget {
  budget5hUsd: number | null;
  budgetWeeklyUsd: number | null;
  budgetMonthlyUsd?: number | null;
}

export interface SubscriptionPlanPreset {
  id: string;
  harness: string;
  label: string;
  shortLabel: string;
  monthlyPriceUsd: number | null;
  has5hWindow: boolean;
  unsupported5hReason?: string;
  hasWeeklyWindow: boolean;
  unsupportedWeeklyReason?: string;
  budget5hUsd: number | null;
  budgetWeeklyUsd: number | null;
  budgetMonthlyUsd?: number | null;
  poolBudgets?: Record<string, SubscriptionPlanPoolBudget>;
  referenceTokens5h: number | null;
  referenceTokensWeekly: number | null;
  highlights: string;
}

export interface SubscriptionWindowMetrics {
  turns: number;
  uncachedInputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  equivalentCostUsd: number;
  actualCostUsd: number;
}

export interface SubscriptionWindowGauge {
  supported: boolean;
  unsupportedReason: string | null;
  usedPercent: number | null;
  remainingPercent: number | null;
  officialUsedPercent: number | null;
  estimatedUsedPercent: number | null;
  hasExplicitBudgetCeiling: boolean;
  elapsedPercent: number | null;
  expectedRemainingPercent: number | null;
  paceDeltaPercent: number | null;
  paceStage: 'on_pace' | 'reserve' | 'deficit' | 'critical_deficit' | null;
  willLastUntilReset: boolean | null;
  dailyTargetPercent: number | null;
  externalUsageDetected: boolean;
  partialCoverageDetected: boolean;
  managedEquivalentCostUsd: number;
  localExternalEquivalentCostUsd: number;
  source:
    | 'official_telemetry'
    | 'calibrated_hybrid'
    | 'local_transcript'
    | 'ledger_estimate'
    | 'unsupported';
  status: 'normal' | 'warning' | 'exhausted' | 'unlimited';
  windowStartAt: string | null;
  resetAt: string | null;
  burnRateUsdPerHour: number;
  burnRateTokensPerMin: number;
  pacingRatio: number | null;
  projectedExhaustionAt: string | null;
  budgetUsd: number | null;
  budgetTokens: number | null;
  impliedBudgetUsd: number | null;
  planReferenceUsd: number | null;
  estimatedRemainingUsd: number | null;
  empiricalLowerBoundUsd: number | null;
  empiricalWindowCapacityUsd: number | null;
  estimatedRemainingTurns: number | null;
  estimatedRemainingDecodeMinutes: number | null;
  metrics: SubscriptionWindowMetrics;
}

export interface SubscriptionValueTrack {
  window5hEquivalentUsd: number;
  window5hManagedUsd: number;
  window5hLocalExternalUsd: number;
  window5hTokens: number;
  weeklyEquivalentUsd: number;
  weeklyManagedUsd: number;
  weeklyLocalExternalUsd: number;
  weeklyTokens: number;
  weeklyTurns: number;
  weeklyCacheHitRate: number;
  projectedMonthlyEquivalentUsd: number;
  monthlyPlanFeeUsd: number | null;
  roiMultiplier: number | null;
  plan5hCapacityUsd: number | null;
  planWeeklyCapacityUsd: number | null;
  planMonthlyCapacityUsd: number | null;
  planWeeklyRemainingUsd: number | null;
  planCapacityMultiplier: number | null;
  coverageMode: 'full_local_and_managed' | 'managed_only' | 'partial_external' | 'none';
}

export interface SubscriptionSubPoolItem {
  key: string;
  label: string;
  fiveHourUsedPct: number | null;
  fiveHourResetAt: string | null;
  weeklyUsedPct: number | null;
  weeklyResetAt: string | null;
  monthlyUsedPct: number | null;
  monthlyResetAt: string | null;
  equivalentCostUsd7d?: number | null;
  sharePct7d?: number | null;
}

export interface SubscriptionModelTpsItem {
  model: string;
  avgDecodeTps: number | null;
  peakDecodeTps: number | null;
  avgTtftMs: number | null;
  sampledTurns: number;
  turns7d: number;
  outputTokens7d: number;
  totalTokens7d: number;
  equivalentCostUsd7d: number;
}

export interface SubscriptionQuotaPoolItem {
  key: string;
  label: string;
  modelsHint: string | null;
  status: 'normal' | 'warning' | 'exhausted';
  bindingWindow: '5h' | 'weekly' | 'monthly' | null;
  bindingNote: string | null;
  window5h: SubscriptionWindowGauge;
  windowWeekly: SubscriptionWindowGauge;
  windowMonthly: SubscriptionWindowGauge | null;
  models: SubscriptionModelTpsItem[];
}

export interface SubscriptionQuotaCardItem {
  key: string;
  scopeKey: string;
  harness: string;
  channelId: string | null;
  hostId: string | null;
  hostName: string | null;
  title: string;
  accountEmail: string | null;
  providerNote: string | null;
  planId: string;
  planLabel: string;
  planPriceMonthlyUsd: number | null;
  planSource: 'telemetry_detected' | 'auto_inferred' | 'user_configured' | 'unconfigured';
  custom5hCostUsd: number | null;
  customWeeklyCostUsd: number | null;
  custom5hTokens: number | null;
  customWeeklyTokens: number | null;
  availablePlans: SubscriptionPlanPreset[];
  telemetrySampledAt: string | null;
  resetCreditsAvailable: number | null;
  window5h: SubscriptionWindowGauge;
  windowWeekly: SubscriptionWindowGauge;
  pools: SubscriptionQuotaPoolItem[];
  subPools: SubscriptionSubPoolItem[];
  valueTrack: SubscriptionValueTrack;
  tpsAndLatency: {
    avgDecodeTps: number | null;
    peakDecodeTps: number | null;
    avgTtftMs: number | null;
    sampledTurns: number;
    byModel: SubscriptionModelTpsItem[];
  };
}

export interface SubscriptionTimelineBucket {
  bucket: string;
  label: string;
  totalTokens: number;
  outputTokens: number;
  equivalentCostUsd: number;
  turns: number;
  byHarness: Record<string, number>;
}

export interface SubscriptionQuotaDashboardResponse {
  generatedAt: string;
  summary: {
    activeSubscriptions: number;
    constrainedCount: number;
    fastBurnCount: number;
    tightest5h: {
      title: string;
      harness: string;
      remainingPercent: number;
      resetAt: string | null;
    } | null;
    tightestWeekly: {
      title: string;
      harness: string;
      remainingPercent: number;
      resetAt: string | null;
    } | null;
    earliestProjectedExhaustion: {
      title: string;
      harness: string;
      window: '5h' | 'weekly';
      at: string;
    } | null;
    window5hTotalEquivalentUsd: number;
    window5hTotalTokens: number;
    weeklyTotalEquivalentUsd: number;
    weeklyTotalTokens: number;
    overallAvgDecodeTps: number | null;
    overallPeakDecodeTps: number | null;
    overallAvgTtftMs: number | null;
    estimatedMonthlySubscriptionFeeUsd: number;
    projectedMonthlyEquivalentUsd: number;
    valueRoiMultiplier: number | null;
    totalPlanWeeklyCapacityUsd: number;
    totalPlanWeeklyRemainingUsd: number;
  };
  items: SubscriptionQuotaCardItem[];
  hourly5hTimeline: SubscriptionTimelineBucket[];
  daily7dTimeline: SubscriptionTimelineBucket[];
  planCatalog: SubscriptionPlanPreset[];
}

export interface UpsertSubscriptionPlanPayload {
  scopeKey: string;
  hostId?: string | null;
  harness: string;
  channelId?: string | null;
  planId: string;
  custom5hCostUsd?: number | null;
  customWeeklyCostUsd?: number | null;
  custom5hTokens?: number | null;
  customWeeklyTokens?: number | null;
}

export interface PlanStepItem {
  stepNo: number;
  title: string;
  role: StandardRole;
  goal: string;
  harness?: HarnessKind;
  channelId?: string | null;
  model?: string;
  effort?: string;
  dependsOn: number[];
  designArtifactId?: string;
  subtaskId?: string | null;
  status?: 'pending' | 'dispatching' | 'dispatched' | 'completed' | 'failed';
  dispatchError?: string;
}

export interface TaskPlanResponse {
  plan: {
    id: string;
    taskId: string;
    status: 'pending_review' | 'approved' | 'rejected';
    feedbackNote: string | null;
    steps: PlanStepItem[];
    createdAt: string;
    updatedAt: string;
  } | null;
  subtasks: Array<{
    id: string;
    title: string;
    role: StandardRole | null;
    status: string;
    harness: HarnessKind;
    model: string;
    branchName: string | null;
  }>;
}

export interface TaskTimelineResponse {
  taskId: string;
  title: string;
  status: string;
  progress: { completedSteps: number; totalSteps: number };
  sharedQuotaProtection: {
    active: boolean;
    role: string;
    priority: number;
    quotaStatus: string;
    throttleMultiplier: number;
    downgradeModel?: string;
    downgradeEffort?: string;
    reason: string;
  };
  supervisorMarkdown: string;
  notes: Array<{
    id: string;
    action: string;
    summary: string;
    targetRole: string | null;
    requiresConfirmation: boolean;
    confirmed: boolean;
    createdAt: string;
  }>;
  items: Array<{
    id: string;
    ts: string;
    kind: string;
    tone: 'default' | 'blue' | 'purple' | 'amber' | 'green' | 'red';
    title: string;
    detail: string;
    meta?: Record<string, unknown>;
  }>;
}

export const skillsApi = {
  list(params?: { hostId?: string | null; projectId?: string | null; refresh?: boolean }) {
    const sp = new URLSearchParams();
    if (params?.hostId) sp.set('hostId', params.hostId);
    if (params?.projectId) sp.set('projectId', params.projectId);
    if (params?.refresh) sp.set('refresh', '1');
    const qs = sp.toString() ? `?${sp.toString()}` : '';
    return apiFetch<{ items: SkillCatalogItem[] }>(`/api/skills${qs}`);
  },
  refresh(payload?: { hostId?: string | null; projectId?: string | null; harness?: HarnessKind }) {
    return apiFetch<{ items: SkillCatalogItem[] }>('/api/skills/refresh', {
      method: 'POST',
      body: JSON.stringify({
        ...(payload?.hostId ? { hostId: payload.hostId } : {}),
        ...(payload?.projectId ? { projectId: payload.projectId } : {}),
        ...(payload?.harness ? { harness: payload.harness } : {}),
      }),
    });
  },
};

export const teamsApi = {
  list() {
    return apiFetch<{ items: TeamTemplateItem[] }>('/api/team-templates');
  },
  create(payload: { slug: string; name: string; description?: string; roles: RoleBindingItem[] }) {
    return apiFetch<TeamTemplateItem>('/api/team-templates', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  update(id: string, payload: { name?: string; description?: string; roles?: RoleBindingItem[]; expectedUpdatedAt?: string }) {
    return apiFetch<TeamTemplateItem>(`/api/team-templates/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },
  delete(id: string) {
    return apiFetch<{ ok: true }>(`/api/team-templates/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
};

export type LearningScope = 'global' | 'project';
export type LearningCategory =
  | 'persona_style'
  | 'expression_defect'
  | 'defect_guardrail'
  | 'portable_skill'
  | 'project_rule'
  | 'project_skill';

export interface LearningEvidenceItem {
  arcId: string;
  sourceKind: 'live_session' | 'cloud_history' | 'external_transcript' | 'local_corpus';
  projectName?: string;
  taskId?: string | null;
  excerpt: string;
  resolution?: string;
  commitSha?: string;
  timestamp?: string;
  weight: number;
}

export interface LearningItem {
  id: string;
  scope?: LearningScope;
  scopeKey?: string;
  category?: LearningCategory;
  projectId: string | null;
  hostId: string | null;
  sourceTaskId: string | null;
  sourceSessionId: string | null;
  kind: 'rule' | 'skill';
  status: 'proposed' | 'applied' | 'archived';
  slug: string;
  title: string;
  targetPath: string;
  problemSummary: string;
  rootCause: string;
  fixSummary: string;
  contentMarkdown: string;
  confidence?: number;
  hitCount?: number;
  evidence?: LearningEvidenceItem[];
  currentRevisionId?: string | null;
  injectionTier?: 'turn1_core' | 'domain_triggered' | 'on_demand_skill';
  triggerGlobs?: string[];
  exposureCount?: number;
  positiveOutcomeCount?: number;
  negativeOutcomeCount?: number;
  utilityScore?: number;
  declarativeCheck?: Record<string, unknown> | null;
  appliedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LearningRevisionItem {
  id: string;
  learningItemId: string;
  parentRevisionId: string | null;
  versionNo: number;
  mutationKind: string;
  title: string;
  fixSummary: string;
  contentMarkdown: string;
  declarativeCheck: Record<string, unknown> | null;
  gateReport: Record<string, unknown>;
  createdBy: string;
  createdAt: string;
}

export interface SlotBudgetSummary {
  turn1CoreUsed: number;
  turn1CoreMax: number;
  byCategory: {
    personaStyle: number;
    expressionDefect: number;
    defectGuardrail: number;
  };
  domainTriggeredCount: number;
  onDemandSkillCount: number;
  totalGlobalApplied: number;
}

export interface HarnessRoutingPriorItem {
  id: string;
  hostId: string;
  taskDomain: 'ui_pwa' | 'backend_db' | 'host_go' | 'devops_deploy' | 'arch_plan' | 'general';
  harness: string;
  channelId: string | null;
  channelName: string | null;
  model: string;
  sampleCount: number;
  oneShotCount: number;
  rescueWinCount: number;
  switchAwayCount: number;
  oneShotSuccessRate: number;
  switchInWinRate: number;
  switchOutFailRate: number;
  avgTokensPerResolve: number;
  compositeScore: number;
  updatedAt: string;
}

export interface RoutingRecommendationItem {
  taskDomain: HarnessRoutingPriorItem['taskDomain'];
  harness: string;
  channelId: string | null;
  channelName: string | null;
  model: string;
  sampleCount: number;
  oneShotSuccessRate: number;
  switchInWinRate: number;
  compositeScore: number;
  reason: string;
}

export type OptimizationAgentRole =
  | 'scanner'
  | 'architect'
  | 'implementer'
  | 'reviewer'
  | 'tester'
  | 'evolver';

export type OptimizationPipelineStage =
  | 'scanning'
  | 'planning'
  | 'implementing'
  | 'reviewing'
  | 'testing'
  | 'verifying'
  | 'feedback'
  | 'settled';

export type OptimizationStageStatus =
  | 'pending'
  | 'running'
  | 'passed'
  | 'rework'
  | 'skipped'
  | 'failed';

export interface OptimizationStageRecord {
  role: OptimizationAgentRole;
  status: OptimizationStageStatus;
  round: number;
  sessionId?: string | null;
  harness?: string | null;
  channelId?: string | null;
  model?: string | null;
  usedFallback?: boolean;
  fallbackReason?: string | null;
  verdict?: string | null;
  summary?: string | null;
  artifactJson?: Record<string, unknown> | null;
  startedAt?: string | null;
  completedAt?: string | null;
  durationMs?: number | null;
}

export interface OptimizationBaselineSyncInfo {
  status:
    | 'synced'
    | 'fast_forwarded'
    | 'branched_from_origin'
    | 'local_ahead'
    | 'diverged'
    | 'fetch_skipped';
  localAhead: number;
  remoteAhead: number;
  headSha?: string | null;
}

export type RoleExecutorOverrides = Partial<
  Record<OptimizationAgentRole, ExecutorFallbackSlot | null>
>;

export type FeatureNodeHealthStatus =
  | 'unscanned'
  | 'healthy_cooldown'
  | 'needs_attention'
  | 'consolidate_arch'
  | 'running';

export type MicroSpecSurfaceKind = 'fullstack_ui' | 'backend_state' | 'host_runtime';

export interface MicroSpecSevenStateMatrix {
  empty: string;
  loading: string;
  ready: string;
  streaming: string;
  offlineQueued: string;
  errorRecoverable: string;
  guardedDisabled: string;
}

export interface FeatureMicroSpecCardItem {
  cardId: string;
  batchId: string;
  sliceNodeKey: string;
  title: string;
  surfaceKind: MicroSpecSurfaceKind;
  scenarios: string[];
  nonGoals: string[];
  thresholdsAndErrors: string[];
  sevenStateMatrix: MicroSpecSevenStateMatrix;
  zeroStubControls: string[];
  siblingInvariants: string[];
  tier1VerifyCommands: string[];
  source: 'builtin' | 'ai_synthesized';
  verifiedAt?: string | null;
  lastVerifiedRunId?: string | null;
  updatedAt?: string | null;
}

export interface ProjectFeatureNodeItem {
  id: string;
  projectId: string;
  nodeKey: string;
  parentNodeKey?: string | null;
  depth?: 2 | 3;
  domainKey: string;
  domainTitle: string;
  domainOrder: number;
  nodeOrder: number;
  title: string;
  description: string;
  sourceKind: 'builtin' | 'synthesized';
  defaultTrack: 'auto_fix' | 'ui_review_card';
  webPaths: string[];
  cloudPaths: string[];
  hostPaths: string[];
  testSuites: string[];
  userScenarios: string[];
  microSpec?: FeatureMicroSpecCardItem | null;
  children?: ProjectFeatureNodeItem[];
  microSpecBatch?: FeatureMicroSpecCardItem[];
  totalLeaves?: number;
  coveredLeaves?: number;
  verifiedSpecCount?: number;
  healthStatus: FeatureNodeHealthStatus;
  healthScore: number;
  scanCount: number;
  repairCount: number;
  consecPatchCount: number;
  openFindingsCount: number;
  recentErrorSignals: number;
  cooldownUntil: string | null;
  inCooldown: boolean;
  lastScannedAt: string | null;
  lastRunId: string | null;
  lastSummary: string;
  updatedAt: string;
}

export interface ProjectFeatureDomainItem {
  domainKey: string;
  domainTitle: string;
  domainOrder: number;
  totalModules?: number;
  totalNodes: number;
  coveredNodes: number;
  healthyCooldownNodes: number;
  needsAttentionNodes: number;
  consolidateArchNodes: number;
  runningNodes: number;
  openFindingsCount: number;
  recentErrorSignals: number;
  totalMicroSpecs?: number;
  verifiedMicroSpecs?: number;
  nodes: ProjectFeatureNodeItem[];
}

export interface ProjectFeatureTreeView {
  projectId: string;
  summary: {
    sourceKind: 'builtin' | 'synthesized';
    totalDomains: number;
    totalModules?: number;
    totalNodes: number;
    coveredNodes: number;
    unscannedNodes: number;
    healthyCooldownNodes: number;
    needsAttentionNodes: number;
    consolidateArchNodes: number;
    runningNodes: number;
    totalMicroSpecs?: number;
    verifiedMicroSpecs?: number;
    coveragePercent: number;
    recommendedNextNodeKey: string | null;
    recommendedNextNodeTitle: string | null;
    recommendedReason: string | null;
  };
  domains: ProjectFeatureDomainItem[];
}

export type BacklogDrainMode = 'serial' | 'parallel';

export interface BacklogDrainStateItem {
  active: boolean;
  mode: BacklogDrainMode;
  maxConcurrency: number;
  batchSize?: number;
  totalPlannedBatches?: number;
  currentBatchIndex?: number;
  startedAt: string | null;
  startedBy: string | null;
  initialEligibleCount: number;
  processedRunsCount: number;
  resolvedCount: number;
  reviewReadyCount: number;
  consecutiveFailures: number;
  lastRunId: string | null;
  lastEventAt: string | null;
  pausedReason:
    | 'completed'
    | 'manual_pause'
    | 'circuit_breaker'
    | 'review_backlog_cap'
    | 'host_offline_waiting'
    | null;
  pausedNote: string | null;
}

export interface ProjectOptimizationConfigItem {
  projectId: string;
  projectName: string;
  hostId: string | null;
  hostOnline: boolean;
  enabled: boolean;
  residentTaskId: string | null;
  automationId: string | null;
  cronExpr: string;
  executionMode: 'isolated_worktree' | 'main_dir_readonly_report';
  disposalPolicy: 'auto_merge_low_risk' | 'review_card';
  uiDisposalPolicy?: 'auto_merge_low_risk' | 'review_card';
  pipelineMode?: 'multi_agent_6role' | 'legacy_single_agent';
  syncRemoteBeforeRun?: boolean;
  primaryExecutor: ExecutorFallbackSlot | null;
  fallbackExecutors: ExecutorFallbackSlot[];
  roleExecutors?: RoleExecutorOverrides;
  autoPoolFallbackEnabled: boolean;
  verifyCommands: string[];
  invariants: {
    coChangePairs: Array<{ trigger: string; requiredAny: string[]; reason: string }>;
    forbiddenPatterns: Array<{ pathPrefix: string; regex: string; reason: string }>;
    budget: { maxTouchedFiles: number; maxNetAdditions: number };
  };
  hotspotSummary: {
    commitsAnalyzed: number;
    topDirectories: Array<{ path: string; fixCommits: number; totalCommits: number; riskScore: number }>;
    topFiles: Array<{ path: string; fixCommits: number; totalCommits: number; riskScore: number }>;
    synthesizedAt: string | null;
  };
  failureBlacklistCount: number;
  backlogDrainState?: BacklogDrainStateItem | null;
  rotationCursor: number;
  lastSynthesizedAt: string | null;
  updatedAt: string;
}

export type OptimizationModuleTag =
  | 'ui-ux'
  | 'cloud'
  | 'host-go'
  | 'protocol'
  | 'tests'
  | 'docs-rules';

export type OptimizationFindingSurface = 'ui_ux' | 'cloud' | 'host' | 'tests' | 'boundary';

export interface PendingSandboxToolApprovalItem {
  approvalId: string;
  title: string;
  commandText: string;
  category: string;
  taskId: string;
  createdAt: string;
}

export interface ProjectOptimizationFindingItem {
  id: string;
  projectId: string;
  canonicalRepoKey: string;
  auditDimension: string;
  featureNodeKey?: string | null;
  surface: OptimizationFindingSurface;
  disposalTrack: 'auto_fix' | 'ui_review_card';
  severity: 'high' | 'medium' | 'low';
  title: string;
  description: string;
  evidence: string;
  filePaths: string[];
  status: 'open' | 'in_progress' | 'resolved' | 'dismissed';
  claimedRunId: string | null;
  sourceRunId: string | null;
  resolvedRunId: string | null;
  resolvedCommitSha: string | null;
  attemptCount: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectOptimizationFindingsSummaryItem {
  total: number;
  open: number;
  inProgress: number;
  activeInProgress?: number;
  pendingReview?: number;
  resolved: number;
  dismissed: number;
  openBySurface: Record<OptimizationFindingSurface, number>;
  openBySeverity?: { high: number; medium: number; low: number };
  openPoisonedCount?: number;
}

export interface EpicSliceExecutionReceiptItem {
  sliceIndex: number;
  sliceId: string;
  title: string;
  goal: string;
  status: 'pending' | 'running' | 'passed' | 'blocked';
  coreLoopChecklist: string[];
  allowedFiles: string[];
  touchedFiles: string[];
  additions: number;
  deletions: number;
  implementSummary?: string;
  reviewSummary?: string;
  coreLoopCompleteOk?: boolean;
  testSummary?: string;
  executedCommands?: string[];
  reworkRoundsUsed?: number;
  completedAt?: string;
  blockedReason?: string;
}

export interface MegaBatchContextItem {
  enabled: true;
  findingCount: number;
  inWorktreeConcurrency: number;
  batchSize: number;
  batchIndex?: number;
  totalPlannedBatches?: number;
  manifestPath: string;
}

export interface MegaBatchShardReceiptItem {
  shardIndex: number;
  shardId: string;
  title: string;
  goal: string;
  findingIds: string[];
  allowedFiles: string[];
  targetedTests: string[];
  status: 'pending' | 'running' | 'passed' | 'failed';
  workerSlot?: number;
  sessionId?: string | null;
  harness?: string | null;
  model?: string | null;
  touchedFiles: string[];
  summary?: string;
  error?: string | null;
  retryCount?: number;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface ProjectOptimizationRunItem {
  id: string;
  projectId: string;
  hostId: string | null;
  candidateTaskId: string | null;
  sessionId: string | null;
  auditDimension: string;
  featureNodeKey?: string | null;
  featureNodeTitle?: string | null;
  pipelineStage?: OptimizationPipelineStage;
  reworkRound?: number;
  stages?: OptimizationStageRecord[];
  baselineSync?: OptimizationBaselineSyncInfo | null;
  changeKind?: 'ui_ux' | 'arch_consolidation' | 'bug_boundary' | 'test_gap' | null;
  microSpecCard?: FeatureMicroSpecCardItem | null;
  branchName: string | null;
  worktreePath: string | null;
  harness: string;
  channelId: string | null;
  model: string;
  usedFallback: boolean;
  status: string;
  disposalPolicy: 'auto_merge_low_risk' | 'review_card';
  runKind?: 'sandbox_repair' | 'broad_discovery';
  touchedFilesCount: number;
  additions: number;
  deletions: number;
  gateReport: Record<string, unknown>;
  summary: string;
  aiSummary?: string | null;
  touchedFiles?: string[];
  moduleTags?: OptimizationModuleTag[];
  resolvedFindingIds?: string[];
  discoveredFindingsCount?: number;
  activeEpicSliceIndex?: number | null;
  totalEpicSlices?: number | null;
  epicSliceReceipts?: EpicSliceExecutionReceiptItem[];
  megaBatch?: MegaBatchContextItem | null;
  megaBatchShards?: MegaBatchShardReceiptItem[];
  pendingToolApproval?: PendingSandboxToolApprovalItem | null;
  mergedCommitSha: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface ProjectOptimizationRunDiffResponse {
  runId: string;
  projectId: string;
  branchName: string | null;
  status: string;
  totalAdditions: number;
  totalDeletions: number;
  cleaned?: boolean;
  offlineHost?: boolean;
  source?: 'worktree' | 'snapshot' | 'commit';
  files: Array<{
    path: string;
    status?: string;
    additions: number;
    deletions: number;
    patch: string;
  }>;
}

export type FeedbackKind = 'bug' | 'optimization';
export type FeedbackExecutionMode = 'self_optimize_pipeline' | 'resident_session';
export type FeedbackStatus =
  | 'queued'
  | 'running'
  | 'review_ready'
  | 'completed'
  | 'failed'
  | 'discarded';

export interface FeedbackAttachmentInput {
  name: string;
  mimeType: string;
  dataBase64: string;
}

export interface FeedbackAttachmentItem {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  dataUrl: string;
  stagedRelPath?: string;
}

export interface FeedbackClientContext {
  view?: string | null;
  routePath?: string | null;
  activeTaskId?: string | null;
  activeTaskTitle?: string | null;
  activeHarness?: string | null;
  activeModel?: string | null;
  activeProjectId?: string | null;
  activeProjectName?: string | null;
  viewportWidth?: number | null;
  viewportHeight?: number | null;
  deviceKind?: 'desktop' | 'mobile' | null;
  themePreset?: string | null;
  themeMode?: 'light' | 'dark' | null;
  recentError?: string | null;
}

export interface FeedbackReportItem {
  id: string;
  projectId: string | null;
  hostId: string | null;
  kind: FeedbackKind;
  executionMode: FeedbackExecutionMode;
  message: string;
  attachments: FeedbackAttachmentItem[];
  context: FeedbackClientContext;
  status: FeedbackStatus;
  deliveryNote: string;
  findingId: string | null;
  optimizationRunId: string | null;
  residentTaskId: string | null;
  residentSessionId: string | null;
  residentQueueItemId: string | null;
  pipelineStage: string | null;
  stages: OptimizationStageRecord[];
  resolutionSummary: string;
  touchedFiles: string[];
  additions: number;
  deletions: number;
  mergedCommitSha: string | null;
  lastError: string | null;
  actor: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface FeedbackSummaryCounts {
  total: number;
  queued: number;
  running: number;
  reviewReady: number;
  completed: number;
  failed: number;
  discarded: number;
  latestUpdatedAt: string | null;
}

export interface FeedbackListResponse {
  items: FeedbackReportItem[];
  summary: FeedbackSummaryCounts;
}

export interface ManagedProjectOptimizerSummaryItem {
  projectId: string;
  projectName: string;
  repoPath: string;
  hostId: string;
  hostName?: string | null;
  hostOnline: boolean;
  enabled: boolean;
  disposalPolicy: 'auto_merge_low_risk' | 'review_card';
  executionMode: 'isolated_worktree' | 'main_dir_readonly_report';
  verifyCommandsCount: number;
  lastRunStatus: string | null;
  lastRunAt: string | null;
  autoMergedCount: number;
  reviewReadyCount: number;
}

export interface LearningEpisodeItem {
  id: string;
  dedupKey: string;
  scopeHint: LearningScope;
  categoryHint: LearningCategory;
  sourceKind: 'live_session' | 'cloud_history' | 'external_transcript' | 'local_corpus';
  projectId: string | null;
  hostId: string | null;
  taskId: string | null;
  sessionId: string | null;
  clusterKey: string;
  signalType: string;
  signalWeight: number;
  iterationDepth: number;
  harness: string;
  model: string;
  userExcerpt: string;
  arc: Record<string, unknown>;
  status: 'pending' | 'distilled' | 'skipped';
  learningItemIds: string[];
  distilledAt: string | null;
  createdAt: string;
}

export interface DistillationExecutorSpec {
  hostId?: string | null;
  harness: HarnessKind;
  channelId?: string | null;
  model: string;
  effort?: string;
}

export interface ExecutorFallbackSlot {
  hostId?: string | null;
  hostName?: string | null;
  harness: HarnessKind;
  channelId: string | null;
  channelName?: string | null;
  model: string;
  effort: string;
}

export interface ExecutorSlotHealthView {
  slotIndex: number;
  role: 'primary' | 'fallback';
  hostId?: string | null;
  hostName?: string | null;
  harness: string;
  channelId: string | null;
  channelName: string | null;
  model: string;
  effort: string;
  healthy: boolean;
  usedPercent: number;
  reason: string | null;
  isActiveCandidate: boolean;
}

export interface ExecutorRotationChainView {
  fallbackExecutors: ExecutorFallbackSlot[];
  autoPoolFallbackEnabled: boolean;
  slots: ExecutorSlotHealthView[];
  effectiveNext: ResolvedDistillationExecutor | null;
}

export interface ResolvedDistillationExecutor {
  hostId?: string | null;
  hostName?: string | null;
  harness: HarnessKind;
  channelId: string | null;
  channelName: string | null;
  model: string;
  effort: string;
  usedFallback: boolean;
  fallbackSlotIndex?: number | null;
  fallbackReason: string | null;
}

export interface AiDistillationDispatchResult {
  triggered: boolean;
  reason: 'dispatched' | 'already_running' | 'no_pending_episodes' | 'host_offline' | 'resident_unavailable';
  sessionId?: string;
  candidateCount: number;
  executor?: ResolvedDistillationExecutor;
}

export interface FoundationStatus {
  config: {
    hostId: string | null;
    hostName: string | null;
    hostOnline: boolean;
    harness: string;
    channelId: string | null;
    channelName: string | null;
    model: string;
    effort: string;
    fallbackExecutors?: ExecutorFallbackSlot[];
    autoPoolFallbackEnabled?: boolean;
    autoRefineEnabled: boolean;
    autoInjectProjects: boolean;
    lastRefinedAt: string | null;
    lastRefineStatus: string | null;
    lastRefineNote: string | null;
    updatedAt: string;
  };
  rotationChain?: ExecutorRotationChainView;
  automation?: {
    id: string;
    name: string;
    cronExpr: string;
    timezone: string;
    enabled: boolean;
    runCount: number;
    lastRunAt: string | null;
    lastRunStatus: string | null;
    lastRunNote: string | null;
  } | null;
  recentRuns?: Array<{
    id: string;
    status: string;
    note: string | null;
    triggeredAt: string;
  }>;
  globalCounts: {
    personaStyle: number;
    expressionDefect: number;
    defectGuardrail: number;
    portableSkill: number;
    total: number;
  };
  episodeCounts: {
    pending: number;
    distilled: number;
    skipped: number;
    total: number;
  };
  aiRefinement: {
    running: boolean;
    sessionId: string | null;
    pendingHighSignalCount: number;
    lastRunAt: string | null;
    lastStatus: 'idle' | 'running' | 'completed' | 'failed' | null;
    lastExecutor: ResolvedDistillationExecutor | null;
  };
  autoInjectedProjectCount: number;
  slotBudget?: SlotBudgetSummary;
  routingPriors?: HarnessRoutingPriorItem[];
}

export interface CcAgentSelfOptimizationStatus {
  provisioned: boolean;
  project: ResidentEvolutionStatus['project'];
  task: ResidentEvolutionStatus['task'];
  automation: ResidentEvolutionStatus['automation'];
  rotationChain?: ExecutorRotationChainView;
  recentRuns: Array<{
    id: string;
    status: string;
    note: string | null;
    triggeredAt: string;
  }>;
  nextAuditDimension: ResidentEvolutionStatus['nextAuditDimension'];
  auditDimensions: Array<{
    index: number;
    slug: string;
    title: string;
    focusHint: string;
    isNext: boolean;
  }>;
  projectLearningCounts: {
    applied: number;
    proposed: number;
    archived: number;
    total: number;
  };
  foundationDependency: {
    active: boolean;
    personaStyleCount: number;
    expressionDefectCount: number;
    defectGuardrailCount: number;
    portableSkillCount: number;
    totalFoundationCount: number;
    pendingCcAgentFrictionCount: number;
  };
  recentSignals: {
    errorCount: number;
    failedTaskCount: number;
    userCorrectionCount: number;
    boundaryOmissionCount?: number;
    acceptanceRejectionCount: number;
  };
  latestResidentTurn?: {
    sessionId: string;
    status: string;
    harness: string;
    model: string;
    startedAt: string;
    endedAt: string | null;
    summaryExcerpt: string | null;
  } | null;
  projectConfig?: ProjectOptimizationConfigItem | null;
  featureTree?: ProjectFeatureTreeView | null;
  optimizationRuns?: ProjectOptimizationRunItem[];
  optimizationFindings?: ProjectOptimizationFindingItem[];
  findingsSummary?: ProjectOptimizationFindingsSummaryItem | null;
  managedProjects?: ManagedProjectOptimizerSummaryItem[];
}

export interface ResidentEvolutionStatus {
  provisioned: boolean;
  project: {
    id: string;
    hostId: string;
    hostName?: string | null;
    hostOnline?: boolean;
    name: string;
    repoPath: string;
  } | null;
  task: {
    id: string;
    projectId: string;
    hostId: string;
    hostName?: string | null;
    hostOnline?: boolean;
    title: string;
    status: string;
    harness: string;
    channelId?: string | null;
    channelName?: string | null;
    model: string;
    effort: string;
    effectiveHarness?: string;
    effectiveChannelId?: string | null;
    effectiveModel?: string;
    effectiveEffort?: string;
    hasStagedSwitch?: boolean;
    pinnedAt: string | null;
    updatedAt: string;
  } | null;
  automation: {
    id: string;
    name: string;
    cronExpr: string;
    timezone: string;
    enabled: boolean;
    runCount: number;
    lastRunAt: string | null;
    lastRunStatus: string | null;
    lastRunNote: string | null;
  } | null;
  nextAuditDimension: {
    index: number;
    slug: string;
    title: string;
    focusHint: string;
  };
  rotationChain?: ExecutorRotationChainView;
  learningCounts: {
    applied: number;
    proposed: number;
    archived: number;
    total: number;
  };
  globalCounts?: {
    personaStyle: number;
    expressionDefect?: number;
    defectGuardrail: number;
    portableSkill: number;
    total: number;
  };
  episodeCounts?: {
    pending: number;
    distilled: number;
    skipped: number;
    total: number;
  };
  aiDistillation?: {
    running: boolean;
    sessionId: string | null;
    pendingHighSignalCount: number;
    lastRunAt: string | null;
    lastStatus: 'idle' | 'running' | 'completed' | 'failed' | null;
    lastExecutor: ResolvedDistillationExecutor | null;
  };
}

export interface LearningSignalsSummary {
  projectId: string | null;
  projectName: string | null;
  sinceIso: string;
  auditDimension: {
    index: number;
    slug: string;
    title: string;
    focusHint: string;
  };
  errorEvents: Array<{ taskId: string | null; eventType: string; summary: string; createdAt: string }>;
  failedTasks: Array<{ taskId: string; title: string; harness: string; model: string; updatedAt: string }>;
  userCorrectionSignals: Array<{ taskId: string | null; excerpt: string; createdAt: string }>;
  acceptanceRejections: Array<{
    contractId: string;
    sourceTaskId: string;
    round: number;
    summary: string;
    findingsCount: number;
    updatedAt: string;
  }>;
  learningCounts: { applied: number; proposed: number; archived: number; total: number };
  proposedLearnings: Array<{ id: string; kind: string; slug: string; title: string; targetPath: string }>;
}

export const learningsApi = {
  list(params?: {
    projectId?: string | null;
    scope?: 'all' | 'global' | 'project';
    category?: LearningCategory;
    status?: 'proposed' | 'applied' | 'archived';
    kind?: 'rule' | 'skill';
    q?: string;
  }) {
    const sp = new URLSearchParams();
    if (params?.projectId) sp.set('projectId', params.projectId);
    if (params?.scope) sp.set('scope', params.scope);
    if (params?.category) sp.set('category', params.category);
    if (params?.status) sp.set('status', params.status);
    if (params?.kind) sp.set('kind', params.kind);
    if (params?.q) sp.set('q', params.q);
    const qs = sp.toString() ? `?${sp.toString()}` : '';
    return apiFetch<{
      items: LearningItem[];
      foundation?: FoundationStatus;
      resident: ResidentEvolutionStatus;
    }>(`/api/learnings${qs}`);
  },
  getFoundation() {
    return apiFetch<FoundationStatus>('/api/learnings/foundation');
  },
  updateFoundationExecutor(payload: {
    hostId?: string | null;
    harness?: HarnessKind;
    channelId?: string | null;
    model?: string;
    effort?: string;
    fallbackExecutors?: Array<{
      hostId?: string | null;
      harness: HarnessKind;
      channelId?: string | null;
      model: string;
      effort?: string;
    }>;
    autoPoolFallbackEnabled?: boolean;
    autoRefineEnabled?: boolean;
    autoInjectProjects?: boolean;
  }) {
    return apiFetch<FoundationStatus>('/api/learnings/foundation/executor', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  refineFoundationWithAi(payload?: {
    projectId?: string | null;
    batchSize?: number;
    maxBatches?: number;
    executorOverride?: DistillationExecutorSpec | null;
  }) {
    return apiFetch<AiDistillationDispatchResult & { foundation: FoundationStatus }>(
      '/api/learnings/foundation/refine-ai',
      {
        method: 'POST',
        body: JSON.stringify(payload ?? {}),
      },
    );
  },
  getSelfOptimization(projectId?: string | null) {
    const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    return apiFetch<CcAgentSelfOptimizationStatus>(`/api/learnings/self-optimization${qs}`);
  },
  episodes(params?: {
    status?: 'pending' | 'distilled' | 'skipped';
    scope?: LearningScope;
    projectId?: string | null;
    taskId?: string | null;
    limit?: number;
  }) {
    const sp = new URLSearchParams();
    if (params?.status) sp.set('status', params.status);
    if (params?.scope) sp.set('scope', params.scope);
    if (params?.projectId) sp.set('projectId', params.projectId);
    if (params?.taskId) sp.set('taskId', params.taskId);
    if (params?.limit) sp.set('limit', String(params.limit));
    const qs = sp.toString() ? `?${sp.toString()}` : '';
    return apiFetch<{
      items: LearningEpisodeItem[];
      counts: { pending: number; distilled: number; skipped: number; total: number };
    }>(`/api/learnings/episodes${qs}`);
  },
  runPipeline(payload?: {
    includeExternalTranscripts?: boolean;
    maxExternalSessions?: number;
    triggerAiDistill?: boolean;
    maxAiBatches?: number;
    executorOverride?: DistillationExecutorSpec | null;
  }) {
    return apiFetch<{
      stats: {
        rawTurnCount: number;
        cleanedTurnCount: number;
        droppedNoiseCount: number;
        secretsRedactedCount: number;
        correlatedArcCount: number;
        globalArcCount: number;
        projectArcCount: number;
        matchedCommitCount: number;
      };
      persistedEpisodes: number;
      updatedLearningCount: number;
      externalTranscriptsRead: number;
      novelArcCount: number;
      globalHostsSynced: string[];
      aiDistillation?: AiDistillationDispatchResult;
    }>('/api/learnings/pipeline/run', {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    });
  },
  distillNow(payload?: {
    taskId?: string;
    notifyResident?: boolean;
    triggerAi?: boolean;
    executorOverride?: DistillationExecutorSpec | null;
  }) {
    return apiFetch<{
      processedCount: number;
      updatedLearningCount: number;
      novelArcCount: number;
      aiDistillation?: AiDistillationDispatchResult;
    }>('/api/learnings/distill-now', {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    });
  },
  distillWithAi(payload?: {
    projectId?: string | null;
    batchSize?: number;
    maxBatches?: number;
    executorOverride?: DistillationExecutorSpec | null;
  }) {
    return apiFetch<AiDistillationDispatchResult & { resident: ResidentEvolutionStatus }>(
      '/api/learnings/distill-ai',
      {
        method: 'POST',
        body: JSON.stringify(payload ?? {}),
      },
    );
  },
  updateResidentExecutor(payload: {
    projectId?: string | null;
    hostId?: string | null;
    harness?: HarnessKind;
    channelId?: string | null;
    model?: string;
    effort?: string;
    fallbackExecutors?: Array<{
      hostId?: string | null;
      harness: HarnessKind;
      channelId?: string | null;
      model: string;
      effort?: string;
    }>;
    autoPoolFallbackEnabled?: boolean;
  }) {
    return apiFetch<ResidentEvolutionStatus>('/api/learnings/resident/executor', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  bootstrapProject(projectId: string) {
    return apiFetch<{
      projectId: string;
      projectName: string;
      repoPath: string;
      writtenToHost: boolean;
      syncedFiles: string[];
      skillsRefreshed: boolean;
    }>(`/api/learnings/projects/${encodeURIComponent(projectId)}/bootstrap`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },
  signals(params?: { projectId?: string | null; sinceHours?: number; limit?: number }) {
    const sp = new URLSearchParams();
    if (params?.projectId) sp.set('projectId', params.projectId);
    if (params?.sinceHours) sp.set('sinceHours', String(params.sinceHours));
    if (params?.limit) sp.set('limit', String(params.limit));
    const qs = sp.toString() ? `?${sp.toString()}` : '';
    return apiFetch<LearningSignalsSummary>(`/api/learnings/signals${qs}`);
  },
  getResident(projectId?: string | null) {
    const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    return apiFetch<ResidentEvolutionStatus>(`/api/learnings/resident${qs}`);
  },
  ensureResident(payload?: { projectId?: string; hostId?: string; cronExpr?: string }) {
    return apiFetch<ResidentEvolutionStatus>('/api/learnings/resident/ensure', {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    });
  },
  sendFeedback(payload: {
    message: string;
    fromTaskId?: string | null;
    projectId?: string | null;
    kind?: FeedbackKind;
    attachments?: FeedbackAttachmentInput[];
    context?: FeedbackClientContext | null;
  }) {
    return apiFetch<{
      taskId: string;
      delivery: 'dispatched' | 'queued';
      sessionId?: string;
      queueItemId?: string;
      feedbackId?: string;
    }>('/api/learnings/resident/feedback', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  listFeedbacks(params?: { status?: FeedbackStatus | null; limit?: number }) {
    const sp = new URLSearchParams();
    if (params?.status) sp.set('status', params.status);
    if (params?.limit) sp.set('limit', String(params.limit));
    const qs = sp.toString() ? `?${sp.toString()}` : '';
    return apiFetch<FeedbackListResponse>(`/api/learnings/feedbacks${qs}`);
  },
  getFeedback(id: string) {
    return apiFetch<{ feedback: FeedbackReportItem }>(
      `/api/learnings/feedbacks/${encodeURIComponent(id)}`,
    );
  },
  submitFeedback(payload: {
    message: string;
    kind?: FeedbackKind;
    executionMode?: FeedbackExecutionMode;
    attachments?: FeedbackAttachmentInput[];
    context?: FeedbackClientContext | null;
    projectId?: string | null;
    fromTaskId?: string | null;
  }) {
    return apiFetch<{ feedback: FeedbackReportItem; delivery: 'dispatched' | 'queued' }>(
      '/api/learnings/feedbacks',
      {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: 120_000,
      },
    );
  },
  retryFeedback(id: string, payload?: { executionMode?: FeedbackExecutionMode }) {
    return apiFetch<{ feedback: FeedbackReportItem; delivery: 'dispatched' | 'queued' }>(
      `/api/learnings/feedbacks/${encodeURIComponent(id)}/retry`,
      {
        method: 'POST',
        body: JSON.stringify(payload ?? {}),
        timeoutMs: 120_000,
      },
    );
  },
  disposeFeedback(id: string, payload: { action: 'merge' | 'discard'; note?: string }) {
    return apiFetch<{ feedback: FeedbackReportItem; run: ProjectOptimizationRunItem }>(
      `/api/learnings/feedbacks/${encodeURIComponent(id)}/dispose`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: 60_000,
      },
    );
  },
  triggerScan(projectId?: string | null) {
    return apiFetch<{
      ok: boolean;
      runId: string;
      status: string;
      taskId: string | null;
      optimizationRunId?: string;
      disposalPolicy?: 'auto_merge_low_risk' | 'review_card';
    }>('/api/learnings/resident/scan', {
      method: 'POST',
      body: JSON.stringify(projectId ? { projectId } : {}),
    });
  },
  create(payload: {
    projectId?: string;
    kind: 'rule' | 'skill';
    slug?: string;
    title: string;
    targetPath?: string;
    problemSummary?: string;
    rootCause?: string;
    fixSummary?: string;
    contentMarkdown?: string;
    apply?: boolean;
  }) {
    return apiFetch<{ item: LearningItem }>('/api/learnings', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  apply(id: string) {
    return apiFetch<{
      item: LearningItem;
      sync: { writtenToHost: boolean; syncedFiles: string[]; skillsRefreshed: boolean; note?: string };
    }>(`/api/learnings/${encodeURIComponent(id)}/apply`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },
  archive(id: string) {
    return apiFetch<{ item: LearningItem }>(`/api/learnings/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'archived' }),
    });
  },
  batchAction(ids: string[], action: 'apply' | 'archive') {
    return apiFetch<{
      action: 'apply' | 'archive';
      succeededCount: number;
      failedCount: number;
      skippedCount: number;
      offlinePendingCount: number;
      succeeded: Array<{ id: string; title: string; writtenToHost?: boolean }>;
      failed: Array<{ id: string; title?: string; error: string }>;
      skipped: Array<{ id: string; reason: string }>;
    }>('/api/learnings/batch-action', {
      method: 'POST',
      body: JSON.stringify({ ids, action }),
    });
  },
  listRevisions(id: string) {
    return apiFetch<{ items: LearningRevisionItem[] }>(
      `/api/learnings/${encodeURIComponent(id)}/revisions`,
    );
  },
  rollbackRevision(id: string, revisionId?: string) {
    return apiFetch<{
      item: LearningItem;
      revision: LearningRevisionItem;
      syncedToHost: boolean;
    }>(`/api/learnings/${encodeURIComponent(id)}/rollback`, {
      method: 'POST',
      body: JSON.stringify(revisionId ? { revisionId } : {}),
    });
  },
  getRoutingPriors(params?: {
    hostId?: string | null;
    taskDomain?: string | null;
    prompt?: string | null;
    projectName?: string | null;
    currentHarness?: string | null;
    currentModel?: string | null;
  }) {
    const sp = new URLSearchParams();
    if (params?.hostId) sp.set('hostId', params.hostId);
    if (params?.taskDomain) sp.set('taskDomain', params.taskDomain);
    if (params?.prompt) sp.set('prompt', params.prompt.slice(0, 240));
    if (params?.projectName) sp.set('projectName', params.projectName);
    if (params?.currentHarness) sp.set('currentHarness', params.currentHarness);
    if (params?.currentModel) sp.set('currentModel', params.currentModel);
    const qs = sp.toString() ? `?${sp.toString()}` : '';
    return apiFetch<{
      taskDomain: HarnessRoutingPriorItem['taskDomain'];
      items: HarnessRoutingPriorItem[];
      recommended: RoutingRecommendationItem | null;
    }>(`/api/learnings/routing-priors${qs}`);
  },
  recomputeRoutingPriors(hostId?: string | null) {
    return apiFetch<{
      harvested: { rescueHarvested: number; goldenHarvested: number };
      priors: HarnessRoutingPriorItem[];
    }>('/api/learnings/routing-priors/recompute', {
      method: 'POST',
      body: JSON.stringify(hostId ? { hostId } : {}),
    });
  },
  promoteCrossProject() {
    return apiFetch<{
      promotedCount: number;
      promotedItems: Array<{ id: string; slug: string; title: string; sourceProjects: string[] }>;
    }>('/api/learnings/foundation/promote-cross-project', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },
  listProjectOptimizers() {
    return apiFetch<{ items: ManagedProjectOptimizerSummaryItem[] }>('/api/learnings/project-optimizers');
  },
  getProjectOptimizer(projectId: string) {
    return apiFetch<{
      config: ProjectOptimizationConfigItem;
      featureTree?: ProjectFeatureTreeView;
      runs: ProjectOptimizationRunItem[];
      findings?: ProjectOptimizationFindingItem[];
      findingsSummary?: ProjectOptimizationFindingsSummaryItem;
    }>(`/api/learnings/projects/${encodeURIComponent(projectId)}/optimizer`);
  },
  getProjectFeatureTree(projectId: string) {
    return apiFetch<{ featureTree: ProjectFeatureTreeView }>(
      `/api/learnings/projects/${encodeURIComponent(projectId)}/feature-tree`,
    );
  },
  syncProjectFeatureTree(projectId: string) {
    return apiFetch<{ featureTree: ProjectFeatureTreeView }>(
      `/api/learnings/projects/${encodeURIComponent(projectId)}/feature-tree/sync`,
      { method: 'POST', body: JSON.stringify({}) },
    );
  },
  runFeatureTreeOptimization(
    projectId: string,
    payload?: {
      nodeKey?: string | null;
      domainKey?: string | null;
      customFocus?: string | null;
      findingIds?: string[];
    },
  ) {
    return apiFetch<{ run: ProjectOptimizationRunItem }>(
      `/api/learnings/projects/${encodeURIComponent(projectId)}/feature-tree/run`,
      { method: 'POST', body: JSON.stringify(payload ?? {}) },
    );
  },
  upsertProjectOptimizer(
    projectId: string,
    payload: {
      enabled?: boolean;
      cronExpr?: string;
      executionMode?: 'isolated_worktree' | 'main_dir_readonly_report';
      disposalPolicy?: 'auto_merge_low_risk' | 'review_card';
      uiDisposalPolicy?: 'auto_merge_low_risk' | 'review_card';
      pipelineMode?: 'multi_agent_6role' | 'legacy_single_agent';
      syncRemoteBeforeRun?: boolean;
      primaryExecutor?: { hostId?: string | null; harness: HarnessKind; channelId?: string | null; model: string; effort?: string } | null;
      fallbackExecutors?: Array<{ hostId?: string | null; harness: HarnessKind; channelId?: string | null; model: string; effort?: string }>;
      roleExecutors?: Partial<
        Record<
          OptimizationAgentRole,
          { hostId?: string | null; harness: HarnessKind; channelId?: string | null; model: string; effort?: string } | null
        >
      >;
      autoPoolFallbackEnabled?: boolean;
      verifyCommands?: string[];
    },
  ) {
    return apiFetch<{ config: ProjectOptimizationConfigItem }>(
      `/api/learnings/projects/${encodeURIComponent(projectId)}/optimizer`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  },
  synthesizeProjectBench(projectId: string) {
    return apiFetch<{ config: ProjectOptimizationConfigItem }>(
      `/api/learnings/projects/${encodeURIComponent(projectId)}/synthesize-bench`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
  },
  discoverProjectFindings(projectId: string, payload?: { customFocus?: string | null }) {
    return apiFetch<{ run: ProjectOptimizationRunItem }>(
      `/api/learnings/projects/${encodeURIComponent(projectId)}/discover-findings`,
      {
        method: 'POST',
        body: JSON.stringify(payload ?? {}),
      },
    );
  },
  listProjectFindings(
    projectId: string,
    params?: {
      status?: 'open' | 'in_progress' | 'resolved' | 'dismissed';
      surface?: OptimizationFindingSurface;
      limit?: number;
    },
  ) {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.surface) qs.set('surface', params.surface);
    if (params?.limit) qs.set('limit', String(params.limit));
    const q = qs.toString() ? `?${qs.toString()}` : '';
    return apiFetch<{
      items: ProjectOptimizationFindingItem[];
      summary: ProjectOptimizationFindingsSummaryItem;
    }>(`/api/learnings/projects/${encodeURIComponent(projectId)}/findings${q}`);
  },
  updateOptimizationFinding(findingId: string, status: 'open' | 'dismissed') {
    return apiFetch<{ finding: ProjectOptimizationFindingItem }>(
      `/api/learnings/optimization-findings/${encodeURIComponent(findingId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      },
    );
  },
  batchUpdateOptimizationFindings(
    projectId: string,
    findingIds: string[],
    status: 'open' | 'dismissed',
  ) {
    return apiFetch<{
      updatedIds: string[];
      unchangedIds: string[];
      skipped: Array<{ id: string; reason: string }>;
      updatedCount: number;
      skippedCount: number;
      summary: ProjectOptimizationFindingsSummaryItem;
    }>(`/api/learnings/projects/${encodeURIComponent(projectId)}/findings/batch-status`, {
      method: 'POST',
      body: JSON.stringify({ findingIds, status }),
    });
  },
  dedupeOptimizationFindings(projectId: string) {
    return apiFetch<{
      scannedOpenCount: number;
      deduplicatedCount: number;
      remainingOpenCount: number;
      mergedIntoExistingActiveOrResolved: number;
      mergedOpenDuplicates: number;
      summary: ProjectOptimizationFindingsSummaryItem;
      message: string;
    }>(`/api/learnings/projects/${encodeURIComponent(projectId)}/findings/dedupe`, {
      method: 'POST',
      body: JSON.stringify({}),
      timeoutMs: 60_000,
    });
  },
  batchDiscardPendingReviewRuns(projectId: string, note?: string) {
    return apiFetch<{
      discardedCount: number;
      failedCount: number;
      discardedRunIds: string[];
      failed: Array<{ runId: string; error: string }>;
      message: string;
    }>(
      `/api/learnings/projects/${encodeURIComponent(projectId)}/optimization-runs/batch-discard-reviews`,
      {
        method: 'POST',
        body: JSON.stringify(note?.trim() ? { note: note.trim() } : {}),
        timeoutMs: 120_000,
      },
    );
  },
  delegateAllFindings(
    projectId: string,
    payload?: { mode?: BacklogDrainMode; maxConcurrency?: number; batchSize?: number },
  ) {
    return apiFetch<{
      drainState: BacklogDrainStateItem;
      startedRun: ProjectOptimizationRunItem | null;
      startedRuns: ProjectOptimizationRunItem[];
      eligibleCount: number;
      poisonedCount: number;
      alreadyRunning: boolean;
      message: string;
    }>(`/api/learnings/projects/${encodeURIComponent(projectId)}/findings/delegate-all`, {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    });
  },
  pauseDelegateAllFindings(projectId: string) {
    return apiFetch<{
      drainState: BacklogDrainStateItem;
    }>(`/api/learnings/projects/${encodeURIComponent(projectId)}/findings/pause-delegate`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },
  triggerProjectOptimizationRun(
    projectId: string,
    payload?: {
      auditDimensionSlug?: string | null;
      featureNodeKey?: string | null;
      domainKey?: string | null;
      pipelineMode?: 'multi_agent_6role' | 'legacy_single_agent' | null;
      customFocus?: string | null;
      findingIds?: string[];
    },
  ) {
    return apiFetch<{ run: ProjectOptimizationRunItem }>(
      `/api/learnings/projects/${encodeURIComponent(projectId)}/optimize-run`,
      {
        method: 'POST',
        body: JSON.stringify(payload ?? {}),
      },
    );
  },
  getOptimizationRunDiff(runId: string) {
    return apiFetch<ProjectOptimizationRunDiffResponse>(
      `/api/learnings/optimization-runs/${encodeURIComponent(runId)}/diff`,
    );
  },
  disposeOptimizationRun(runId: string, action: 'merge' | 'discard', note?: string) {
    return apiFetch<{ run: ProjectOptimizationRunItem }>(
      `/api/learnings/optimization-runs/${encodeURIComponent(runId)}/dispose`,
      {
        method: 'POST',
        body: JSON.stringify({
          action,
          ...(note?.trim() ? { note: note.trim() } : {}),
        }),
      },
    );
  },
};
