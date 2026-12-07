import { createWSFrame, type PtyOutputEvent } from '@cc-agent/protocol';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { HostItem } from '../../lib/api';
import type { CloudWSClient } from '../../lib/ws';
import { Badge, Banner, Button, StatusDot } from '../../components/ui/primitives';

interface TerminalViewProps {
  ws: CloudWSClient | null;
  hosts: HostItem[];
  selectedHostId: string | null;
  theme: 'dark' | 'light';
  onSelectHost: (hostId: string) => void;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

const MOBILE_KEYS: ReadonlyArray<{ label: string; seq: string }> = [
  { label: 'Esc', seq: '\x1b' },
  { label: 'Tab', seq: '\t' },
  { label: 'Ctrl+C', seq: '\x03' },
  { label: 'Ctrl+D', seq: '\x04' },
  { label: '↑', seq: '\x1b[A' },
  { label: '↓', seq: '\x1b[B' },
  { label: '←', seq: '\x1b[D' },
  { label: '→', seq: '\x1b[C' },
  { label: 'Enter', seq: '\r' },
];

export function TerminalView({
  ws,
  hosts,
  selectedHostId,
  theme,
  onSelectHost,
}: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const activePtyIdRef = useRef<string | null>(null);
  const [ptyState, setPtyState] = useState<'idle' | 'open' | 'closed'>('idle');
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);

  const activeHosts = hosts.filter((h) => !h.revokedAt);
  const targetHost = activeHosts.find((h) => h.id === selectedHostId) ?? activeHosts[0] ?? null;

  const sendInputText = useCallback(
    (text: string) => {
      if (!ws || !targetHost || !activePtyIdRef.current) return;
      const bytes = new TextEncoder().encode(text);
      ws.send(
        createWSFrame('pty.input', {
          ptyId: activePtyIdRef.current,
          hostId: targetHost.id,
          dataBase64: bytesToBase64(bytes),
        }),
      );
    },
    [ws, targetHost],
  );

  const closeCurrentPty = useCallback(() => {
    const ptyId = activePtyIdRef.current;
    if (ptyId && ws && targetHost) {
      ws.send(
        createWSFrame('pty.close', {
          ptyId,
          hostId: targetHost.id,
        }),
      );
    }
    activePtyIdRef.current = null;
    setPtyState('closed');
  }, [ws, targetHost]);

