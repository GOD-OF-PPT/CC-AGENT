import { createWSFrame, type PtyOutputEvent } from '@cc-agent/protocol';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import { CopyIcon, FolderIcon, PlayIcon, RefreshIcon, TerminalIcon } from '../../components/ui/icons';
import { Badge, Banner, Button, DisabledHint, StatusDot, StudioSelect } from '../../components/ui/primitives';
import { useConfirmArm } from '../../components/ui/ConfirmArm';
import type { HostItem } from '../../lib/api';
import {
  isFinePointerDevice,
  useBackDismiss,
  useIsMobileTouch,
  VISUAL_VIEWPORT_EVENT,
} from '../../lib/mobileTouch';
import { useCopyFeedback } from '../../lib/shortcuts';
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

function base64ToBytes(b64: string): Uint8Array | null {
  try {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function resolveXtermTheme(theme: 'dark' | 'light', themePreset: ThemePreset) {
  if (themePreset === 'monochrome') {
    return theme === 'light'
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
        };
  }
  if (theme === 'light') {
    return themePreset === 'song_zen'
      ? {
          background: '#efeee6',
          foreground: '#1a1a17',
          cursor: '#3a6661',
          selectionBackground: 'rgba(58, 102, 97, 0.20)',
        }
      : {
          background: '#eae2cc',
          foreground: '#1e1915',
          cursor: '#b83b2b',
          selectionBackground: 'rgba(184, 59, 43, 0.20)',
        };
  }
  return {
    background: '#0b0d12',
    foreground: '#dcdad5',
    cursor: '#6e7bf2',
    selectionBackground: 'rgba(110, 123, 242, 0.28)',
  };
}

const MOBILE_KEYS: ReadonlyArray<{ label: string; ariaLabel: string; seq: string }> = [
  { label: 'Esc', ariaLabel: '发送 Escape 键', seq: '\x1b' },
  { label: 'Tab', ariaLabel: '发送 Tab 键', seq: '\t' },
  { label: 'Ctrl+C', ariaLabel: '发送中断信号 Ctrl+C', seq: '\x03' },
  { label: 'Ctrl+D', ariaLabel: '发送文件结束 Ctrl+D', seq: '\x04' },
  { label: 'Ctrl+L', ariaLabel: '发送清屏快捷键 Ctrl+L', seq: '\x0c' },
  { label: '|', ariaLabel: '输入管道符 |', seq: '|' },
  { label: '/', ariaLabel: '输入斜杠 /', seq: '/' },
  { label: '↑', ariaLabel: '上方向键', seq: '\x1b[A' },
  { label: '↓', ariaLabel: '下方向键', seq: '\x1b[B' },
  { label: '←', ariaLabel: '左方向键', seq: '\x1b[D' },
  { label: '→', ariaLabel: '右方向键', seq: '\x1b[C' },
  { label: 'Enter', ariaLabel: '发送回车键', seq: '\r' },
];

const QUICK_COMMANDS: ReadonlyArray<{ label: string; cmd: string }> = [
  { label: 'git status', cmd: 'git status' },
  { label: 'git diff --stat', cmd: 'git diff --stat' },
  { label: 'pnpm test', cmd: 'pnpm test' },
];

function safeFit(addon: FitAddon | null, el: HTMLElement | null): boolean {
  if (!addon || !el || el.clientWidth <= 0 || el.clientHeight <= 0) return false;
  try {
    addon.fit();
    return true;
  } catch {
    return false;
  }
}

type PtyLifecycleState = 'idle' | 'connecting' | 'open' | 'disconnected' | 'closed';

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
  const openedHostIdRef = useRef<string | null>(null);
  const connectTimeoutRef = useRef<number | null>(null);

  const [ptyState, setPtyState] = useState<PtyLifecycleState>('idle');
  const [wsConnected, setWsConnected] = useState<boolean>(() => ws?.getSnapshot().connected ?? false);
  const [lastExitCode, setLastExitCode] = useState<number | null>(null);
  const [openedCwd, setOpenedCwd] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<{ tone: 'error' | 'amber' | 'green' | 'info'; text: string } | null>(null);
  const [queuedCmd, setQueuedCmd] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [pendingHostSwitchId, setPendingHostSwitchId] = useState<string | null>(null);
  const isTouch = useIsMobileTouch(860);
  const disconnectConfirm = useConfirmArm(3500);
  const reopenConfirm = useConfirmArm(3500);
  const copyFeedback = useCopyFeedback(1600);

  useBackDismiss(fullscreen, () => setFullscreen(false), 'terminal-fullscreen');

  const activeHosts = hosts.filter((h) => !h.revokedAt);
  const targetHost = activeHosts.find((h) => h.id === selectedHostId) ?? activeHosts[0] ?? null;
  const targetHostId = targetHost?.id ?? null;
  const resolvedCwd = (cwd && cwd.trim()) || targetHost?.cloneRoot || '';

  // Keep latest ws/host/state in refs so host metric refreshes NEVER tear down xterm!
  const wsRef = useRef(ws);
  wsRef.current = ws;
  const targetHostRef = useRef(targetHost);
  targetHostRef.current = targetHost;
  const ptyStateRef = useRef(ptyState);
  ptyStateRef.current = ptyState;
  const themeRef = useRef({ theme, themePreset });
  themeRef.current = { theme, themePreset };

  const clearConnectTimer = useCallback(() => {
    if (connectTimeoutRef.current !== null) {
      window.clearTimeout(connectTimeoutRef.current);
      connectTimeoutRef.current = null;
    }
  }, []);

  const closeCurrentPty = useCallback(
    (nextState: 'closed' | 'disconnected' = 'closed') => {
      clearConnectTimer();
      const ptyId = activePtyIdRef.current;
      const curWs = wsRef.current;
      const hostId = openedHostIdRef.current ?? targetHostRef.current?.id ?? null;
      if (ptyId && curWs && hostId) {
        curWs.send(
          createWSFrame('pty.close', {
            ptyId,
            hostId,
          }),
        );
      }
      activePtyIdRef.current = null;
      openedHostIdRef.current = null;
      setPtyState(nextState);
    },
    [clearConnectTimer],
  );

  // If external selectedHostId prop changes while PTY is active on another host, close old PTY cleanly
  useEffect(() => {
    if (
      activePtyIdRef.current &&
      openedHostIdRef.current &&
      targetHostId &&
      openedHostIdRef.current !== targetHostId
    ) {
      closeCurrentPty('closed');
      setStatusNote({
        tone: 'info',
        text: '已切换目标宿主机，原终端会话已断开，点击「启动终端」在新主机上打开。',
      });
    }
  }, [targetHostId, closeCurrentPty]);

  const sendInputText = useCallback((text: string): boolean => {
    const curWs = wsRef.current;
    const hostId = openedHostIdRef.current ?? targetHostRef.current?.id ?? null;
    if (!curWs || !hostId || !activePtyIdRef.current) {
      setStatusNote({ tone: 'amber', text: '终端尚未连接，请先点击「启动终端」。' });
      return false;
    }
    const bytes = new TextEncoder().encode(text);
    const ok = curWs.send(
      createWSFrame('pty.input', {
        ptyId: activePtyIdRef.current,
        hostId,
        dataBase64: bytesToBase64(bytes),
      }),
    );
    if (!ok) {
      setPtyState('disconnected');
      setStatusNote({
        tone: 'error',
        text: '输入未送达：云端实时连接已断开，请等待重连后点击「重开」。',
      });
    }
    return ok;
  }, []);

  const openNewPty = useCallback(
    (overrideCwd?: string) => {
      const curWs = wsRef.current;
      const curHost = targetHostRef.current;
      if (!curWs || !curHost) {
        setStatusNote({ tone: 'error', text: '未检测到可用实时连接或宿主机，无法启动终端。' });
        return;
      }
      if (!curWs.getSnapshot().connected) {
        setPtyState('disconnected');
        setStatusNote({ tone: 'error', text: '云端 WebSocket 当前未连接，请等待重连后再启动终端。' });
        return;
      }
      if (!curHost.online) {
        setStatusNote({ tone: 'amber', text: `主机 ${curHost.name} 当前离线，无法打开远程终端。` });
        return;
      }
      if (activePtyIdRef.current) {
        closeCurrentPty('closed');
      }

      const desiredCwd = (overrideCwd ?? resolvedCwd).trim() || undefined;
      const ptyId = `pty_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      activePtyIdRef.current = ptyId;
      openedHostIdRef.current = curHost.id;
      setLastExitCode(null);
      setPtyState('connecting');
      setOpenedCwd(desiredCwd ?? null);
      setStatusNote(null);

      safeFit(fitRef.current, containerRef.current);
      const cols = Math.max(40, termRef.current?.cols ?? 100);
      const rows = Math.max(12, termRef.current?.rows ?? 28);
      termRef.current?.reset();
      termRef.current?.writeln(
        `\x1b[36m[CC-AGENT] Connecting to ${curHost.name} (${curHost.os}/${curHost.arch})${desiredCwd ? ` · ${desiredCwd}` : ''}...\x1b[0m`,
      );

      const sent = curWs.send(
        createWSFrame('pty.open', {
          ptyId,
          hostId: curHost.id,
          cwd: desiredCwd,
          cols,
          rows,
        }),
      );
      if (!sent) {
        activePtyIdRef.current = null;
        openedHostIdRef.current = null;
        setPtyState('disconnected');
        setStatusNote({ tone: 'error', text: '启动终端失败：WebSocket 发送被拒绝，请检查连接后重试。' });
        return;
      }

      clearConnectTimer();
      connectTimeoutRef.current = window.setTimeout(() => {
        connectTimeoutRef.current = null;
        if (activePtyIdRef.current === ptyId && ptyStateRef.current === 'connecting') {
          setStatusNote({
            tone: 'amber',
            text: '终端已发起连接但尚未收到 Shell 输出，宿主机可能繁忙或目录不可访问；可稍候或点击「重开」。',
          });
        }
      }, 8_000);

      if (isFinePointerDevice()) {
        termRef.current?.focus();
      }
    },
    [resolvedCwd, closeCurrentPty, clearConnectTimer],
  );

  // Subscribe to WS connection phase so terminal never masquerades as connected after WS drops
  useEffect(() => {
    if (!ws) {
      setWsConnected(false);
      return;
    }
    return ws.onPhaseChange((snap) => {
      setWsConnected(snap.connected);
      if (!snap.connected && (ptyStateRef.current === 'open' || ptyStateRef.current === 'connecting')) {
        clearConnectTimer();
        activePtyIdRef.current = null;
        openedHostIdRef.current = null;
        setPtyState('disconnected');
        termRef.current?.writeln('\r\n\x1b[31m[CC-AGENT] 连接已中断，请待网络恢复后点击「重开」\x1b[0m');
        setStatusNote({
          tone: 'error',
          text: '与云端实时连接已中断，终端输入暂停；重连后请点击「重新启动」恢复。',
        });
      }
    });
  }, [ws, clearConnectTimer]);

  // Consume pending command sent from chat code blocks: show confirmation bar & auto-open PTY if idle/closed
  const lastConsumedSeqRef = useRef<number>(0);
  useEffect(() => {
    if (!pendingCommand || pendingCommand.seq === lastConsumedSeqRef.current) return;
    lastConsumedSeqRef.current = pendingCommand.seq;
    const text = pendingCommand.text.trim();
    if (text) {
      setQueuedCmd(text);
      if (
        ptyState !== 'open' &&
        ptyState !== 'connecting' &&
        targetHostRef.current?.online &&
        wsRef.current?.getSnapshot().connected
      ) {
        openNewPty();
      }
    }
    onConsumePendingCommand?.();
  }, [pendingCommand, ptyState, openNewPty, onConsumePendingCommand]);

  // Initialize xterm ONCE per mount (never wipe scrollback on theme toggle or host metrics!)
  useEffect(() => {
    let disposed = false;
    let term: Terminal | null = null;
    let fitAddon: FitAddon | null = null;
    let dataDisposable: { dispose(): void } | null = null;
    let resizeObs: ResizeObserver | null = null;
    let fitRafId: number | null = null;
    let resizeDebounceTimer: number | null = null;
    let onVisualViewportChange: (() => void) | null = null;

    const mountRafId = window.requestAnimationFrame(() => {
      if (disposed || !containerRef.current) return;
      const el = containerRef.current;
      el.innerHTML = '';

      const nextTerm = new Terminal({
        cursorBlink: true,
        fontSize: 12,
        fontFamily:
          "'Geist Mono', ui-monospace, 'SFMono-Regular', 'SF Mono', 'Cascadia Code', Menlo, Consolas, 'PingFang SC', 'Microsoft YaHei UI', monospace",
        theme: resolveXtermTheme(themeRef.current.theme, themeRef.current.themePreset),
      });
      const nextFit = new FitAddon();
      nextTerm.loadAddon(nextFit);
      nextTerm.open(el);
      safeFit(nextFit, el);

      term = nextTerm;
      fitAddon = nextFit;
      termRef.current = nextTerm;
      fitRef.current = nextFit;

      dataDisposable = nextTerm.onData((data) => {
        const curWs = wsRef.current;
        const hostId = openedHostIdRef.current ?? targetHostRef.current?.id ?? null;
        if (!curWs || !activePtyIdRef.current || !hostId) {
          setStatusNote({ tone: 'amber', text: '终端未连接，键入内容未发送，请先启动或重开终端。' });
          return;
        }
        const bytes = new TextEncoder().encode(data);
        const sent = curWs.send(
          createWSFrame('pty.input', {
            ptyId: activePtyIdRef.current,
            hostId,
            dataBase64: bytesToBase64(bytes),
          }),
        );
        if (!sent) {
          setPtyState('disconnected');
          setStatusNote({
            tone: 'error',
            text: '键入内容未送达：云端连接已断开，请恢复后重开终端。',
          });
        }
      });

      const sendResize = () => {
        if (disposed || !safeFit(fitAddon, containerRef.current) || !term) return;
        const curWs = wsRef.current;
        const hostId = openedHostIdRef.current ?? targetHostRef.current?.id ?? null;
        if (curWs && activePtyIdRef.current && hostId) {
          curWs.send(
            createWSFrame('pty.resize', {
              ptyId: activePtyIdRef.current,
              hostId,
              cols: Math.max(20, term.cols),
              rows: Math.max(6, term.rows),
            }),
          );
        }
      };

      const debouncedSyncFit = () => {
        if (resizeDebounceTimer !== null) window.clearTimeout(resizeDebounceTimer);
        resizeDebounceTimer = window.setTimeout(() => {
          resizeDebounceTimer = null;
          sendResize();
        }, 90);
      };

      fitRafId = window.requestAnimationFrame(() => sendResize());
      resizeObs = new ResizeObserver(debouncedSyncFit);
      resizeObs.observe(el);

      onVisualViewportChange = () => {
        const buf = term?.buffer?.active;
        const nearBottom = !buf || buf.viewportY >= Math.max(0, buf.baseY - 2);
        debouncedSyncFit();
        if (nearBottom) {
          term?.scrollToBottom();
        }
      };
      window.addEventListener(VISUAL_VIEWPORT_EVENT, onVisualViewportChange);
    });

    return () => {
      disposed = true;
      clearConnectTimer();
      window.cancelAnimationFrame(mountRafId);
      if (fitRafId !== null) window.cancelAnimationFrame(fitRafId);
      if (resizeDebounceTimer !== null) window.clearTimeout(resizeDebounceTimer);
      if (onVisualViewportChange) {
        window.removeEventListener(VISUAL_VIEWPORT_EVENT, onVisualViewportChange);
      }
      dataDisposable?.dispose();
      resizeObs?.disconnect();
      const dyingTerm = term;
      if (termRef.current === dyingTerm) termRef.current = null;
      if (fitRef.current === fitAddon) fitRef.current = null;
      if (dyingTerm) {
        window.setTimeout(() => {
          try {
            dyingTerm.dispose();
          } catch {
            // ignore teardown races
          }
        }, 0);
      }
    };
  }, [clearConnectTimer]);

  // Update xterm colors in-place when theme/preset changes (preserves scrollback & active PTY!)
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = resolveXtermTheme(theme, themePreset);
    }
  }, [theme, themePreset]);

  useEffect(() => {
    if (!ws) return;
    return ws.onFrame((frame) => {
      if (frame.type !== 'pty.output' || !frame.payload) return;
      const ev = frame.payload as PtyOutputEvent;
      if (ev.ptyId !== activePtyIdRef.current) return;

      clearConnectTimer();
      if (!ev.closed && ptyStateRef.current === 'connecting') {
        setPtyState('open');
        setStatusNote(null);
      }

      if (ev.dataBase64) {
        const bytes = base64ToBytes(ev.dataBase64);
        if (bytes) {
          termRef.current?.write(bytes);
        }
      }
      if (ev.error) {
        termRef.current?.writeln(`\r\n\x1b[31m[PTY error] ${ev.error}\x1b[0m`);
        setStatusNote({ tone: 'error', text: ev.error });
      }
      if (ev.closed) {
        const code = typeof ev.exitCode === 'number' ? ev.exitCode : null;
        setLastExitCode(code);
        termRef.current?.writeln(
          `\r\n\x1b[33m[PTY closed${code !== null ? ` exit=${code}` : ''}]\x1b[0m`,
        );
        activePtyIdRef.current = null;
        openedHostIdRef.current = null;
        setPtyState('closed');
        if (!ev.error) {
          setStatusNote({
            tone: code && code !== 0 ? 'error' : 'info',
            text: code !== null ? `远程终端进程已退出（exit code ${code}）` : '远程终端会话已关闭',
          });
        }
      }
    });
  }, [ws, clearConnectTimer]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && fullscreen) {
        const active = document.activeElement instanceof Element ? document.activeElement : null;
        if (active?.closest('.xterm') && !e.shiftKey) return;
        e.preventDefault();
        e.stopPropagation();
        setFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [fullscreen]);

  const isPtyUsable = ptyState === 'open' || ptyState === 'connecting';
  const cwdDrifted = Boolean(
    isPtyUsable && resolvedCwd && openedCwd && resolvedCwd !== openedCwd,
  );

  const handleRunQuickCmd = (cmd: string) => {
    if (isPtyUsable && activePtyIdRef.current) {
      sendInputText(`${cmd}\r`);
      if (isFinePointerDevice()) termRef.current?.focus();
    } else {
      setQueuedCmd(cmd);
      if (targetHost?.online && wsConnected) {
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

  async function handleCopyTerminalOutput() {
    const text = termRef.current?.getSelection()?.trim() || extractRecentTerminalText(24);
    if (!text) {
      setStatusNote({ tone: 'info', text: '当前终端暂无可复制的输出内容。' });
      return;
    }
    const ok = await copyFeedback.copy(text);
    if (!ok) {
      setStatusNote({ tone: 'amber', text: '剪贴板写入失败，请手动选中终端文本复制。' });
    }
  }

  async function handlePasteFromClipboard() {
    if (!isPtyUsable) return;
    try {
      const text = await navigator.clipboard?.readText?.();
      if (text) {
        sendInputText(text);
      } else {
        setStatusNote({ tone: 'info', text: '剪贴板为空，无可粘贴文本。' });
      }
    } catch {
      setStatusNote({ tone: 'amber', text: '浏览器未授予剪贴板读取权限，请直接长按终端区粘贴。' });
    }
  }

  const startDisabledReason = !targetHost
    ? '请先配对至少一台宿主机'
    : !wsConnected
      ? '云端实时连接未就绪，请等待重连'
      : !targetHost.online
        ? `宿主机 ${targetHost.name} 当前离线`
        : undefined;

  const badgeTone =
    ptyState === 'open'
      ? 'green'
      : ptyState === 'connecting'
        ? 'amber'
        : ptyState === 'disconnected'
          ? 'red'
          : 'default';

  const statusDotKind =
    ptyState === 'open'
      ? 'online'
      : ptyState === 'connecting'
        ? 'amber'
        : ptyState === 'disconnected'
          ? 'red'
          : 'offline';

  const badgeLabel =
    ptyState === 'open'
      ? '已连接'
      : ptyState === 'connecting'
        ? '连接中…'
        : ptyState === 'disconnected'
          ? '连接中断'
          : ptyState === 'closed'
            ? lastExitCode !== null
              ? `已退出 (${lastExitCode})`
              : '已关闭'
            : '未连接';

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
          <StudioSelect
            variant="inline"
            style={{ maxWidth: 165 }}
            value={targetHost?.id ?? ''}
            onChange={(nextHostId) => {
              if (nextHostId === targetHost?.id) return;
              if (isPtyUsable) {
                setPendingHostSwitchId(nextHostId);
                return;
              }
              onSelectHost(nextHostId);
            }}
            ariaLabel="选择目标宿主机"
            placeholder="暂无已配对主机"
            options={activeHosts.map((h) => ({
              value: h.id,
              label: `${h.name} (${h.os})`,
            }))}
          />
          <Badge tone={badgeTone}>
            <StatusDot status={statusDotKind} />
            {badgeLabel}
          </Badge>
        </div>

        <div className="v3-terminal-header-right">
          <DisabledHint disabled={Boolean(startDisabledReason)} reason={startDisabledReason}>
            <Button
              type="button"
              variant={isPtyUsable ? 'ghost' : 'primary'}
              size="sm"
              disabled={Boolean(startDisabledReason)}
              onClick={() => {
                if (isPtyUsable) {
                  reopenConfirm.trigger(() => openNewPty());
                } else {
                  openNewPty();
                }
              }}
            >
              {isPtyUsable
                ? reopenConfirm.armed
                  ? '确认重开？'
                  : '重开'
                : ptyState === 'closed' || ptyState === 'disconnected'
                  ? '重新启动'
                  : '启动终端'}
            </Button>
          </DisabledHint>
          {isPtyUsable && (
            <Button
              type="button"
              variant="danger"
              size="sm"
              onClick={() => disconnectConfirm.trigger(() => closeCurrentPty('closed'))}
            >
              {disconnectConfirm.armed ? '确认断开？' : '断开'}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-tip={fullscreen ? '退出全屏（在终端内按 Shift+Esc）' : '全屏终端'}
            onClick={() => setFullscreen((v) => !v)}
          >
            {fullscreen ? '退出全屏' : '全屏'}
          </Button>
        </div>
      </div>

      {pendingHostSwitchId && (
        <Banner
          tone="amber"
          action={
            <div style={{ display: 'inline-flex', gap: 6 }}>
              <Button
                type="button"
                size="sm"
                variant="danger"
                onClick={() => {
                  const target = pendingHostSwitchId;
                  setPendingHostSwitchId(null);
                  closeCurrentPty('closed');
                  onSelectHost(target);
                }}
              >
                断开并切换
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setPendingHostSwitchId(null)}>
                取消
              </Button>
            </div>
          }
        >
          当前终端正在运行，切换宿主机将断开当前 PTY 会话，是否继续？
        </Banner>
      )}

      {/* Exact Worktree / Repository CWD indicator */}
      <div className="v3-terminal-cwd-bar">
        <FolderIcon size={12} />
        <span className="mono v3-terminal-cwd-path" title={resolvedCwd || '宿主机默认目录'}>
          {cwdLabel ? `${cwdLabel} · ` : ''}
          {openedCwd || resolvedCwd || '宿主机默认目录'}
        </span>
        <button
          type="button"
          className="cc-mini-btn"
          aria-label="复制终端输出"
          onClick={() => void handleCopyTerminalOutput()}
        >
          <CopyIcon size={11} />{' '}
          {copyFeedback.state === 'ok'
            ? '已复制'
            : copyFeedback.state === 'fail'
              ? '复制失败'
              : '复制'}
        </button>
        {onQuoteSelection && (
          <button
            type="button"
            className="cc-mini-btn"
            data-tip={
              isTouch
                ? '将终端最近一屏输出作为引用 Chip 插入对话框'
                : '将终端内鼠标选中的输出作为引用 Chip 插入对话框'
            }
            onClick={() => {
              const sel = termRef.current?.getSelection()?.trim();
              if (sel) {
                onQuoteSelection(sel);
                setStatusNote({ tone: 'green', text: '已将选中终端输出引用到输入框。' });
              } else if (isTouch) {
                const recent = extractRecentTerminalText(24);
                if (recent) {
                  onQuoteSelection(recent);
                  setStatusNote({ tone: 'green', text: '已将终端最近输出引用到输入框。' });
                } else {
                  setStatusNote({ tone: 'info', text: '当前终端暂无可引用的输出内容。' });
                }
              } else {
                setStatusNote({ tone: 'info', text: '请先在终端内拖拽选中一段输出文本，再点击引用。' });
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
            <DisabledHint
              disabled={!isPtyUsable}
              reason={startDisabledReason ?? '终端尚未启动，请先点击「启动终端」'}
            >
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={!isPtyUsable}
                onClick={() => {
                  if (sendInputText(`${queuedCmd}\r`)) {
                    setQueuedCmd(null);
                    if (isFinePointerDevice()) termRef.current?.focus();
                  }
                }}
              >
                <PlayIcon size={11} /> 立即执行 ⏎
              </Button>
            </DisabledHint>
            <Button
              type="button"
              size="sm"
              disabled={!isPtyUsable}
              onClick={() => {
                if (sendInputText(queuedCmd)) {
                  setQueuedCmd(null);
                  if (isFinePointerDevice()) termRef.current?.focus();
                }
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

      {statusNote && (
        <Banner
          tone={statusNote.tone}
          onDismiss={() => setStatusNote(null)}
          action={
            (ptyState === 'closed' || ptyState === 'disconnected') && !startDisabledReason ? (
              <Button type="button" size="sm" onClick={() => openNewPty()}>
                重新启动
              </Button>
            ) : undefined
          }
        >
          {statusNote.text}
        </Banner>
      )}

      <div
        ref={containerRef}
        className="v3-terminal-stage"
        style={{
          background: resolveXtermTheme(theme, themePreset).background,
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
              disabled={Boolean(startDisabledReason)}
              onClick={() => handleRunQuickCmd(item.cmd)}
            >
              $ {item.label}
            </button>
          ))}
        </div>

        <div className="v3-terminal-keys-row" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }} aria-label="终端快捷控制键">
          {isTouch &&
            MOBILE_KEYS.map((k) => (
              <Button
                key={k.label}
                type="button"
                size="sm"
                aria-label={k.ariaLabel}
                disabled={!isPtyUsable}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => {
                  sendInputText(k.seq);
                  if (isFinePointerDevice()) termRef.current?.focus();
                }}
              >
                <span className="mono">{k.label}</span>
              </Button>
            ))}
          {isTouch && (
            <Button
              type="button"
              size="sm"
              disabled={!isPtyUsable}
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => void handlePasteFromClipboard()}
            >
              粘贴
            </Button>
          )}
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
