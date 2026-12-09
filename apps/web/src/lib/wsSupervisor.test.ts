// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WsSupervisor,
  clearThreadDraft,
  loadThreadDraft,
  saveThreadDraft,
} from './wsSupervisor';

class FakeWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(public readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  receive(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
}

describe('WsSupervisor foreground recovery & draft protection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('probes on notifyForeground(), resolves RTT on cloud.ack, and reaps half-open socket within 8s', () => {
    const sup = new WsSupervisor({
      url: 'ws://localhost/ws/client',
      probeTimeoutMs: 8_000,
      keepaliveIntervalMs: 0,
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });

    sup.connect();
    expect(FakeWebSocket.instances).toHaveLength(1);
    const sock1 = FakeWebSocket.instances[0];
    sock1.open();
    expect(sup.getSnapshot().phase).toBe('connected');

    // Foreground probe succeeds with cloud.ack
    sup.notifyForeground();
    expect(sup.getSnapshot().phase).toBe('probing');
    expect(sock1.sent).toHaveLength(1);
    const probe1 = JSON.parse(sock1.sent[0]) as { type: string; id: string };
    expect(probe1.type).toBe('client.subscribe');

    vi.advanceTimersByTime(35);
    sock1.receive({ type: 'cloud.ack', id: probe1.id, ts: new Date().toISOString() });
    expect(sup.getSnapshot().phase).toBe('connected');
    expect(sup.getSnapshot().rttMs).toBeGreaterThanOrEqual(1);

    // Next foreground probe hits half-open blackhole -> reaped after 8s and immediately opens sock2
    sup.notifyForeground();
    expect(sup.getSnapshot().phase).toBe('probing');
    vi.advanceTimersByTime(8_001);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(sock1.readyState).toBe(FakeWebSocket.CLOSED);

    const sock2 = FakeWebSocket.instances[1];
    sock2.open();
    expect(sup.getSnapshot().phase).toBe('connected');
    sup.disconnect();
  });

  it('un-parks a backed-off reconnecting client immediately on notifyForeground()', () => {
    const sup = new WsSupervisor({
      url: 'ws://localhost/ws/client',
      keepaliveIntervalMs: 0,
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });

    sup.connect();
    FakeWebSocket.instances[0].close(); // enters reconnecting backoff
    expect(sup.getSnapshot().phase).toBe('reconnecting');
    expect(FakeWebSocket.instances).toHaveLength(1);

    // Foreground wakeup resets backoff and dials immediately without waiting for timer
    sup.notifyForeground();
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.instances[1].open();
    expect(sup.getSnapshot().phase).toBe('connected');
    sup.disconnect();
  });

  it('persists and clears per-thread offline drafts in localStorage', () => {
    saveThreadDraft('task:t-1', '保留这条未发送指令');
    expect(loadThreadDraft('task:t-1')).toBe('保留这条未发送指令');
    clearThreadDraft('task:t-1');
    expect(loadThreadDraft('task:t-1')).toBe('');
  });

  it('runs periodic keepalive silently without leaving connected phase or setting degraded', () => {
    const phases: string[] = [];
    const sup = new WsSupervisor({
      url: 'ws://localhost/ws/client',
      keepaliveIntervalMs: 30_000,
      probeTimeoutMs: 8_000,
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });
    sup.onPhaseChange((s) => phases.push(s.phase));

    sup.connect();
    const sock = FakeWebSocket.instances[0];
    sock.open();
    phases.length = 0;

    vi.advanceTimersByTime(30_000);
    expect(sock.sent).toHaveLength(1);
    expect(sup.getSnapshot().phase).toBe('connected');
    expect(sup.getSnapshot().degraded).toBe(false);
    expect(phases).not.toContain('probing');

    const probe = JSON.parse(sock.sent[0]) as { id: string };
    vi.advanceTimersByTime(42);
    sock.receive({ type: 'cloud.ack', id: probe.id, ts: new Date().toISOString() });
    expect(sup.getSnapshot().phase).toBe('connected');
    expect(sup.getSnapshot().degraded).toBe(false);
    expect(sup.getSnapshot().rttMs).toBeGreaterThanOrEqual(40);
    sup.disconnect();
  });

  it('suppresses degraded UI state during brief reconnects and raises it only after grace window', () => {
    const sup = new WsSupervisor({
      url: 'ws://localhost/ws/client',
      keepaliveIntervalMs: 0,
      degradedGraceMs: 4_000,
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });

    sup.connect();
    FakeWebSocket.instances[0].open();
    expect(sup.getSnapshot().degraded).toBe(false);

    // Brief drop heals on fast first retry (~300-450ms) -> never degrades UI
    FakeWebSocket.instances[0].close();
    expect(sup.getSnapshot().phase).toBe('reconnecting');
    expect(sup.getSnapshot().degraded).toBe(false);

    vi.advanceTimersByTime(500);
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.instances[1].open();
    expect(sup.getSnapshot().phase).toBe('connected');
    expect(sup.getSnapshot().degraded).toBe(false);

    // Sustained outage > 4s -> marks degraded, then clears immediately once reconnected
    FakeWebSocket.instances[1].close();
    vi.advanceTimersByTime(3_900);
    expect(sup.getSnapshot().degraded).toBe(false);

    vi.advanceTimersByTime(200);
    expect(sup.getSnapshot().degraded).toBe(true);

    const latest = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    latest.open();
    expect(sup.getSnapshot().phase).toBe('connected');
    expect(sup.getSnapshot().degraded).toBe(false);
    sup.disconnect();
  });
});
