import {
  createWSFrame,
  type CommandOutputDeltaPayload,
  type CommandOutputSubscribePayload,
  type WSFrame,
} from '@cc-agent/protocol';

export type WsConnectionPhase = 'connecting' | 'connected' | 'probing' | 'reconnecting' | 'offline';

export interface WsPhaseSnapshot {
  connected: boolean;
  phase: WsConnectionPhase;
  rttMs: number | null;
  attempt: number;
  /** True only after continuous disconnect exceeds degradedGraceMs (or max backoff offline). */
  degraded: boolean;
  nextRetryAt?: number | null;
  lastCloseCode?: number | null;
}

export type WsProbeResult = 'started' | 'already_probing' | 'disconnected';

type FrameListener = (frame: WSFrame) => void;
type StatusListener = (connected: boolean) => void;
type PhaseListener = (snapshot: WsPhaseSnapshot) => void;

export interface WsSupervisorOptions {
  probeTimeoutMs?: number;
  connectTimeoutMs?: number;
  keepaliveIntervalMs?: number;
  maxBackoffMs?: number;
  degradedGraceMs?: number;
  url?: string;
  WebSocketCtor?: typeof WebSocket;
}

const DRAFT_PREFIX = 'cc_draft_v3:';

export function saveThreadDraft(threadKey: string, text: string): boolean {
  if (!threadKey) return true;
  try {
    if (!text) {
      localStorage.removeItem(`${DRAFT_PREFIX}${threadKey}`);
    } else {
      localStorage.setItem(`${DRAFT_PREFIX}${threadKey}`, text);
    }
    return true;
  } catch {
    return false;
  }
}

export function loadThreadDraft(threadKey: string): string {
  if (!threadKey) return '';
  try {
    return localStorage.getItem(`${DRAFT_PREFIX}${threadKey}`) ?? '';
  } catch {
    return '';
  }
}

export function clearThreadDraft(threadKey: string): void {
  if (!threadKey) return;
  try {
    localStorage.removeItem(`${DRAFT_PREFIX}${threadKey}`);
  } catch {
    // ignore
  }
}

/**
 * Single transport retry & foreground self-healing owner for Web/PWA.
 * - Never parks permanently: `notifyForeground()` resets backoff and probes half-open links (<= 8s).
 * - Never tears down on thread switches or HTTP token errors.
 */
export class WsSupervisor {
  private ws: WebSocket | null = null;
  private closed = true;
  private phase: WsConnectionPhase = 'offline';
  private rttMs: number | null = null;
  private attempt = 0;
  private degraded = false;
  private nextRetryAt: number | null = null;
  private lastCloseCode: number | null = null;
  private connectStartedAt = 0;

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private degradedTimer: ReturnType<typeof setTimeout> | null = null;
  private activeProbeId: string | null = null;
  private activeProbeStartedAt = 0;
  private listenersBound = false;

  private readonly probeTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly keepaliveIntervalMs: number;
  private readonly maxBackoffMs: number;
  private readonly degradedGraceMs: number;
  private readonly customUrl?: string;
  private readonly WebSocketCtor: typeof WebSocket;

  private readonly frameListeners = new Set<FrameListener>();
  private readonly statusListeners = new Set<StatusListener>();
  private readonly phaseListeners = new Set<PhaseListener>();
  private readonly cmdOutputSubs = new Map<
    string,
    {
      taskId: string;
      callId: string;
      listeners: Set<(delta: CommandOutputDeltaPayload) => void>;
    }
  >();

