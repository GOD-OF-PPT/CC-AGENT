import type { CLIProbeInfo, HostMetrics } from '@cc-agent/protocol';

export interface UserPreferences {
  theme: 'dark' | 'light';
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
  online: boolean;
  lastSeenAt: string | null;
  lastAckSeq: number;
  metrics: Partial<HostMetrics>;
  clis: CLIProbeInfo[];
  cloneRoot: string | null;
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

export function setCsrfToken(token: string | null): void {
  currentCsrfToken = token;
}

export function getCsrfToken(): string | null {
  return currentCsrfToken;
}

export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  if (currentCsrfToken && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    headers.set('x-csrf-token', currentCsrfToken);
  }

  const res = await fetch(path, {
    ...init,
    method,
    headers,
    credentials: 'include',
  });

  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }

  if (!res.ok) {
    const msg =
      typeof data === 'object' && data !== null && 'error' in data && typeof (data as { error: unknown }).error === 'string'
        ? (data as { error: string }).error
        : `HTTP ${res.status}`;
    throw new ApiError(res.status, msg, data);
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

  listAuditLogs(limit = 50) {
    return apiFetch<{ items: AuditLogItem[] }>(`/api/audit-logs?limit=${limit}`);
  },
};

export const hostsApi = {
  list() {
    return apiFetch<{ items: HostItem[] }>('/api/hosts');
  },

  createPairingCode(labelHint?: string) {
    return apiFetch<PairingCodeResponse>('/api/hosts/pairing-codes', {
      method: 'POST',
      body: JSON.stringify(labelHint ? { labelHint } : {}),
    });
  },

  update(id: string, patch: { name?: string; cloneRoot?: string }) {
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
};
