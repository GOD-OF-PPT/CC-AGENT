import type { WSFrame } from '@cc-agent/protocol';

type FrameListener = (frame: WSFrame) => void;
type StatusListener = (connected: boolean) => void;

export class CloudWSClient {
  private ws: WebSocket | null = null;
  private closed = false;
  private attempt = 0;
  private reconnectTimer: number | null = null;
  private readonly frameListeners = new Set<FrameListener>();
  private readonly statusListeners = new Set<StatusListener>();

  connect(): void {
    this.closed = false;
    this.openSocket();
  }

  disconnect(): void {
    this.closed = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.emitStatus(false);
  }

  onFrame(listener: FrameListener): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  onStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  send(frame: WSFrame): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  private emitStatus(connected: boolean): void {
    for (const listener of this.statusListeners) {
      listener(connected);
    }
  }

  private openSocket(): void {
    if (this.closed) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws/client`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      this.attempt = 0;
      this.emitStatus(true);
    };

    ws.onmessage = (ev) => {
      try {
        const frame = JSON.parse(String(ev.data)) as WSFrame;
        for (const listener of this.frameListeners) {
          listener(frame);
        }
      } catch {
        // ignore malformed frames
      }
    };

    ws.onclose = () => {
      if (this.ws === ws) {
        this.ws = null;
      }
      this.emitStatus(false);
      if (!this.closed) {
        const delay = Math.min(1000 * 2 ** this.attempt, 15_000);
        this.attempt++;
        this.reconnectTimer = window.setTimeout(() => this.openSocket(), delay);
      }
    };
  }
}
