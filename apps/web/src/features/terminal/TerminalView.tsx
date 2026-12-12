import { createWSFrame, type PtyOutputEvent } from '@cc-agent/protocol';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import { FolderIcon, PlayIcon, RefreshIcon, TerminalIcon } from '../../components/ui/icons';
import { Badge, Banner, Button, StatusDot } from '../../components/ui/primitives';
import { useConfirmArm } from '../../components/ui/ConfirmArm';
import type { HostItem } from '../../lib/api';
import {
  isFinePointerDevice,
  useBackDismiss,
  useIsMobileTouch,
  VISUAL_VIEWPORT_EVENT,
} from '../../lib/mobileTouch';
import type { ThemePreset } from '../../lib/theme';
import type { CloudWSClient } from '../../lib/ws';

export interface TerminalViewProps {
  ws: CloudWSClient | null;
  hosts: HostItem[];
  selectedHostId: string | null;
  theme: 'dark' | 'light';
  themePreset?: ThemePreset;
  onSelectHost: (hostId: string) => void;
  /** Exact session worktree / repository directory for pty.open */
  cwd?: string | null;
  /** Short human-readable label for the directory chip */
  cwdLabel?: string | null;
  /** Command sent from a chat code block; opens PTY if needed and shows confirmation bar */
  pendingCommand?: { text: string; seq: number } | null;
  onConsumePendingCommand?: () => void;
  /** Quote selected xterm output directly into Composer */
  onQuoteSelection?: (text: string) => void;
  /** Whether rendered inside RightInspectorDock (uses 100% flex height) */
  compact?: boolean;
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

const QUICK_COMMANDS: ReadonlyArray<{ label: string; cmd: string }> = [
  { label: 'git status', cmd: 'git status' },
  { label: 'git diff --stat', cmd: 'git diff --stat' },
  { label: 'pnpm test', cmd: 'pnpm test' },
];

export function TerminalView({
  ws,
  hosts,
  selectedHostId,
  theme,
  themePreset = 'song_zen',
  onSelectHost,
  cwd,
  cwdLabel,
  pendingCommand,
  onConsumePendingCommand,
  onQuoteSelection,
  compact = false,
}: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const activePtyIdRef = useRef<string | null>(null);

  const [ptyState, setPtyState] = useState<'idle' | 'open' | 'closed'>('idle');
  const [openedCwd, setOpenedCwd] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [queuedCmd, setQueuedCmd] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const isTouch = useIsMobileTouch(860);
  const disconnectConfirm = useConfirmArm(3500);

  useBackDismiss(fullscreen, () => setFullscreen(false), 'terminal-fullscreen');

  const activeHosts = hosts.filter((h) => !h.revokedAt);
  const targetHost = activeHosts.find((h) => h.id === selectedHostId) ?? activeHosts[0] ?? null;
  const targetHostId = targetHost?.id ?? null;
  const resolvedCwd = (cwd && cwd.trim()) || targetHost?.cloneRoot || '';

  // Keep latest ws/host in refs so host metric refreshes NEVER tear down xterm!
  const wsRef = useRef(ws);
  wsRef.current = ws;
  const targetHostRef = useRef(targetHost);
  targetHostRef.current = targetHost;

  const sendInputText = useCallback((text: string) => {
    const curWs = wsRef.current;
    const curHost = targetHostRef.current;
    if (!curWs || !curHost || !activePtyIdRef.current) return;
    const bytes = new TextEncoder().encode(text);
    curWs.send(
      createWSFrame('pty.input', {
        ptyId: activePtyIdRef.current,
        hostId: curHost.id,
        dataBase64: bytesToBase64(bytes),
      }),
    );
  }, []);

  const closeCurrentPty = useCallback(() => {
    const ptyId = activePtyIdRef.current;
    const curWs = wsRef.current;
    const curHost = targetHostRef.current;
    if (ptyId && curWs && curHost) {
      curWs.send(
        createWSFrame('pty.close', {
          ptyId,
          hostId: curHost.id,
        }),
      );
    }
    activePtyIdRef.current = null;
    setPtyState('closed');
  }, []);

  const openNewPty = useCallback(
    (overrideCwd?: string) => {
      const curWs = wsRef.current;
      const curHost = targetHostRef.current;
      if (!curWs || !curHost) return;
      if (!curHost.online) {
        setStatusNote(`主机 ${curHost.name} 当前离线，无法打开远程终端。`);
        return;
      }
      if (activePtyIdRef.current) {
        closeCurrentPty();
      }

      const desiredCwd = (overrideCwd ?? resolvedCwd).trim() || undefined;
      const ptyId = `pty_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      activePtyIdRef.current = ptyId;
      setPtyState('open');
      setOpenedCwd(desiredCwd ?? null);
      setStatusNote(null);

      if (containerRef.current && containerRef.current.clientWidth > 0 && containerRef.current.clientHeight > 0) {
        fitRef.current?.fit();
      }
      const cols = Math.max(40, termRef.current?.cols ?? 100);
      const rows = Math.max(12, termRef.current?.rows ?? 28);
      termRef.current?.reset();
      termRef.current?.writeln(
        `\x1b[36m[CC-AGENT] Connecting to ${curHost.name} (${curHost.os}/${curHost.arch})${desiredCwd ? ` · ${desiredCwd}` : ''}...\x1b[0m`,
      );

      curWs.send(
        createWSFrame('pty.open', {
          ptyId,
          hostId: curHost.id,
          cwd: desiredCwd,
          cols,
          rows,
        }),
      );
      if (isFinePointerDevice()) {
        termRef.current?.focus();
      }
    },
    [resolvedCwd, closeCurrentPty],
  );

  // Consume pending command sent from chat code blocks: show confirmation bar & auto-open PTY if idle/closed
  const lastConsumedSeqRef = useRef<number>(0);
  useEffect(() => {
    if (!pendingCommand || pendingCommand.seq === lastConsumedSeqRef.current) return;
    lastConsumedSeqRef.current = pendingCommand.seq;
    const text = pendingCommand.text.trim();
    if (text) {
      setQueuedCmd(text);
      if (ptyState !== 'open' && targetHostRef.current?.online && wsRef.current) {
        openNewPty();
      }
    }
    onConsumePendingCommand?.();
  }, [pendingCommand, ptyState, openNewPty, onConsumePendingCommand]);

  // Initialize xterm cleanly ONLY when theme or selected host ID changes (never on host metrics!)
  useEffect(() => {
    if (!containerRef.current) return;
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12,
      fontFamily:
        "'Geist Mono', ui-monospace, 'SFMono-Regular', 'SF Mono', 'Cascadia Code', Menlo, Consolas, 'PingFang SC', 'Microsoft YaHei UI', monospace",
      theme:
        themePreset === 'monochrome'
          ? theme === 'light'
            ? {
                background: '#f7f7f8',
                foreground: '#0a0a0a',
                cursor: '#0a0a0a',
                selectionBackground: 'rgba(10, 10, 10, 0.14)',
              }
            : {
                background: '#0a0a0a',
                foreground: '#e4e4e7',
                cursor: '#fafafa',
                selectionBackground: 'rgba(250, 250, 250, 0.18)',
              }
          : theme === 'light'
            ? {
                background: '#eae2cc',
                foreground: '#1e1915',
                cursor: '#b83b2b',
                selectionBackground: 'rgba(184, 59, 43, 0.20)',
              }
            : {
                background: '#0b0d12',
                foreground: '#dcdad5',
                cursor: '#6e7bf2',
                selectionBackground: 'rgba(110, 123, 242, 0.28)',
              },
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(containerRef.current);
    if (containerRef.current.clientWidth > 0 && containerRef.current.clientHeight > 0) {
      fitAddon.fit();
    }

    termRef.current = term;
    fitRef.current = fitAddon;

    const dataDisposable = term.onData((data) => {
      const curWs = wsRef.current;
      const curHost = targetHostRef.current;
      if (!curWs || !activePtyIdRef.current || !curHost) return;
      const bytes = new TextEncoder().encode(data);
      curWs.send(
        createWSFrame('pty.input', {
          ptyId: activePtyIdRef.current,
          hostId: curHost.id,
          dataBase64: bytesToBase64(bytes),
        }),
      );
    });

    const syncFit = () => {
      const el = containerRef.current;
      if (!el || el.clientWidth <= 0 || el.clientHeight <= 0) return;
      try {
        fitAddon.fit();
      } catch {
        return;
      }
      const curWs = wsRef.current;
      const curHost = targetHostRef.current;
      if (curWs && activePtyIdRef.current && curHost) {
        curWs.send(
          createWSFrame('pty.resize', {
            ptyId: activePtyIdRef.current,
            hostId: curHost.id,
            cols: term.cols,
            rows: term.rows,
          }),
        );
      }
    };

    const resizeObs = new ResizeObserver(syncFit);
    resizeObs.observe(containerRef.current);

    const onVisualViewportChange = () => {
      syncFit();
      term.scrollToBottom();
    };
    window.addEventListener(VISUAL_VIEWPORT_EVENT, onVisualViewportChange);

    return () => {
      window.removeEventListener(VISUAL_VIEWPORT_EVENT, onVisualViewportChange);
      dataDisposable.dispose();
      resizeObs.disconnect();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [theme, themePreset, targetHostId]);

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

  const cwdDrifted = Boolean(
    ptyState === 'open' && resolvedCwd && openedCwd && resolvedCwd !== openedCwd,
  );

  const handleRunQuickCmd = (cmd: string) => {
    if (ptyState === 'open' && activePtyIdRef.current) {
      sendInputText(`${cmd}\r`);
      if (isFinePointerDevice()) termRef.current?.focus();
    } else {
      setQueuedCmd(cmd);
      if (targetHost?.online && ws) {
        openNewPty();
      }
    }
  };

  function extractRecentTerminalText(maxLines = 24): string {
    const term = termRef.current;
    if (!term) return '';
    const buf = term.buffer?.active;
    if (!buf) return '';
    const collected: string[] = [];
    const total = buf.length;
    for (let i = total - 1; i >= 0 && collected.length < maxLines; i -= 1) {
      const line = buf.getLine(i)?.translateToString(true) ?? '';
      if (line.trim().length > 0 || collected.length > 0) {
        collected.push(line);
      }
    }
    return collected.reverse().join('\n').trim();
  }

  return (
    <div
      className={`v3-terminal-shell ${fullscreen ? 'is-fullscreen' : ''}`}
      style={
        fullscreen
          ? {
              position: 'fixed',
              inset: 0,
              zIndex: 125,
              background: 'var(--bg)',
              height: 'var(--vvh, 100dvh)',
              paddingTop: 'max(14px, env(safe-area-inset-top, 0px))',
              paddingRight: 'max(14px, env(safe-area-inset-right, 0px))',
              paddingBottom: 'max(14px, env(safe-area-inset-bottom, 0px))',
              paddingLeft: 'max(14px, env(safe-area-inset-left, 0px))',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }
          : {
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              height: compact ? '100%' : 'calc(var(--vvh, 100dvh) - 96px)',
              minHeight: 0,
            }
      }
    >
      <div className="v3-terminal-header">
        <div className="v3-terminal-header-left">
          <TerminalIcon size={14} />
          <select
            className="cc-inline-select"
            style={{ maxWidth: 165 }}
            value={targetHost?.id ?? ''}
            onChange={(e) => onSelectHost(e.target.value)}
            aria-label="选择目标宿主机"
          >
            {activeHosts.length === 0 ? (
              <option value="">暂无已配对主机</option>
            ) : (
              activeHosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name} ({h.os})
                </option>
              ))
            )}
          </select>
          <Badge tone={ptyState === 'open' ? 'green' : 'default'}>
            <StatusDot status={ptyState === 'open' ? 'online' : 'offline'} />
            {ptyState === 'open' ? '已连接' : '未连接'}
          </Badge>
        </div>

        <div className="v3-terminal-header-right">
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={!targetHost || !targetHost.online}
            onClick={() => openNewPty()}
          >
            {ptyState === 'open' ? '重开' : '启动终端'}
          </Button>
          {ptyState === 'open' && (
            <Button
              type="button"
              variant="danger"
              size="sm"
              onClick={() => disconnectConfirm.trigger(closeCurrentPty)}
            >
              {disconnectConfirm.armed ? '确认断开？' : '断开'}
            </Button>
          )}
          <Button type="button" size="sm" variant="ghost" onClick={() => setFullscreen((v) => !v)}>
            {fullscreen ? '退出全屏' : '全屏'}
          </Button>
        </div>
      </div>

      {/* Exact Worktree / Repository CWD indicator */}
      <div className="v3-terminal-cwd-bar">
        <FolderIcon size={12} />
        <span className="mono v3-terminal-cwd-path" title={resolvedCwd || '宿主机默认目录'}>
          {cwdLabel ? `${cwdLabel} · ` : ''}
          {openedCwd || resolvedCwd || '宿主机默认目录'}
        </span>
        {onQuoteSelection && (
          <button
            type="button"
            className="cc-mini-btn"
            title={
              isTouch
                ? '将终端最近一屏输出作为引用 Chip 插入对话框'
                : '将终端内鼠标选中的输出作为引用 Chip 插入对话框'
            }
            onClick={() => {
              const sel = termRef.current?.getSelection()?.trim();
              if (sel) {
                onQuoteSelection(sel);
              } else if (isTouch) {
                const recent = extractRecentTerminalText(24);
                if (recent) {
                  onQuoteSelection(recent);
                } else {
                  setStatusNote('当前终端暂无可引用的输出内容。');
                }
              } else {
                setStatusNote('请先在终端内拖拽选中一段输出文本，再点击引用。');
              }
            }}
          >
            {isTouch ? '引用最近输出' : '引用选中输出'}
          </button>
        )}
      </div>

      {/* Non-destructive banner when switching threads while PTY stays alive in previous dir */}
      {cwdDrifted && (
        <div className="v3-terminal-drift-bar">
          <span className="mono">
            终端仍在旧目录运行（保留历史输出）· 新会话目录：{resolvedCwd}
          </span>
          <button
            type="button"
            className="cc-mini-btn"
            onClick={() => openNewPty(resolvedCwd)}
          >
            <RefreshIcon size={11} /> 在新目录重开
          </button>
        </div>
      )}

      {/* Quick Command Confirmation Bar (from chat code blocks or quick triggers) */}
      {queuedCmd && (
        <div className="v3-terminal-cmd-bar">
          <code className="mono v3-terminal-cmd-preview" title={queuedCmd}>
            $ {queuedCmd}
          </code>
          <div className="v3-terminal-cmd-actions">
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={ptyState !== 'open'}
              onClick={() => {
                sendInputText(`${queuedCmd}\r`);
                setQueuedCmd(null);
                if (isFinePointerDevice()) termRef.current?.focus();
              }}
            >
              <PlayIcon size={11} /> 立即执行 ⏎
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={ptyState !== 'open'}
              onClick={() => {
                sendInputText(queuedCmd);
                setQueuedCmd(null);
                if (isFinePointerDevice()) termRef.current?.focus();
              }}
            >
              仅填入
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setQueuedCmd(null)}>
              取消
            </Button>
          </div>
        </div>
      )}

      {statusNote && <Banner tone="amber">{statusNote}</Banner>}

      <div
        ref={containerRef}
        className="v3-terminal-stage"
        style={{
          background:
            themePreset === 'monochrome'
              ? theme === 'light'
                ? '#f7f7f8'
                : '#0a0a0a'
              : theme === 'light'
                ? '#eae2cc'
                : '#0b0d12',
        }}
      />

      {/* Quick project commands + touch control key toolbar */}
      <div className="v3-terminal-footer">
        <div className="v3-terminal-quick-row" aria-label="常用快捷命令">
          {QUICK_COMMANDS.map((item) => (
            <button
              key={item.cmd}
              type="button"
              className="v3-terminal-quick-chip mono"
              disabled={!targetHost?.online}
              onClick={() => handleRunQuickCmd(item.cmd)}
            >
              $ {item.label}
            </button>
          ))}
        </div>

        <div className="v3-terminal-keys-row" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }} aria-label="终端快捷控制键">
          {MOBILE_KEYS.map((k) => (
            <Button
              key={k.label}
              type="button"
              size="sm"
              disabled={ptyState !== 'open'}
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => {
                sendInputText(k.seq);
                if (isFinePointerDevice()) termRef.current?.focus();
              }}
            >
              <span className="mono">{k.label}</span>
            </Button>
          ))}
          <Button
            type="button"
            size="sm"
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => {
              termRef.current?.clear();
              if (isFinePointerDevice()) termRef.current?.focus();
            }}
          >
            清屏
          </Button>
        </div>
      </div>
    </div>
  );
}
