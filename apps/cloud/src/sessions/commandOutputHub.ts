import {
  createWSFrame,
  type CommandOutputDeltaPayload,
  type CommandOutputSubscribePayload,
  type WSFrame,
} from '@cc-agent/protocol';
import { redactSecrets } from '../external/transcript.js';
import type { ClientConnection, HostHub } from '../hosts/hub.js';

export const COMMAND_OUTPUT_RING_MAX_BYTES = 32_768; // 32 KiB tail buffer per active tool call
export const COMMAND_OUTPUT_COALESCE_MS = 100;
const MAX_ACTIVE_BUFFERS = 256;
const BUFFER_TTL_MS = 10 * 60 * 1000;

interface StreamBufferEntry {
  taskId: string;
  sessionId: string;
  callId: string;
  hostId: string;
  stream: string;
  ringTail: string;
  pendingChunk: string;
  pendingEof: boolean;
  timer: NodeJS.Timeout | null;
  updatedAt: number;
}

function makeKey(taskId: string, callId: string): string {
  return `${taskId}::${callId}`;
}

function trimTailBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text;
  let start = buf.byteLength - maxBytes;
  while (start < buf.byteLength && (buf[start] & 0xc0) === 0x80) {
    start++;
  }
  return buf.subarray(start).toString('utf8');
}

/**
 * Ephemeral 100ms-coalesced side-channel hub for live command stdout/stderr deltas.
 * Bypasses `host_events` PostgreSQL writes completely and delivers chunks ONLY to
 * Web clients that explicitly expanded & subscribed to a running tool row.
 */
export class CommandOutputHub {
  private readonly hub: HostHub;
  private readonly buffers = new Map<string, StreamBufferEntry>();
  private readonly clientSubs = new Map<string, Set<string>>();

  constructor(hub: HostHub) {
    this.hub = hub;
    this.hub.setHostFrameHandler((hostId, frame) => {
      if (frame.type === 'command.output.delta') {
        this.handleHostDelta(hostId, frame);
      }
    });
    this.hub.setClientFrameHandler((client, frame) => {
      if (frame.type === 'command.output.subscribe') {
        this.handleClientSubscribe(client, frame);
      } else if (frame.type === 'command.output.unsubscribe') {
        this.handleClientUnsubscribe(client, frame);
      }
    });
  }

  private evictIfNeeded(): void {
    const now = Date.now();
    for (const [k, entry] of this.buffers.entries()) {
      if (!entry.timer && now - entry.updatedAt > BUFFER_TTL_MS) {
        this.buffers.delete(k);
      }
    }
    if (this.buffers.size <= MAX_ACTIVE_BUFFERS) return;
    const oldest = Array.from(this.buffers.entries()).sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    for (const [k, entry] of oldest) {
      if (this.buffers.size <= MAX_ACTIVE_BUFFERS) break;
      if (entry.timer) clearTimeout(entry.timer);
      this.buffers.delete(k);
    }
  }

  private handleHostDelta(hostId: string, frame: WSFrame): void {
    const payload = (frame.payload ?? {}) as Partial<CommandOutputDeltaPayload>;
    if (!payload.taskId || !payload.callId) return;
    const sessionId = payload.sessionId ?? '';
    const stream = payload.stream || 'stdout';
    const cleanChunk = typeof payload.chunk === 'string' && payload.chunk.length > 0
      ? redactSecrets(payload.chunk)
      : '';
    const isEof = Boolean(payload.eof);
    if (!cleanChunk && !isEof) return;

    const key = makeKey(payload.taskId, payload.callId);
    let entry = this.buffers.get(key);
    if (!entry) {
      this.evictIfNeeded();
      entry = {
        taskId: payload.taskId,
        sessionId,
        callId: payload.callId,
        hostId,
        stream,
        ringTail: '',
        pendingChunk: '',
        pendingEof: false,
        timer: null,
        updatedAt: Date.now(),
      };
      this.buffers.set(key, entry);
    }

    entry.updatedAt = Date.now();
    if (sessionId) entry.sessionId = sessionId;
    if (stream) entry.stream = stream;
    if (cleanChunk) {
      entry.ringTail = trimTailBytes(entry.ringTail + cleanChunk, COMMAND_OUTPUT_RING_MAX_BYTES);
      entry.pendingChunk = trimTailBytes(entry.pendingChunk + cleanChunk, COMMAND_OUTPUT_RING_MAX_BYTES);
    }
    if (isEof) {
      entry.pendingEof = true;
    }

    if (isEof) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      this.flushEntry(key);
      return;
    }