  private readonly onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      this.notifyForeground();
    }
  };

  private readonly onWindowOnline = () => {
    this.notifyForeground();
  };

  private readonly onWindowOffline = () => {
    if (!this.closed && this.phase === 'connected') {
      // Probe instead of blindly assuming OS offline flag is accurate (especially on loopback)
      this.probeNow();
    }
  };

  private readonly onPageShow = (ev: PageTransitionEvent) => {
    if (ev.persisted) {
      this.notifyForeground();
    }
  };

  constructor(opts: WsSupervisorOptions = {}) {
    this.probeTimeoutMs = opts.probeTimeoutMs ?? 8_000;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 12_000;
    this.keepaliveIntervalMs = opts.keepaliveIntervalMs ?? 30_000;
    this.maxBackoffMs = opts.maxBackoffMs ?? 15_000;
    this.degradedGraceMs = opts.degradedGraceMs ?? 4_000;
    this.customUrl = opts.url;
    this.WebSocketCtor = opts.WebSocketCtor ?? WebSocket;
  }

  getSnapshot(): WsPhaseSnapshot {
    return {
      connected: this.phase === 'connected' || this.phase === 'probing',
      phase: this.phase,
      rttMs: this.rttMs,
      attempt: this.attempt,
      degraded: this.degraded,
      nextRetryAt: this.nextRetryAt,
      lastCloseCode: this.lastCloseCode,
    };
  }

  connect(): void {
    this.closed = false;
    this.bindBrowserEvents();
    this.startKeepalive();
    this.openSocket();
  }

  disconnect(): void {
    this.closed = true;
    this.unbindBrowserEvents();
    this.clearTimers();
    const sock = this.ws;
    this.ws = null;
    if (sock) {
      try {
        sock.close();
      } catch {
        // ignore
      }
    }
    this.setPhase('offline');
  }

  /**
   * Called on foreground resume (`visibilitychange`), `online`, or manual user retry.
   * - If connected: immediately probes half-open TCP link (reaps in <= 8s).
   * - If reconnecting/offline: resets backoff attempts and reconnects right away.
   */
  notifyForeground(): void {
    if (this.closed) return;
    if (this.phase === 'connected' && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.probeNow();
      return;
    }
    if (this.phase === 'reconnecting' || this.phase === 'offline') {
      this.clearReconnectTimer();
      this.attempt = 0;
      this.openSocket();
      return;
    }
    if (
      this.phase === 'connecting' &&
      this.connectStartedAt > 0 &&
      Date.now() - this.connectStartedAt >= 5_000
    ) {
      this.reapAndReconnect();
    }
  }

  /**
   * Immediately sends a round-trip liveness probe over the open socket.
   * Returns rich status so callers can distinguish fresh probes from deduped/offline calls.
   */
  probeWithResult(opts?: { silent?: boolean }): WsProbeResult {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return 'disconnected';
    }
    if (this.activeProbeId) {
      return 'already_probing';
    }

    const probeId = `probe_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    this.activeProbeId = probeId;
    this.activeProbeStartedAt = Date.now();
    if (!opts?.silent) {
      this.setPhase('probing');
    }

    const sent = this.send(createWSFrame('client.subscribe', { probe: true }, { id: probeId }));
    if (!sent) {
      this.clearProbeState();
      this.reapAndReconnect();
      return 'disconnected';
    }

    this.probeTimer = setTimeout(() => {
      if (this.activeProbeId === probeId) {
        this.clearProbeState();
        this.reapAndReconnect();
      }
    }, this.probeTimeoutMs);

    return 'started';
  }

  /**
   * Backward-compatible boolean probe API.
   */
  probeNow(opts?: { silent?: boolean }): boolean {
    return this.probeWithResult(opts) !== 'disconnected';
  }

  /**
   * User-triggered hard recovery: drops any wedged socket, resets backoff, reconnects immediately.
   */
  forceReconnect(): void {
    if (this.closed) {
      this.connect();
      return;
    }
    this.clearProbeState();
    this.clearReconnectTimer();
    this.attempt = 0;
    const old = this.ws;
    this.ws = null;
    if (old) {
      try {
        old.close();
      } catch {
        // ignore
      }
    }
    this.openSocket();
  }

  onFrame(listener: FrameListener): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  onStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    listener(this.getSnapshot().connected);
    return () => this.statusListeners.delete(listener);
  }

  onPhaseChange(listener: PhaseListener): () => void {
    this.phaseListeners.add(listener);
    listener(this.getSnapshot());
    return () => this.phaseListeners.delete(listener);
  }

  /**
   * Subscribes to ephemeral 100ms-coalesced side-channel stdout/stderr deltas
   * for a specific running tool row. Auto-resubscribes across WS reconnects.
   */
  subscribeCommandOutput(
    taskId: string,
    callId: string,
    listener: (delta: CommandOutputDeltaPayload) => void,
  ): () => void {
    const key = `${taskId}::${callId}`;
    let entry = this.cmdOutputSubs.get(key);
    const isFirst = !entry;
    if (!entry) {
      entry = { taskId, callId, listeners: new Set() };
      this.cmdOutputSubs.set(key, entry);
    }
    entry.listeners.add(listener);

    if (isFirst) {
      this.send(
        createWSFrame<CommandOutputSubscribePayload>('command.output.subscribe', {
          taskId,
          callId,
        }),
      );
    }

    return () => {
      const cur = this.cmdOutputSubs.get(key);
      if (!cur) return;
      cur.listeners.delete(listener);
      if (cur.listeners.size === 0) {
        this.cmdOutputSubs.delete(key);
        this.send(
          createWSFrame<CommandOutputSubscribePayload>('command.output.unsubscribe', {
            taskId,
            callId,
          }),
        );
      }
    };
  }

  send(frame: WSFrame): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      this.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private resolveUrl(): string {
    if (this.customUrl) return this.customUrl;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/ws/client`;
  }

  private openSocket(): void {
    if (this.closed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    this.clearReconnectTimer();
    this.clearConnectTimer();
    this.nextRetryAt = null;
    this.connectStartedAt = Date.now();
    this.setPhase(this.attempt === 0 ? 'connecting' : 'reconnecting');

    let ws: WebSocket;
    try {
      ws = new this.WebSocketCtor(this.resolveUrl());
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    if (this.connectTimeoutMs > 0) {
      this.connectTimer = setTimeout(() => {
        if (this.ws === ws && ws.readyState === WebSocket.CONNECTING) {
          this.ws = null;
          try {
            ws.close();
          } catch {
            // ignore
          }
          this.scheduleReconnect();
        }
      }, this.connectTimeoutMs);
    }

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.clearConnectTimer();
      this.connectStartedAt = 0;
      this.attempt = 0;
      this.lastCloseCode = null;
      this.nextRetryAt = null;
      this.clearProbeState();
      this.setPhase('connected');
      for (const sub of this.cmdOutputSubs.values()) {
        this.send(
          createWSFrame<CommandOutputSubscribePayload>('command.output.subscribe', {
            taskId: sub.taskId,
            callId: sub.callId,
          }),
        );
      }
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      let frame: WSFrame;
      try {
        frame = JSON.parse(String(ev.data)) as WSFrame;
      } catch {
        return;
      }

      if (frame.type === 'cloud.ack' && this.activeProbeId && frame.id === this.activeProbeId) {
        const prevRtt = this.rttMs;
        const wasProbing = this.phase === 'probing';
        this.rttMs = Math.max(1, Date.now() - this.activeProbeStartedAt);
        this.clearProbeState();
        if (wasProbing) {
          this.setPhase('connected');
        } else if (prevRtt !== this.rttMs) {
          this.emitPhaseSnapshot();
        }
        return;
      }

      if (frame.type === 'command.output.delta' && frame.payload && typeof frame.payload === 'object') {
        const delta = frame.payload as CommandOutputDeltaPayload;
        if (delta.taskId && delta.callId) {
          const entry = this.cmdOutputSubs.get(`${delta.taskId}::${delta.callId}`);
          if (entry) {
            for (const listener of entry.listeners) {
              try {
                listener(delta);
              } catch (err) {
                console.error('[WsSupervisor] command.output listener error:', err);
              }
            }
          }
        }
      }

      for (const listener of this.frameListeners) {
        try {
          listener(frame);
        } catch (err) {
          console.error('[WsSupervisor] frame listener error:', err);
        }
      }
    };

    ws.onerror = () => {
      // Let onclose drive single-owner backoff
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.clearConnectTimer();
      this.connectStartedAt = 0;
      this.ws = null;
      this.lastCloseCode = typeof ev?.code === 'number' ? ev.code : null;
      this.clearProbeState();
      if (this.closed) {
        this.setPhase('offline');
        return;
      }
      this.scheduleReconnect();
    };
  }

  private reapAndReconnect(): void {
    this.clearConnectTimer();
    const stale = this.ws;
    this.ws = null;
    if (stale) {
      try {
        stale.close();
      } catch {
        // ignore
      }
    }
    if (this.closed) return;
    this.attempt = 0;
    this.openSocket();
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    const baseDelay =
      this.attempt === 0 ? 300 : Math.min(1000 * 2 ** this.attempt, this.maxBackoffMs);
    const jitter = Math.floor(Math.random() * (this.attempt === 0 ? 150 : 250));
    const delayMs = baseDelay + jitter;
    this.attempt++;
    this.nextRetryAt = Date.now() + delayMs;
    this.setPhase(this.attempt >= 5 ? 'offline' : 'reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.nextRetryAt = null;
      this.openSocket();
    }, delayMs);
  }

  private startKeepalive(): void {
    if (this.keepaliveTimer !== null || this.keepaliveIntervalMs <= 0) return;
    this.keepaliveTimer = setInterval(() => {
      if (this.closed) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (this.phase === 'connected') {
        this.probeNow({ silent: true });
      }
    }, this.keepaliveIntervalMs);
  }

  private clearProbeState(): void {
    this.activeProbeId = null;
    this.activeProbeStartedAt = 0;
    if (this.probeTimer !== null) {
      clearTimeout(this.probeTimer);
      this.probeTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private startDegradedTimer(): void {
    if (this.closed || this.degraded || this.degradedTimer !== null) return;
    if (this.degradedGraceMs <= 0) {
      this.degraded = true;
      return;
    }
    this.degradedTimer = setTimeout(() => {
      this.degradedTimer = null;
      if (this.closed) return;
      if (this.phase === 'connecting' || this.phase === 'reconnecting' || this.phase === 'offline') {
        this.degraded = true;
        this.emitPhaseSnapshot();
      }
    }, this.degradedGraceMs);
  }

  private clearDegradedTimer(): void {
    if (this.degradedTimer !== null) {
      clearTimeout(this.degradedTimer);
      this.degradedTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearProbeState();
    this.clearReconnectTimer();
    this.clearConnectTimer();
    this.clearDegradedTimer();
    if (this.keepaliveTimer !== null) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private emitPhaseSnapshot(): void {
    const snap = this.getSnapshot();
    for (const listener of this.phaseListeners) {
      try {
        listener(snap);
      } catch (err) {
        console.error('[WsSupervisor] phase listener error:', err);
      }
    }
  }

  private setPhase(next: WsConnectionPhase): void {
    const prevConnected = this.phase === 'connected' || this.phase === 'probing';
    const nextConnected = next === 'connected' || next === 'probing';
    this.phase = next;

    if (next === 'connected') {
      this.clearDegradedTimer();
      this.degraded = false;
    } else if (next === 'connecting' || next === 'reconnecting') {
      if (!this.closed) {
        this.startDegradedTimer();
      }
    } else if (next === 'offline') {
      this.clearDegradedTimer();
      this.degraded = !this.closed;
    }

    this.emitPhaseSnapshot();
    if (prevConnected !== nextConnected) {
      for (const listener of this.statusListeners) {
        try {
          listener(nextConnected);
        } catch (err) {
          console.error('[WsSupervisor] status listener error:', err);
        }
      }
    }
  }

  private bindBrowserEvents(): void {
    if (this.listenersBound) return;
    this.listenersBound = true;
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.onWindowOnline);
      window.addEventListener('offline', this.onWindowOffline);
      window.addEventListener('pageshow', this.onPageShow);
    }
  }

  private unbindBrowserEvents(): void {
    if (!this.listenersBound) return;
    this.listenersBound = false;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.onWindowOnline);
      window.removeEventListener('offline', this.onWindowOffline);
      window.removeEventListener('pageshow', this.onPageShow);
    }
  }
}
