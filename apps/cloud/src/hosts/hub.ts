import crypto from 'node:crypto';
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import {
  createWSFrame,
  type AckFrame,
  type CloudWelcomePayload,
  type HostHeartbeatPayload,
  type HostHelloPayload,
  type HostStatusEvent,
  type SequencedEventEnvelope,
  type WSFrame,
} from '@cc-agent/protocol';
import { and, eq, isNull } from 'drizzle-orm';
import { WebSocket, WebSocketServer } from 'ws';
import { resolveSessionFromToken, sha256Hex } from '../auth/session.js';
import type { AppDb } from '../db/index.js';
import { hostEvents, hosts } from '../db/schema.js';

export const CLOSE_CODE_TOKEN_REVOKED = 4001;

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

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      out[key] = decodeURIComponent(val);
    }
  }
  return out;
}

function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  socket.write(`HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

export class HostHub {
  private readonly db: AppDb;
  private readonly hostWss = new WebSocketServer({ noServer: true });
  private readonly clientWss = new WebSocketServer({ noServer: true });
  private readonly hostSockets = new Map<string, WebSocket>();
  private readonly clients = new Map<string, ClientConnection>();
  private onClientFrame: ClientFrameHandler | null = null;
  private onHostFrame: HostFrameHandler | null = null;

  constructor(db: AppDb) {
    this.db = db;
  }

  setClientFrameHandler(handler: ClientFrameHandler): void {
    this.onClientFrame = handler;
  }

  setHostFrameHandler(handler: HostFrameHandler): void {
    this.onHostFrame = handler;
  }

  attach(server: http.Server): void {
    server.on('upgrade', (req, socket, head) => {
      void this.handleUpgrade(req, socket, head);
    });
  }

  isHostOnline(hostId: string): boolean {
    const ws = this.hostSockets.get(hostId);
    return Boolean(ws && ws.readyState === WebSocket.OPEN);
  }

  sendToHost(hostId: string, frame: WSFrame): boolean {
    const ws = this.hostSockets.get(hostId);
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    ws.send(JSON.stringify(frame));
    return true;
  }

  sendToClient(clientId: string, frame: WSFrame): boolean {
    const client = this.clients.get(clientId);
    if (!client || client.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    client.ws.send(JSON.stringify(frame));
    return true;
  }

  broadcastToClients(frame: WSFrame): void {
    const raw = JSON.stringify(frame);
    for (const client of this.clients.values()) {
      if (client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(raw);
      }
    }
  }

  /**
   * Immediately closes a host's live WSS socket with 4001 (token_revoked) so
   * cc-host stops reconnecting (FR-SEC-05).
   */
  async disconnectHost(hostId: string, reason = 'token_revoked'): Promise<void> {
    const ws = this.hostSockets.get(hostId);
    this.hostSockets.delete(hostId);
    if (ws) {
      try {
        ws.close(CLOSE_CODE_TOKEN_REVOKED, reason);
      } catch {
        ws.terminate();
      }
    }
    await this.db
      .update(hosts)
      .set({ online: false, lastSeenAt: new Date() })
      .where(eq(hosts.id, hostId));
    this.broadcastToClients(
      createWSFrame<HostStatusEvent>('host.status', {
        hostId,
        name: hostId,
        online: false,
        lastSeenAt: new Date().toISOString(),
      }),
    );
  }

  /**
   * Simulates a transient network disconnect (1012) so host will reconnect & replay.
   */
  dropHostConnectionForReconnect(hostId: string): boolean {
    const ws = this.hostSockets.get(hostId);
    if (!ws) return false;
    ws.close(1012, 'transient_disconnect');
    return true;
  }

  async closeAll(): Promise<void> {
    for (const ws of this.hostSockets.values()) {
      try {
        ws.close(1001, 'server_shutdown');
      } catch {
        ws.terminate();
      }
    }
    this.hostSockets.clear();
    for (const c of this.clients.values()) {
      try {
        c.ws.close(1001, 'server_shutdown');
      } catch {
        c.ws.terminate();
      }
    }
    this.clients.clear();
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

        ws.on('message', (data) => {
          void this.handleClientMessage(conn, data.toString());
        });
        ws.on('close', () => {
          this.clients.delete(id);
        });
      });
      return;
    }

    rejectUpgrade(socket, 404, 'Not Found');
  }

  private bindHostSocket(hostId: string, hostName: string, ws: WebSocket): void {
    const prev = this.hostSockets.get(hostId);
    if (prev && prev !== ws) {
      try {
        prev.close(1000, 'replaced');
      } catch {
        prev.terminate();
      }
    }
    this.hostSockets.set(hostId, ws);

    void this.db
      .update(hosts)
      .set({ online: true, lastSeenAt: new Date() })
      .where(eq(hosts.id, hostId));

    ws.on('message', (data) => {
      void this.handleHostMessage(hostId, ws, data.toString());
    });

    ws.on('close', () => {
      if (this.hostSockets.get(hostId) === ws) {
        this.hostSockets.delete(hostId);
        const now = new Date();
        void this.db
          .update(hosts)
          .set({ online: false, lastSeenAt: now })
          .where(eq(hosts.id, hostId));
        this.broadcastToClients(
          createWSFrame<HostStatusEvent>('host.status', {
            hostId,
            name: hostName,
            online: false,
            lastSeenAt: now.toISOString(),
          }),
        );
      }
    });
  }

  private async handleHostMessage(hostId: string, ws: WebSocket, raw: string): Promise<void> {
    let frame: WSFrame;
    try {
      frame = JSON.parse(raw) as WSFrame;
    } catch {
      return;
    }

    switch (frame.type) {
      case 'host.hello': {
        const payload = (frame.payload ?? {}) as Partial<HostHelloPayload>;
        const [existing] = await this.db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
        if (!existing || existing.revokedAt) {
          ws.close(CLOSE_CODE_TOKEN_REVOKED, 'token_revoked');
          return;
        }

        const now = new Date();
        await this.db
          .update(hosts)
          .set({
            name: payload.name || existing.name,
            os: payload.os || existing.os,
            arch: payload.arch || existing.arch,
            version: payload.version || existing.version,
            clisJson: Array.isArray(payload.clis) ? payload.clis : existing.clisJson,
            cloneRoot: existing.cloneRoot || payload.defaultCloneRoot || null,
            online: true,
            lastSeenAt: now,
          })
          .where(eq(hosts.id, hostId));

        const lastAckSeq = Number(existing.lastAckSeq ?? 0);
        const welcome: CloudWelcomePayload = {
          hostId,
          lastAckSeq,
          replayFromSeq: lastAckSeq + 1,
          serverTime: now.toISOString(),
        };
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(createWSFrame('cloud.welcome', welcome)));
        }

        this.broadcastToClients(
          createWSFrame<HostStatusEvent>('host.status', {
            hostId,
            name: payload.name || existing.name,
            online: true,
            lastSeenAt: now.toISOString(),
            clis: Array.isArray(payload.clis) ? payload.clis : undefined,
          }),
        );
        return;
      }

      case 'host.heartbeat': {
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
        await this.db.update(hosts).set(updates).where(eq(hosts.id, hostId));

        const [h] = await this.db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
        this.broadcastToClients(
          createWSFrame<HostStatusEvent>('host.status', {
            hostId,
            name: h?.name ?? hostId,
            online: true,
            lastSeenAt: now.toISOString(),
            metrics: payload.metrics,
            clis: Array.isArray(payload.clis) ? payload.clis : undefined,
          }),
        );
        return;
      }

      case 'host.event': {
        const env = (frame.payload ?? {}) as Partial<SequencedEventEnvelope>;
        const seq = Number(env.seq ?? frame.seq ?? 0);
        if (!Number.isFinite(seq) || seq <= 0) {
          return;
        }

        // Idempotent insert keyed on (host_id, seq) prevents duplicates on replay
        await this.db
          .insert(hostEvents)
          .values({
            id: `hev_${crypto.randomUUID().replace(/-/g, '')}`,
            hostId,
            seq,
            sessionId: env.sessionId ?? null,
            taskId: env.taskId ?? null,
            eventType: env.eventType ?? 'status',
            payloadJson: env.payload ?? {},
          })
          .onConflictDoNothing({ target: [hostEvents.hostId, hostEvents.seq] });

        const [h] = await this.db.select().from(hosts).where(eq(hosts.id, hostId)).limit(1);
        const nextAck = Math.max(Number(h?.lastAckSeq ?? 0), seq);
        await this.db
          .update(hosts)
          .set({ lastAckSeq: nextAck, lastSeenAt: new Date(), online: true })
          .where(eq(hosts.id, hostId));

        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(createWSFrame<AckFrame>('cloud.ack', { ackSeq: nextAck }, { ackSeq: nextAck })));
        }

        this.broadcastToClients(frame);
        return;
      }

      default: {
        if (this.onHostFrame) {
          await this.onHostFrame(hostId, frame);
        }
      }
    }
  }

  private async handleClientMessage(client: ClientConnection, raw: string): Promise<void> {
    let frame: WSFrame;
    try {
      frame = JSON.parse(raw) as WSFrame;
    } catch {
      return;
    }
    if (this.onClientFrame) {
      await this.onClientFrame(client, frame);
    }
  }
}