    if (!entry.timer) {
      entry.timer = setTimeout(() => {
        entry!.timer = null;
        this.flushEntry(key);
      }, COMMAND_OUTPUT_COALESCE_MS);
    }
  }

  private flushEntry(key: string): void {
    const entry = this.buffers.get(key);
    if (!entry) return;
    const chunk = entry.pendingChunk;
    const eof = entry.pendingEof;
    entry.pendingChunk = '';
    entry.pendingEof = false;
    if (!chunk && !eof) return;

    const frame = createWSFrame<CommandOutputDeltaPayload>('command.output.delta', {
      hostId: entry.hostId,
      taskId: entry.taskId,
      sessionId: entry.sessionId,
      callId: entry.callId,
      stream: entry.stream,
      chunk,
      ...(eof ? { eof: true } : {}),
    });

    const wildcardKey = makeKey(entry.taskId, '*');
    const deadClients: string[] = [];

    for (const [clientId, subs] of this.clientSubs.entries()) {
      if (!subs.has(key) && !subs.has(wildcardKey)) continue;
      const sent = this.hub.sendToClient(clientId, frame);
      if (!sent) {
        deadClients.push(clientId);
      }
    }
    for (const dead of deadClients) {
      this.clientSubs.delete(dead);
    }
  }

  private handleClientSubscribe(client: ClientConnection, frame: WSFrame): void {
    const payload = (frame.payload ?? {}) as Partial<CommandOutputSubscribePayload>;
    if (!payload.taskId) return;
    const subKey = payload.callId ? makeKey(payload.taskId, payload.callId) : makeKey(payload.taskId, '*');
    let subs = this.clientSubs.get(client.id);
    if (!subs) {
      subs = new Set();
      this.clientSubs.set(client.id, subs);
    }
    subs.add(subKey);

    // Deliver buffered tail replay immediately so late-expanding rows catch up
    if (payload.callId) {
      const entry = this.buffers.get(subKey);
      if (entry && entry.ringTail) {
        this.hub.sendToClient(
          client.id,
          createWSFrame<CommandOutputDeltaPayload>('command.output.delta', {
            hostId: entry.hostId,
            taskId: entry.taskId,
            sessionId: entry.sessionId,
            callId: entry.callId,
            stream: entry.stream,
            chunk: entry.ringTail,
            replay: true,
          }),
        );
      }
    } else {
      for (const entry of this.buffers.values()) {
        if (entry.taskId === payload.taskId && entry.ringTail) {
          this.hub.sendToClient(
            client.id,
            createWSFrame<CommandOutputDeltaPayload>('command.output.delta', {
              hostId: entry.hostId,
              taskId: entry.taskId,
              sessionId: entry.sessionId,
              callId: entry.callId,
              stream: entry.stream,
              chunk: entry.ringTail,
              replay: true,
            }),
          );
        }
      }
    }
  }

  private handleClientUnsubscribe(client: ClientConnection, frame: WSFrame): void {
    const payload = (frame.payload ?? {}) as Partial<CommandOutputSubscribePayload>;
    if (!payload.taskId) return;
    const subs = this.clientSubs.get(client.id);
    if (!subs) return;
    const subKey = payload.callId ? makeKey(payload.taskId, payload.callId) : makeKey(payload.taskId, '*');
    subs.delete(subKey);
    if (subs.size === 0) {
      this.clientSubs.delete(client.id);
    }
  }

  close(): void {
    for (const entry of this.buffers.values()) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
    }
    this.buffers.clear();
    this.clientSubs.clear();
  }
}