  const openNewPty = useCallback(() => {
    if (!ws || !targetHost) return;
    if (!targetHost.online) {
      setStatusNote(`主机 ${targetHost.name} 当前离线，无法打开远程终端。`);
      return;
    }
    if (activePtyIdRef.current) {
      closeCurrentPty();
    }

    const ptyId = `pty_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    activePtyIdRef.current = ptyId;
    setPtyState('open');
    setStatusNote(null);

    fitRef.current?.fit();
    const cols = termRef.current?.cols ?? 100;
    const rows = termRef.current?.rows ?? 28;
    termRef.current?.reset();
    termRef.current?.writeln(`\x1b[36m[CC-AGENT] Connecting to ${targetHost.name} (${targetHost.os}/${targetHost.arch})...\x1b[0m`);

    ws.send(
      createWSFrame('pty.open', {
        ptyId,
        hostId: targetHost.id,
        cwd: targetHost.cloneRoot || undefined,
        cols,
        rows,
      }),
    );
    termRef.current?.focus();
  }, [ws, targetHost, closeCurrentPty]);

  useEffect(() => {
    if (!containerRef.current) return;
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: "var(--font-mono), 'JetBrains Mono', ui-monospace, monospace",
      theme:
        theme === 'light'
          ? {
              background: '#f5f7fa',
              foreground: '#172233',
              cursor: '#255ccc',
              selectionBackground: '#b7cbf4',
            }
          : {
              background: '#101318',
              foreground: '#eef1f7',
              cursor: '#8ab3ff',
              selectionBackground: '#233552',
            },
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(containerRef.current);
    fitAddon.fit();

    termRef.current = term;
    fitRef.current = fitAddon;

    const dataDisposable = term.onData((data) => {
      if (!ws || !activePtyIdRef.current || !targetHost) return;
      const bytes = new TextEncoder().encode(data);
      ws.send(
        createWSFrame('pty.input', {
          ptyId: activePtyIdRef.current,
          hostId: targetHost.id,
          dataBase64: bytesToBase64(bytes),
        }),
      );
    });

    const resizeObs = new ResizeObserver(() => {
      fitAddon.fit();
      if (ws && activePtyIdRef.current && targetHost) {
        ws.send(
          createWSFrame('pty.resize', {
            ptyId: activePtyIdRef.current,
            hostId: targetHost.id,
            cols: term.cols,
            rows: term.rows,
          }),
        );
      }
    });
    resizeObs.observe(containerRef.current);

    return () => {
      dataDisposable.dispose();
      resizeObs.disconnect();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // Re-initialize terminal cleanly when theme or targetHost changes
  }, [theme, ws, targetHost]);

  useEffect(() => {
    if (!ws) return;
    return ws.onFrame((frame) => {
      if (frame.type !== 'pty.output' || !frame.payload) return;
      const ev = frame.payload as PtyOutputEvent;
      if (ev.ptyId !== activePtyIdRef.current) return;

      if (ev.dataBase64) {
        const bytes = base64ToBytes(ev.dataBase64);
        termRef.current?.write(bytes);
      }
      if (ev.error) {
        termRef.current?.writeln(`\r\n\x1b[31m[PTY error] ${ev.error}\x1b[0m`);
        setStatusNote(ev.error);
      }
      if (ev.closed) {
        termRef.current?.writeln(
          `\r\n\x1b[33m[PTY closed${ev.exitCode !== undefined ? ` exit=${ev.exitCode}` : ''}]\x1b[0m`,
        );
        activePtyIdRef.current = null;
        setPtyState('closed');
      }
    });
  }, [ws]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && fullscreen) {
        setFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [fullscreen]);

  return (
    <div
      style={
        fullscreen
          ? {
              position: 'fixed',
              inset: 0,
              zIndex: 60,
              background: 'var(--bg)',
              padding: 14,
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }
          : { display: 'flex', flexDirection: 'column', gap: 12, height: 'calc(100vh - 96px)' }
      }
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 10,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <strong style={{ color: 'var(--ink)', fontSize: 15 }}>远程交互终端 (PTY)</strong>
          <select
            className="cc-input"
            style={{ width: 220, height: 33 }}
            value={targetHost?.id ?? ''}
            onChange={(e) => onSelectHost(e.target.value)}
            aria-label="选择目标宿主机"
          >
            {activeHosts.length === 0 ? (
              <option value="">暂无已配对主机</option>
            ) : (
              activeHosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.online ? '● ' : '○ '}
                  {h.name} ({h.os})
                </option>
              ))
            )}
          </select>
          <Badge tone={ptyState === 'open' ? 'green' : 'default'}>
            <StatusDot status={ptyState === 'open' ? 'online' : 'offline'} />
            {ptyState === 'open' ? '终端会话已连接' : '未连接'}
          </Badge>
        </div>

        <div style={{ display: 'flex', gap: 8 }}>
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={!targetHost || !targetHost.online}
            onClick={openNewPty}
          >
            {ptyState === 'open' ? '重新连接' : '启动终端'}
          </Button>
          {ptyState === 'open' && (
            <Button type="button" variant="danger" size="sm" onClick={closeCurrentPty}>
              断开
            </Button>
          )}
          <Button type="button" size="sm" onClick={() => setFullscreen((v) => !v)}>
            {fullscreen ? '退出全屏 (Esc)' : '全屏'}
          </Button>
        </div>
      </div>

      {statusNote && <Banner tone="amber">{statusNote}</Banner>}

      <div
        ref={containerRef}
        style={{
          flex: 1,
          minHeight: 300,
          borderRadius: 10,
          border: '1px solid var(--line)',
          background: theme === 'light' ? '#f5f7fa' : '#101318',
          padding: 8,
          overflow: 'hidden',
        }}
      />

      {/* Mobile & Touch quick control key toolbar */}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }} aria-label="终端快捷控制键">
        {MOBILE_KEYS.map((k) => (
          <Button
            key={k.label}
            type="button"
            size="sm"
            disabled={ptyState !== 'open'}
            onClick={() => {
              sendInputText(k.seq);
              termRef.current?.focus();
            }}
          >
            <span className="mono">{k.label}</span>
          </Button>
        ))}
        <Button
          type="button"
          size="sm"
          onClick={() => {
            termRef.current?.clear();
            termRef.current?.focus();
          }}
        >
          清屏
        </Button>
      </div>
    </div>
  );
}
