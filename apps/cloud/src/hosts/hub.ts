import crypto from 'node:crypto';
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import {
  createWSFrame,
  type AckFrame,
  type CloudWelcomePayload,
  type GitResponsePayload,
  type HostHeartbeatPayload,
  type HostHelloPayload,
  type HostStatusEvent,
  type HostStopCommand,
  type McpToolCallCommand,
  type McpToolResultPayload,
  type SequencedEventEnvelope,
  type WSFrame,
} from '@cc-agent/protocol';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { WebSocket, WebSocketServer } from 'ws';
import { recordAudit } from '../audit/service.js';
import { resolveSessionFromToken, sha256Hex } from '../auth/session.js';
import { isExhaustedRateLimitEventPayload } from '../context/ledger.js';
import type { AppDb } from '../db/index.js';
import { auditLogs, hostEvents, hosts } from '../db/schema.js';
import { sanitizePgValue } from '../lib/pgSafeJson.js';
import { projectEventPayloadForWire } from '../sessions/wireProjection.js';

export const CLOSE_CODE_TOKEN_REVOKED = 4001;
export const CLOSE_CODE_HOST_STOPPED = 4002;

// Keep lastAckSeq + 1 representable, including at the end of the sequence space.
const MAX_HOST_EVENT_SEQ = Number.MAX_SAFE_INTEGER - 1;
const MAX_PENDING_HOST_EVENTS = 4096;
const PROCESS_START_ID = /^[A-Za-z0-9_-]{1,128}$/;
const HOST_PROCESS_STARTED = 'host.process_started';

function isHostSequence(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) &&
    value >= min && value <= MAX_HOST_EVENT_SEQ;
}

export interface ClientConnection {
  id: string;
  ws: WebSocket;
  userId: string;
  username: string;
  ip: string;
  userAgent: string;
}

export type ClientFrameHandler = (client: ClientConnection, frame: WSFrame) => Promise<void> | void;
export type HostFrameHandler = (hostId: string, frame: WSFrame) => Promise<void> | void;
export type HostEventListener = (hostId: string, env: SequencedEventEnvelope) => Promise<void> | void;
export type HostOnlineListener = (
  hostId: string,
  meta?: { processRestarted: boolean },
) => Promise<void> | void;
export type HostOfflineListener = (
  hostId: string,
  meta: { reason: string; lastSeenAt: Date },
) => Promise<void> | void;
export type McpCallHandler = (
  hostId: string,
  cmd: McpToolCallCommand,
) => Promise<McpToolResultPayload>;

export interface HostHubOptions {
  pingIntervalMs?: number;
  hostLivenessTimeoutMs?: number;
  clientLivenessTimeoutMs?: number;
}

interface PendingRpc {
  hostId: string;
  resolve: (frame: WSFrame) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface HostEventFrame {
  frame: WSFrame;
  env: SequencedEventEnvelope;
}

/**
 * Transport-level Host RPC failure. `delivered` distinguishes requests that
 * never left Cloud (safe to say "not delivered") from requests sent to the
 * Host whose acknowledgement was interrupted (only "unconfirmed" is known).
 */
export class HostRpcError extends Error {
  readonly delivered: boolean;

