import {
  createWSFrame,
  type PtyCloseCommand,
  type PtyInputCommand,
  type PtyOpenCommand,
  type PtyOutputEvent,
  type PtyResizeCommand,
  type WSFrame,
} from '@cc-agent/protocol';
import { recordAudit } from '../audit/service.js';
import type { AppDb } from '../db/index.js';
import type { ClientConnection, HostHub } from '../hosts/hub.js';

interface PtyRouteEntry {
  clientId: string;
  hostId: string;
  username: string;
}

export class PtyRelay {
  private readonly db: AppDb;
  private readonly hub: HostHub;
  private readonly routes = new Map<string, PtyRouteEntry>();

  constructor(db: AppDb, hub: HostHub) {
    this.db = db;
    this.hub = hub;
  }

  attach(): void {
    this.hub.setClientFrameHandler((client, frame) => this.handleClientFrame(client, frame));
    this.hub.setHostFrameHandler((hostId, frame) => this.handleHostFrame(hostId, frame));
    if (typeof this.hub.onHostOffline === 'function') {
      this.hub.onHostOffline((hostId) => this.handleHostOffline(hostId));
    }
  }

  private handleHostOffline(hostId: string): void {
    for (const [ptyId, entry] of Array.from(this.routes.entries())) {
      if (entry.hostId !== hostId) continue;
      this.routes.delete(ptyId);
      const closedFrame = createWSFrame<PtyOutputEvent>('pty.output', {
        ptyId,
        hostId,
        closed: true,
        error: 'Target host disconnected',
      });
      const sent = this.hub.sendToClient(entry.clientId, closedFrame);
      if (!sent) {
        this.hub.broadcastToClients(closedFrame);
      }
    }
  }

  private async handleClientFrame(client: ClientConnection, frame: WSFrame): Promise<void> {
    switch (frame.type) {
      case 'pty.open': {
        const payload = (frame.payload ?? {}) as Partial<PtyOpenCommand>;
        const ptyId = payload.ptyId?.trim();
        const hostId = payload.hostId?.trim();
        if (!ptyId || !hostId) {
          this.hub.sendToClient(
            client.id,
            createWSFrame('error', { message: 'pty.open requires ptyId and hostId' }),
          );
          return;
        }

        if (!this.hub.isHostOnline(hostId)) {
          this.hub.sendToClient(
            client.id,
            createWSFrame<PtyOutputEvent>('pty.output', {
              ptyId,
              hostId,
              closed: true,
              error: 'Target host is offline',
            }),
          );
          return;
        }

        this.routes.set(ptyId, {
          clientId: client.id,
          hostId,
          username: client.username,
        });

        const sent = this.hub.sendToHost(hostId, frame);
        if (!sent) {
          this.routes.delete(ptyId);
          this.hub.sendToClient(
            client.id,
            createWSFrame<PtyOutputEvent>('pty.output', {
              ptyId,
              hostId,
              closed: true,
              error: 'Target host is offline',
            }),
          );
          return;
        }

        await recordAudit(this.db, {
          actor: client.username,
          action: 'pty.opened',
          targetType: 'host',
          targetId: hostId,
          detail: { ptyId, cwd: payload.cwd ?? null, cols: payload.cols ?? 80, rows: payload.rows ?? 24 },
          ip: client.ip,
          userAgent: client.userAgent,
        }).catch((err) => {
          console.error(`[cc-cloud] pty.opened audit failed (ptyId=${ptyId}):`, err);
        });
        return;
      }

      case 'pty.input': {
        const payload = (frame.payload ?? {}) as Partial<PtyInputCommand>;
        const entry = payload.ptyId ? this.routes.get(payload.ptyId) : undefined;
        const targetHostId = entry?.hostId ?? payload.hostId;
        if (targetHostId) {
          this.hub.sendToHost(targetHostId, frame);
        }
        return;
      }

      case 'pty.resize': {
        const payload = (frame.payload ?? {}) as Partial<PtyResizeCommand>;
        const entry = payload.ptyId ? this.routes.get(payload.ptyId) : undefined;
        const targetHostId = entry?.hostId ?? payload.hostId;
        if (targetHostId) {
          this.hub.sendToHost(targetHostId, frame);
        }
        return;
      }

      case 'pty.close': {
        const payload = (frame.payload ?? {}) as Partial<PtyCloseCommand>;
        const ptyId = payload.ptyId;
        const entry = ptyId ? this.routes.get(ptyId) : undefined;
        const targetHostId = entry?.hostId ?? payload.hostId;
        if (ptyId) {
          this.routes.delete(ptyId);
        }
        if (targetHostId) {
          this.hub.sendToHost(targetHostId, frame);
          await recordAudit(this.db, {
            actor: client.username,
            action: 'pty.closed',
            targetType: 'host',
            targetId: targetHostId,
            detail: { ptyId: ptyId ?? null },
            ip: client.ip,
            userAgent: client.userAgent,
          }).catch((err) => {
            console.error(`[cc-cloud] pty.closed audit failed (ptyId=${ptyId ?? 'unknown'}):`, err);
          });
        }
        return;
      }

      default:
        return;
    }
  }

  private async handleHostFrame(hostId: string, frame: WSFrame): Promise<void> {
    if (frame.type !== 'pty.output') return;
    const payload = (frame.payload ?? {}) as Partial<PtyOutputEvent>;
    const ptyId = payload.ptyId;
    const entry = ptyId ? this.routes.get(ptyId) : undefined;

    if (entry) {
      if (entry.hostId !== hostId) {
        // Strict cross-host isolation: ignore spoofed pty.output from a different host
        return;
      }
      const sent = this.hub.sendToClient(entry.clientId, frame);
      if (!sent) {
        this.hub.broadcastToClients(frame);
      }
      if (payload.closed && ptyId) {
        this.routes.delete(ptyId);
      }
      return;
    }

    // Fallback broadcast if client reconnected with a new clientId
    if (payload.hostId === hostId || !payload.hostId) {
      this.hub.broadcastToClients(frame);
    }
  }
}