  constructor(message: string, delivered: boolean) {
    super(message);
    this.name = 'HostRpcError';
    this.delivered = delivered;
  }
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  socket.write(`HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

const WS_PER_MESSAGE_DEFLATE = {
  zlibDeflateOptions: {
    level: 3,
    memLevel: 7,
  },
  clientNoContextTakeover: true,
  serverNoContextTakeover: true,
  serverMaxWindowBits: 13,
  concurrencyLimit: 10,
  threshold: 8192,
};

export class HostHub {
  private readonly db: AppDb;
  private readonly hostWss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: WS_PER_MESSAGE_DEFLATE,
  });
  private readonly clientWss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: WS_PER_MESSAGE_DEFLATE,
  });
  private readonly hostSockets = new Map<string, WebSocket>();
  private readonly hostNames = new Map<string, string>();
  private readonly hostCapabilities = new Map<string, Set<string>>();
  private readonly hostLastAliveAt = new Map<string, number>();
  private readonly welcomedHostSockets = new WeakSet<WebSocket>();
  private readonly pendingHostEvents = new WeakMap<WebSocket, Map<number, HostEventFrame>>();
  private readonly hostStatusChains = new Map<string, Promise<void>>();
  private readonly hostEventChains = new Map<string, Promise<void>>();
  private readonly clients = new Map<string, ClientConnection>();
  private readonly clientLastAliveAt = new Map<string, number>();
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly hostEventListeners: HostEventListener[] = [];
  private readonly hostOnlineListeners: HostOnlineListener[] = [];
  private readonly hostOfflineListeners: HostOfflineListener[] = [];
  private readonly hostFrameHandlers: HostFrameHandler[] = [];
  private readonly clientFrameHandlers: ClientFrameHandler[] = [];
  private onMcpCall: McpCallHandler | null = null;
  private readonly pingTimer: ReturnType<typeof setInterval>;
  private readonly hostLivenessTimeoutMs: number;
  private readonly clientLivenessTimeoutMs: number;

  constructor(db: AppDb, options: HostHubOptions = {}) {
    this.db = db;
    const pingIntervalMs = options.pingIntervalMs ?? 25_000;
    this.hostLivenessTimeoutMs = options.hostLivenessTimeoutMs ?? 75_000;
    this.clientLivenessTimeoutMs = options.clientLivenessTimeoutMs ?? 90_000;
    // RFC 6455 control-frame ping every 25s keeps Cloudflare (100s idle timeout)
    // and NAT tables alive, while terminating half-open dead sockets whose peer
    // stops answering pong/frames past the liveness window.
    this.pingTimer = setInterval(() => {
      this.pingOpenSockets();
    }, pingIntervalMs);
    this.pingTimer.unref?.();
  }

  private enqueueHostDbWrite<T>(hostId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.hostStatusChains.get(hostId) ?? Promise.resolve();
    const write = prev.then(fn);
    const next = write.then(() => {}, (err) => {
      // PostgreSQL error details may contain entire rows, including token hashes.
      const code = (err as { code?: unknown } | null)?.code;
      const state = typeof code === 'string' && /^[A-Z0-9]{5}$/.test(code) ? ` (SQLSTATE ${code})` : '';
      console.error(`[cc-cloud] host DB write failed for ${hostId}${state}`);
    });
    this.hostStatusChains.set(hostId, next);
    void next.finally(() => {
      if (this.hostStatusChains.get(hostId) === next) {
        this.hostStatusChains.delete(hostId);
      }
    });
    return write;
  }

  private enqueueHostEvent(hostId: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.hostEventChains.get(hostId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(fn)
      .catch((err) => {
        console.error(`[cc-cloud] host.event processing error (${hostId}):`, err);
      });
    this.hostEventChains.set(hostId, next);
    void next.finally(() => {
      if (this.hostEventChains.get(hostId) === next) {
        this.hostEventChains.delete(hostId);
      }
    });
    return next;
  }

  private isCurrentHostSocket(hostId: string, ws: WebSocket): boolean {
    return this.hostSockets.get(hostId) === ws && ws.readyState === WebSocket.OPEN;
  }

  private rejectPendingRpcsForHost(hostId: string, reason: string): void {
    for (const [id, pending] of Array.from(this.pendingRpcs.entries())) {
      if (pending.hostId !== hostId) continue;
      this.pendingRpcs.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new HostRpcError(`Host ${hostId} disconnected (${reason})`, true));
    }
  }

  private finalizeHostDisconnect(
    hostId: string,
    ws: WebSocket | null,
    reason: string,
    stoppedAt?: Date,
  ): Promise<void> {
    if (ws !== null && this.hostSockets.get(hostId) !== ws) {
      return Promise.resolve();
    }
    if (ws === null && !this.hostSockets.has(hostId)) {
      const now = stoppedAt ?? new Date();
      const dbWrite = this.enqueueHostDbWrite(hostId, async () => {
        if (this.isHostOnline(hostId)) return;
        await this.db
          .update(hosts)
          .set({
            online: false,
            lastSeenAt: now,
            ...(stoppedAt ? { stoppedAt } : {}),
          })
          .where(eq(hosts.id, hostId));
      });
      this.broadcastToClients(
        createWSFrame<HostStatusEvent>('host.status', {
          hostId,
          name: this.hostNames.get(hostId) || hostId,
          online: false,
          lastSeenAt: now.toISOString(),
          ...(stoppedAt ? { stoppedAt: stoppedAt.toISOString() } : {}),
        }),
      );
      for (const listener of this.hostOfflineListeners) {
        void Promise.resolve(listener(hostId, { reason, lastSeenAt: now })).catch(() => {});
      }
      return dbWrite;
    }

    const hostName = this.hostNames.get(hostId) || hostId;
    this.hostSockets.delete(hostId);
    this.hostCapabilities.delete(hostId);
    this.hostLastAliveAt.delete(hostId);
    this.rejectPendingRpcsForHost(hostId, reason);

    const now = stoppedAt ?? new Date();
    const dbWrite = this.enqueueHostDbWrite(hostId, async () => {
      if (this.isHostOnline(hostId)) return;
      await this.db
        .update(hosts)
        .set({
          online: false,
          lastSeenAt: now,
          ...(stoppedAt ? { stoppedAt } : {}),
        })
        .where(eq(hosts.id, hostId));
    });

    this.broadcastToClients(
      createWSFrame<HostStatusEvent>('host.status', {
        hostId,
        name: hostName,
        online: false,
        lastSeenAt: now.toISOString(),
        ...(stoppedAt ? { stoppedAt: stoppedAt.toISOString() } : {}),
      }),
    );

    for (const listener of this.hostOfflineListeners) {
      void Promise.resolve(listener(hostId, { reason, lastSeenAt: now })).catch(() => {});
    }

    return dbWrite;
  }

  async resetAllHostsOfflineOnStartup(): Promise<void> {
    await this.db.update(hosts).set({ online: false }).where(eq(hosts.online, true));
  }

  private pingOpenSockets(): void {
    const now = Date.now();
    for (const [clientId, client] of Array.from(this.clients.entries())) {
      const lastAlive = this.clientLastAliveAt.get(clientId) ?? now;
      if (
        client.ws.readyState !== WebSocket.OPEN ||
        now - lastAlive > this.clientLivenessTimeoutMs
      ) {
        this.clients.delete(clientId);
        this.clientLastAliveAt.delete(clientId);
        try {
          client.ws.terminate();
        } catch {
          // ignore
        }
        continue;
      }
      if (typeof client.ws.ping === 'function') {
        try {
          client.ws.ping();
        } catch {
          this.clients.delete(clientId);
          this.clientLastAliveAt.delete(clientId);
          try {
            client.ws.terminate();
          } catch {
            // ignore
          }
        }
      }
    }

    for (const [hostId, ws] of Array.from(this.hostSockets.entries())) {
      const lastAlive = this.hostLastAliveAt.get(hostId) ?? now;
      if (ws.readyState !== WebSocket.OPEN) {
        void this.finalizeHostDisconnect(hostId, ws, 'socket_not_open');
        continue;
      }
      if (now - lastAlive > this.hostLivenessTimeoutMs) {
        void this.finalizeHostDisconnect(hostId, ws, 'liveness_timeout');
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        continue;
      }
      if (typeof ws.ping === 'function') {
        try {
          ws.ping();
        } catch {
          void this.finalizeHostDisconnect(hostId, ws, 'ping_error');
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
      }
    }
  }

  setClientFrameHandler(handler: ClientFrameHandler): void {
    this.clientFrameHandlers.push(handler);
  }

  setHostFrameHandler(handler: HostFrameHandler): void {
    this.hostFrameHandlers.push(handler);
  }

  setMcpCallHandler(handler: McpCallHandler): void {
    this.onMcpCall = handler;
  }

  onHostEvent(listener: HostEventListener): void {
    this.hostEventListeners.push(listener);
  }

  onHostOnline(listener: HostOnlineListener): void {
    this.hostOnlineListeners.push(listener);
  }

  onHostOffline(listener: HostOfflineListener): void {
    this.hostOfflineListeners.push(listener);
  }

  attach(server: http.Server): void {
    server.on('upgrade', (req, socket, head) => {
      void this.handleUpgrade(req, socket, head).catch((err) => {
        console.error('[cc-cloud] WebSocket upgrade error:', err);
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      });
    });
  }

  isHostOnline(hostId: string): boolean {
    const ws = this.hostSockets.get(hostId);
    return Boolean(ws && ws.readyState === WebSocket.OPEN);
  }

  getOnlineHostIds(): string[] {
    const ids: string[] = [];
    for (const [hostId, ws] of this.hostSockets.entries()) {
      if (ws.readyState === WebSocket.OPEN) {
        ids.push(hostId);
      }
    }
    return ids;
  }

  hasConnectedClients(): boolean {
    return this.clients.size > 0;
  }

  getHostCapabilities(hostId: string): string[] {
    const set = this.hostCapabilities.get(hostId);
    return set ? Array.from(set) : [];
  }

  hasHostCapability(hostId: string, capability: string): boolean {
    return this.hostCapabilities.get(hostId)?.has(capability) ?? false;
  }

  sendToHost(hostId: string, frame: WSFrame): boolean {
    const ws = this.hostSockets.get(hostId);
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Sends a correlated RPC frame to an online Host and awaits a matching response
   * frame bearing the same `id` (e.g. `git.response` or `session.response`).
   */
  requestHost<T = unknown>(hostId: string, frame: WSFrame, timeoutMs = 25_000): Promise<T> {
    const id = frame.id || `rpc_${crypto.randomUUID().replace(/-/g, '')}`;
    const outgoing: WSFrame = { ...frame, id };

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new HostRpcError(`Host RPC ${frame.type} timed out after ${timeoutMs}ms`, true));
      }, timeoutMs);

      this.pendingRpcs.set(id, {
        hostId,
        resolve: (respFrame) => {
          clearTimeout(timer);
          const payload = (respFrame.payload ?? {}) as Partial<GitResponsePayload>;
          if (payload.ok === false) {
            reject(new Error(payload.error || `Host RPC ${frame.type} failed`));
            return;
          }
          resolve((payload.data !== undefined ? payload.data : respFrame.payload) as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
        timer,
      });

      if (!this.sendToHost(hostId, outgoing)) {
        clearTimeout(timer);
        this.pendingRpcs.delete(id);
        reject(new HostRpcError(`Host ${hostId} is offline`, false));
      }
    });
  }

  sendToClient(clientId: string, frame: WSFrame): boolean {
    const client = this.clients.get(clientId);
    if (!client || client.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      client.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  broadcastToClients(frame: WSFrame): void {
    const raw = JSON.stringify(frame);
    for (const client of this.clients.values()) {
      if (client.ws.readyState === WebSocket.OPEN) {
        try {
          client.ws.send(raw);
        } catch {
          // Isolate broken client socket so remaining clients still receive the broadcast
        }
      }
    }
  }

  async disconnectHost(hostId: string, reason = 'token_revoked'): Promise<void> {
    const ws = this.hostSockets.get(hostId) ?? null;
    const finalized = this.finalizeHostDisconnect(hostId, ws, reason);
    if (ws) {
      try {
        ws.close(CLOSE_CODE_TOKEN_REVOKED, reason);
      } catch {
        ws.terminate();
      }
    }
    await finalized;
  }

  async stopHost(
    hostId: string,
    reason = 'manual_stop',
  ): Promise<{ rpcAcked: boolean; stoppedAt: string }> {
    let rpcAcked = false;
    if (this.isHostOnline(hostId) && this.hasHostCapability(hostId, 'host.stop')) {
      try {
        await this.requestHost(
          hostId,
          createWSFrame<HostStopCommand>('host.stop', { reason }),
          3_500,
        );
        rpcAcked = true;
      } catch {
        // Host may close socket immediately after receiving host.stop
      }
    }

    const now = new Date();
    const ws = this.hostSockets.get(hostId) ?? null;
    const finalized = this.finalizeHostDisconnect(hostId, ws, reason, now);
    if (ws) {
      try {
        ws.close(CLOSE_CODE_HOST_STOPPED, reason);
      } catch {
        ws.terminate();
      }
    }
    await finalized;
    return { rpcAcked, stoppedAt: now.toISOString() };
  }

  dropHostConnectionForReconnect(hostId: string): boolean {
    const ws = this.hostSockets.get(hostId);
    if (!ws) return false;
    ws.close(1012, 'transient_disconnect');
    return true;
  }

  async closeAll(): Promise<void> {
    clearInterval(this.pingTimer);
    for (const pending of this.pendingRpcs.values()) {
      clearTimeout(pending.timer);
      pending.reject(new HostRpcError('server shutting down', true));
    }
    this.pendingRpcs.clear();
    for (const ws of this.hostSockets.values()) {
      try {
        ws.close(1001, 'server_shutdown');
      } catch {
        ws.terminate();
      }
    }
    this.hostSockets.clear();
    this.hostCapabilities.clear();
    this.hostLastAliveAt.clear();
    for (const c of this.clients.values()) {
      try {
        c.ws.close(1001, 'server_shutdown');
      } catch {
        c.ws.terminate();
      }
    }
    this.clients.clear();
    this.clientLastAliveAt.clear();
    await Promise.all([
      new Promise<void>((resolve) => this.hostWss.close(() => resolve())),
      new Promise<void>((resolve) => this.clientWss.close(() => resolve())),
    ]);
  }

  private async handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (url.pathname === '/ws/host') {
      const authHeader = req.headers.authorization ?? '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!token) {
        rejectUpgrade(socket, 401, 'Unauthorized');
        return;
      }

      const tokenHash = sha256Hex(token);
      const rows = await this.db
        .select()
        .from(hosts)
        .where(and(eq(hosts.tokenHash, tokenHash), isNull(hosts.revokedAt)))
        .limit(1);

      if (rows.length === 0) {
        rejectUpgrade(socket, 401, 'Unauthorized');
        return;
      }

      const hostRow = rows[0];
      this.hostWss.handleUpgrade(req, socket, head, (ws) => {
        this.bindHostSocket(hostRow.id, hostRow.name, ws);
      });
      return;
    }

    if (url.pathname === '/ws/client') {
      const cookies = parseCookies(req.headers.cookie);
      const session = await resolveSessionFromToken(this.db, cookies.cc_session);
      if (!session) {
        rejectUpgrade(socket, 401, 'Unauthorized');
        return;
      }

      this.clientWss.handleUpgrade(req, socket, head, (ws) => {
        const id = `cli_${crypto.randomUUID().replace(/-/g, '')}`;
        const ip =
          (typeof req.headers['cf-connecting-ip'] === 'string' && req.headers['cf-connecting-ip']) ||
          (typeof req.headers['x-forwarded-for'] === 'string' &&
            req.headers['x-forwarded-for'].split(',')[0].trim()) ||
          req.socket.remoteAddress ||
          '127.0.0.1';
        const conn: ClientConnection = {
          id,
          ws,
          userId: session.userId,
          username: session.user.username,
          ip,
          userAgent: req.headers['user-agent'] ?? '',
        };
        this.clients.set(id, conn);
        this.clientLastAliveAt.set(id, Date.now());

        ws.on('pong', () => {
          this.clientLastAliveAt.set(id, Date.now());
        });
        ws.on('message', (data) => {
          this.clientLastAliveAt.set(id, Date.now());
          void this.handleClientMessage(conn, data.toString()).catch((err) => {
            console.error(`[cc-cloud] handleClientMessage error (${id}):`, err);
          });
        });
        ws.on('error', () => {
          this.clients.delete(id);
          this.clientLastAliveAt.delete(id);
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        });
        ws.on('close', () => {
          this.clients.delete(id);
          this.clientLastAliveAt.delete(id);
        });
      });
      return;
    }

    rejectUpgrade(socket, 404, 'Not Found');
  }

  private bindHostSocket(hostId: string, hostName: string, ws: WebSocket): void {
    const prev = this.hostSockets.get(hostId);
    if (prev && prev !== ws) {
      this.rejectPendingRpcsForHost(hostId, 'replaced');
      try {
        prev.close(1000, 'replaced');
      } catch {
        prev.terminate();
      }
    }
    this.hostSockets.set(hostId, ws);
    this.hostNames.set(hostId, hostName);
    this.hostLastAliveAt.set(hostId, Date.now());

    void this.enqueueHostDbWrite(hostId, async () => {
      if (!this.isCurrentHostSocket(hostId, ws)) return;
      await this.db
        .update(hosts)
        .set({ online: true, lastSeenAt: new Date() })
        .where(eq(hosts.id, hostId));
    }).catch(() => {});

    ws.on('pong', () => {
      if (this.hostSockets.get(hostId) === ws) {
        this.hostLastAliveAt.set(hostId, Date.now());
      }
    });

    ws.on('message', (data) => {
      if (this.hostSockets.get(hostId) === ws) {
        this.hostLastAliveAt.set(hostId, Date.now());
      }
      void this.handleHostMessage(hostId, ws, data.toString()).catch((err) => {
        console.error(`[cc-cloud] handleHostMessage error (${hostId}):`, err);
      });
    });

    ws.on('error', () => {
      void this.finalizeHostDisconnect(hostId, ws, 'socket_error');
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    ws.on('close', () => {
      void this.finalizeHostDisconnect(hostId, ws, 'socket_close');
    });
  }

  private async handleHostMessage(hostId: string, ws: WebSocket, raw: string): Promise<void> {
    if (!this.isCurrentHostSocket(hostId, ws)) return;
    let frame: WSFrame;
    try {
      frame = sanitizePgValue(JSON.parse(raw) as WSFrame);
    } catch {
      return;
    }
    if (!frame || typeof frame !== 'object') return;

    // Correlated RPC responses
    if (
      (frame.type === 'git.response' ||
        frame.type === 'session.response' ||
        frame.type === 'models.report' ||
        frame.type === 'skills.report' ||
        frame.type === 'capabilities.report' ||
        frame.type === 'external.report' ||
        frame.type === 'channel.probe.report' ||
        frame.type === 'host.stop.response' ||
        frame.type === 'gh.response') &&
      frame.id
    ) {
      const pending = this.pendingRpcs.get(frame.id);
      if (pending && pending.hostId === hostId) {
        this.pendingRpcs.delete(frame.id);
        clearTimeout(pending.timer);
        pending.resolve(frame);
        return;
      }
    }

    switch (frame.type) {
      case 'host.hello': {
        await this.enqueueHostEvent(hostId, () => this.processHostHello(hostId, ws, frame.payload));
        return;
      }

      case 'host.heartbeat': {
        if (!this.isCurrentHostSocket(hostId, ws)) return;
        const payload = (frame.payload ?? {}) as Partial<HostHeartbeatPayload>;
        const now = new Date();
        const updates: Record<string, unknown> = {
          online: true,
          lastSeenAt: now,
        };
        if (payload.metrics) {
          updates.metricsJson = payload.metrics;
        }
        if (Array.isArray(payload.clis)) {
          updates.clisJson = payload.clis;
        }
        await this.enqueueHostDbWrite(hostId, async () => {
          if (!this.isCurrentHostSocket(hostId, ws)) return;
          await this.db.update(hosts).set(updates).where(eq(hosts.id, hostId));
        });

        if (!this.isCurrentHostSocket(hostId, ws)) return;
        const [h] = await this.db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
        if (!this.isCurrentHostSocket(hostId, ws)) return;
        this.broadcastToClients(
          createWSFrame<HostStatusEvent>('host.status', {
            hostId,
            name: h?.name ?? this.hostNames.get(hostId) ?? hostId,
            online: true,
            lastSeenAt: now.toISOString(),
            metrics: payload.metrics,
            clis: Array.isArray(payload.clis) ? payload.clis : undefined,
          }),
        );
        return;
      }

      case 'host.event': {
        if (!frame.payload || typeof frame.payload !== 'object' || Array.isArray(frame.payload)) return;
        const env = frame.payload as Partial<SequencedEventEnvelope>;
        const seq = env.seq === undefined ? frame.seq : env.seq;
        if (!isHostSequence(seq, 1) || (frame.seq !== undefined && frame.seq !== seq) ||
            (env.hostId !== undefined && env.hostId !== hostId)) {
          return;
        }
        await this.enqueueHostEvent(hostId, () => this.processHostEventFrame(hostId, ws, {
          frame,
          env: { ...env, hostId, seq, ts: env.ts ?? frame.ts, eventType: env.eventType ?? 'status' },
        }));
        return;
      }

      case 'mcp.call': {
        const cmd = (frame.payload ?? {}) as Partial<McpToolCallCommand>;
        let resPayload: McpToolResultPayload;
        if (!this.onMcpCall) {
          resPayload = { ok: false, error: 'MCP orchestration server is not mounted' };
        } else if (!cmd.tool) {
          resPayload = { ok: false, error: 'Missing tool name' };
        } else {
          try {
            resPayload = await this.onMcpCall(hostId, {
              tool: cmd.tool,
              arguments: cmd.arguments,
              taskId: cmd.taskId,
              sessionId: cmd.sessionId,
            });
          } catch (err) {
            resPayload = { ok: false, error: (err as Error).message };
          }
        }
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(
              JSON.stringify(createWSFrame<McpToolResultPayload>('mcp.response', resPayload, { id: frame.id })),
            );
          } catch {
            // ignore closed socket
          }
        }
        return;
      }

      case 'worktree.setup.progress': {
        const body =
          frame.payload && typeof frame.payload === 'object'
            ? (frame.payload as Record<string, unknown>)
            : {};
        this.broadcastToClients(
          createWSFrame('worktree.setup.progress', {
            ...body,
            hostId,
          }),
        );
        return;
      }

      default: {
        for (const handler of this.hostFrameHandlers) {
          try {
            await handler(hostId, frame);
          } catch (err) {
            console.error(
              `[cc-cloud] hostFrameHandler error host=${hostId} type=${frame.type}:`,
              err,
            );
          }
        }
      }
    }
  }

  private sendCloudAck(ws: WebSocket, ackSeq: number): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(createWSFrame<AckFrame>('cloud.ack', { ackSeq }, { ackSeq })));
    } catch {
      try {
        ws.terminate();
      } catch {
        // ignore closed socket
      }
    }
  }

  private async processHostHello(hostId: string, ws: WebSocket, raw: unknown): Promise<void> {
    if (!this.isCurrentHostSocket(hostId, ws)) return;
    const payload = (raw ?? {}) as Partial<HostHelloPayload>;
    const lastSeq = payload.lastSeq === undefined ? 0 : payload.lastSeq;
    const { processStartId } = payload;
    if (this.welcomedHostSockets.has(ws) || !isHostSequence(lastSeq, 0) ||
        (payload.hostId !== undefined && payload.hostId !== hostId) ||
        (processStartId !== undefined && (typeof processStartId !== 'string' || !PROCESS_START_ID.test(processStartId)))) {
      ws.close(1008, 'invalid_host_hello');
      return;
    }

    const now = new Date();
    let handshake;
    try {
      handshake = await this.enqueueHostDbWrite(hostId, async () => {
        if (!this.isCurrentHostSocket(hostId, ws)) return;
        return this.db.transaction(async (tx) => {
          const [existing] = await tx.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
          if (!this.isCurrentHostSocket(hostId, ws)) return;
          if (!existing || existing.revokedAt) {
            ws.close(CLOSE_CODE_TOKEN_REVOKED, 'token_revoked');
            return;
          }
          const lastAckSeq = existing.lastAckSeq;
          if (!isHostSequence(lastAckSeq, 0)) throw new Error('Invalid persisted host acknowledgement');

          let processRestarted = lastSeq < lastAckSeq;
          if (processStartId) {
            // Persist the boot identity before welcome, even if startup replay is interrupted.
            const [previousStart] = await tx.select({
              id: sql<string>`${auditLogs.detailJson}->>'processStartId'`,
            }).from(auditLogs).where(and(
              eq(auditLogs.action, HOST_PROCESS_STARTED),
              eq(auditLogs.targetType, 'host'),
              eq(auditLogs.targetId, hostId),
            )).orderBy(desc(auditLogs.createdAt)).limit(1);
            const changed = previousStart?.id !== processStartId;
            processRestarted = changed && (previousStart !== undefined || lastAckSeq > 0);
            if (changed) {
              await recordAudit(tx, {
                actor: hostId,
                action: HOST_PROCESS_STARTED,
                targetType: 'host',
                targetId: hostId,
                detail: { processStartId },
              });
            }
          }
          const name = payload.name || existing.name;
          const version = payload.version || existing.version;
          const [updated] = await tx.update(hosts).set({
            name,
            os: payload.os || existing.os,
            arch: payload.arch || existing.arch,
            version,
            clisJson: Array.isArray(payload.clis) ? payload.clis : existing.clisJson,
            cloneRoot: existing.cloneRoot || payload.defaultCloneRoot || null,
            online: true,
            stoppedAt: null,
            lastSeenAt: now,
          }).where(and(eq(hosts.id, hostId), isNull(hosts.revokedAt))).returning({ id: hosts.id });
          if (!updated || !this.isCurrentHostSocket(hostId, ws)) throw new Error('Host changed during welcome');
          return { lastAckSeq, processRestarted, name, version };
        });
      });
    } catch {
      if (this.isCurrentHostSocket(hostId, ws)) ws.close(1011, 'host_welcome_persistence_failed');
      return;
    }
    if (!handshake || !this.isCurrentHostSocket(hostId, ws)) return;

    const { lastAckSeq, processRestarted, name, version } = handshake;
    const welcome: CloudWelcomePayload = {
      hostId,
      lastAckSeq,
      replayFromSeq: lastAckSeq + 1,
      serverTime: now.toISOString(),
    };
    if (ws.readyState !== WebSocket.OPEN) {
      return;
    }
    try {
      ws.send(JSON.stringify(createWSFrame('cloud.welcome', welcome)));
    } catch {
      return;
    }
    this.welcomedHostSockets.add(ws);
    const caps = Array.isArray(payload.capabilities)
      ? payload.capabilities.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : [];
    this.hostCapabilities.set(hostId, new Set(caps));
    this.hostNames.set(hostId, name);

    this.broadcastToClients(createWSFrame<HostStatusEvent>('host.status', {
      hostId, name, version, capabilities: caps, online: true, stoppedAt: '',
      lastSeenAt: now.toISOString(),
      clis: Array.isArray(payload.clis) ? payload.clis : undefined,
    }));
    for (const listener of this.hostOnlineListeners) {
      void Promise.resolve().then(() => listener(hostId, { processRestarted })).catch(() => {});
    }
  }

  private async processHostEventFrame(hostId: string, ws: WebSocket, event: HostEventFrame): Promise<void> {
    let pending = this.pendingHostEvents.get(ws);
    if (!pending) {
      pending = new Map();
      this.pendingHostEvents.set(ws, pending);
    }

    let next: HostEventFrame | undefined = event;
    while (next && this.isCurrentHostSocket(hostId, ws)) {
      const { frame, env } = next;
      const { seq } = env;
      const omitTelemetry = env.eventType === 'rate_limit' &&
        !isExhaustedRateLimitEventPayload((env.payload ?? {}) as Record<string, unknown>);

      let ack: number;
      try {
        const readAck = await this.enqueueHostDbWrite(hostId, async () => {
          if (!this.isCurrentHostSocket(hostId, ws)) return null;
          const [host] = await this.db.select({ lastAckSeq: hosts.lastAckSeq }).from(hosts)
            .where(and(eq(hosts.id, hostId), isNull(hosts.revokedAt))).limit(1);
          if (!this.isCurrentHostSocket(hostId, ws)) return null;
          const currentAck = host?.lastAckSeq;
          if (!isHostSequence(currentAck, 0)) throw new Error('Invalid persisted host acknowledgement');
          return currentAck;
        });
        if (readAck === null) return;
        ack = readAck;
      } catch {
        if (this.isCurrentHostSocket(hostId, ws)) {
          console.warn(`[cc-cloud] host event replay required (${hostId}, seq ${seq})`);
          ws.close(1011, 'host_event_persistence_failed');
        }
        return;
      }

      if (seq <= ack) {
        if (this.isCurrentHostSocket(hostId, ws)) {
          this.sendCloudAck(ws, ack);
        }
        pending.delete(seq);
        next = pending.get(ack + 1);
        continue;
      }

      if (seq > ack + 1) {
        if (!this.isCurrentHostSocket(hostId, ws)) return;
        if (pending.size >= MAX_PENDING_HOST_EVENTS && !pending.has(seq)) {
          console.warn(`[cc-cloud] host replay queue full (${hostId}): expected ${ack + 1}, received ${seq}`);
          ws.close(1011, 'host_replay_gap');
          return;
        }
        if (pending.size === 0) {
          console.warn(`[cc-cloud] host replay gap (${hostId}): expected ${ack + 1}, received ${seq}`);
        }
        if (!pending.has(seq)) pending.set(seq, next);
        return;
      }

      const values = {
        sessionId: env.sessionId ?? null,
        taskId: env.taskId ?? null,
        eventType: env.eventType,
        payloadJson: sanitizePgValue(env.payload ?? {}),
      };
      let insertedEventId: string | null = null;
      let persistedEventId: string | null = null;
      if (!omitTelemetry) {
        let collision = false;
        try {
          const inserted = await this.db.insert(hostEvents).values({
            id: `hev_${crypto.randomUUID().replace(/-/g, '')}`,
            hostId, seq, ...values,
          }).onConflictDoNothing({ target: [hostEvents.hostId, hostEvents.seq] })
            .returning({ id: hostEvents.id });
          if (inserted.length === 1) {
            insertedEventId = inserted[0]!.id;
            persistedEventId = insertedEventId;
          } else {
            // Event was already persisted on an earlier attempt whose listener or watermark write failed.
            const [priorRow] = await this.db.select({
              id: hostEvents.id,
              sessionId: hostEvents.sessionId, taskId: hostEvents.taskId,
              eventType: hostEvents.eventType, payloadJson: hostEvents.payloadJson,
            }).from(hostEvents).where(and(eq(hostEvents.hostId, hostId), eq(hostEvents.seq, seq))).limit(1);
            const prior = priorRow
              ? {
                  sessionId: priorRow.sessionId,
                  taskId: priorRow.taskId,
                  eventType: priorRow.eventType,
                  payloadJson: priorRow.payloadJson,
                }
              : undefined;
            if (!isDeepStrictEqual(prior, values)) {
              collision = true;
              throw new Error('Host replay sequence collision');
            }
            persistedEventId = priorRow?.id ?? null;
          }
        } catch (err) {
          console.error(
            `[cc-cloud] failed to persist host.event host=${hostId} seq=${seq} type=${env.eventType}:`,
            err,
          );
          if (collision && this.isCurrentHostSocket(hostId, ws)) {
            ws.close(1011, 'host_event_persistence_failed');
          }
          return;
        }
      }

      // Business handlers (approvals, session/task state, artifacts) must complete
      // before this seq is acknowledged; errors leave it replayable on reconnect/retry.
      if (!omitTelemetry) {
        try {
          for (const listener of this.hostEventListeners) {
            await Promise.resolve(listener(hostId, env));
          }
        } catch (err) {
          console.error(
            `[cc-cloud] failed to process host.event host=${hostId} seq=${seq} type=${env.eventType}:`,
            err,
          );
          return;
        }
      }

      let newAck: number;
      try {
        const persistedAck = await this.enqueueHostDbWrite(hostId, async () => {
          if (!this.isCurrentHostSocket(hostId, ws)) return null;
          const [updated] = await this.db.update(hosts).set({ lastAckSeq: seq, lastSeenAt: new Date(), online: true })
            .where(and(eq(hosts.id, hostId), eq(hosts.lastAckSeq, ack), isNull(hosts.revokedAt)))
            .returning({ lastAckSeq: hosts.lastAckSeq });
          if (updated?.lastAckSeq !== seq || !this.isCurrentHostSocket(hostId, ws)) {
            throw new Error('Host acknowledgement did not persist on the current connection');
          }
          return updated.lastAckSeq;
        });
        if (persistedAck === null) {
          if (insertedEventId) {
            await this.db.delete(hostEvents).where(eq(hostEvents.id, insertedEventId)).catch(() => {});
          }
          return;
        }
        newAck = persistedAck;
      } catch {
        if (insertedEventId) {
          await this.db.delete(hostEvents).where(eq(hostEvents.id, insertedEventId)).catch(() => {});
        }
        if (this.isCurrentHostSocket(hostId, ws)) {
          console.warn(`[cc-cloud] host event replay required (${hostId}, seq ${seq})`);
          ws.close(1011, 'host_event_persistence_failed');
        }
        return;
      }

      if (this.isCurrentHostSocket(hostId, ws)) {
        this.sendCloudAck(ws, newAck);
      }
      if (!omitTelemetry) {
        this.broadcastHostEventToClients(frame, env, persistedEventId ?? undefined);
      }
      pending.delete(seq);
      next = pending.get(newAck + 1);
    }
  }

  private broadcastHostEventToClients(
    frame: WSFrame,
    fullEnv: SequencedEventEnvelope,
    persistedEventId?: string,
  ): void {
    if (
      (fullEnv.payload as Record<string, unknown> | null | undefined)?.__suppressWireBroadcast ===
      true
    ) {
      return;
    }

    const slimPayload = projectEventPayloadForWire(fullEnv.eventType, fullEnv.seq, fullEnv.payload);
    this.broadcastToClients({
      ...frame,
      seq: fullEnv.seq,
      payload: {
        ...fullEnv,
        ...(persistedEventId ? { id: persistedEventId } : {}),
        payload: slimPayload,
      },
    });
  }

  private async handleClientMessage(client: ClientConnection, raw: string): Promise<void> {
    let frame: WSFrame;
    try {
      frame = sanitizePgValue(JSON.parse(raw) as WSFrame);
    } catch {
      return;
    }
    if (frame.type === 'client.subscribe') {
      // Round-trip liveness probe support for WsSupervisor.notifyForeground()
      this.sendToClient(
        client.id,
        createWSFrame<AckFrame>('cloud.ack', { ackSeq: 0 }, { id: frame.id }),
      );
    }
    for (const handler of this.clientFrameHandlers) {
      try {
        await handler(client, frame);
      } catch (err) {
        console.error(
          `[cc-cloud] clientFrameHandler error client=${client.id} type=${frame.type}:`,
          err,
        );
      }
    }
  }
}
