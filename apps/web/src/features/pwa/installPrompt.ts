import { formatUiError } from '../../lib/uiError';

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export interface PwaInstallPromptSnapshot {
  readonly canInstall: boolean;
  readonly installing: boolean;
  readonly showInstalling: boolean;
  readonly installed: boolean;
  readonly notice: string | null;
  readonly error: string | null;
}

export const PWA_INSTALL_LOADING_DELAY_MS = 150;

const INSTALL_ACCEPTED_NOTICE = '已确认安装，正在将 CC-AGENT 添加到桌面 / 主屏幕。';
const INSTALL_DISMISSED_NOTICE = '已取消浏览器安装弹窗，后续仍可通过浏览器菜单随时安装。';
const APP_INSTALLED_NOTICE = '已成功安装到主屏幕 / 桌面，可从应用图标独立打开。';
const INSTALL_ERROR_FALLBACK = '唤起浏览器安装弹窗失败，请改用浏览器菜单手动安装';

const INITIAL_SNAPSHOT: PwaInstallPromptSnapshot = Object.freeze({
  canInstall: false,
  installing: false,
  showInstalling: false,
  installed: false,
  notice: null,
  error: null,
});

type Listener = () => void;

const listeners = new Set<Listener>();

let listening = false;
let deferredPrompt: BeforeInstallPromptEvent | null = null;
let installing = false;
let showInstalling = false;
let installed = false;
let notice: string | null = null;
let error: string | null = null;
let requestSeq = 0;
let activeRequestId: number | null = null;
let loadingTimer: ReturnType<typeof setTimeout> | null = null;
let snapshot: PwaInstallPromptSnapshot = INITIAL_SNAPSHOT;

function clearLoadingTimer(): void {
  if (loadingTimer !== null) {
    clearTimeout(loadingTimer);
    loadingTimer = null;
  }
}

function emitChange(): void {
  const canInstall = !installed && !installing && deferredPrompt !== null;
  if (
    snapshot.canInstall === canInstall &&
    snapshot.installing === installing &&
    snapshot.showInstalling === showInstalling &&
    snapshot.installed === installed &&
    snapshot.notice === notice &&
    snapshot.error === error
  ) {
    return;
  }
  snapshot = Object.freeze({
    canInstall,
    installing,
    showInstalling,
    installed,
    notice,
    error,
  });
  for (const listener of Array.from(listeners)) {
    listener();
  }
}

function onBeforeInstall(event: Event): void {
  event.preventDefault();
  deferredPrompt = event as BeforeInstallPromptEvent;
  if (installed) {
    installed = false;
    notice = null;
    error = null;
  }
  emitChange();
}

function onAppInstalled(): void {
  clearLoadingTimer();
  activeRequestId = null;
  deferredPrompt = null;
  installing = false;
  showInstalling = false;
  installed = true;
  error = null;
  notice = APP_INSTALLED_NOTICE;
  emitChange();
}

export function initPwaInstallPrompt(): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }
  if (!listening) {
    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onAppInstalled);
    listening = true;
  }
  return disposePwaInstallPrompt;
}

export function disposePwaInstallPrompt(): void {
  const wasInstalling = installing || showInstalling;
  clearLoadingTimer();
  activeRequestId = null;
  installing = false;
  showInstalling = false;
  if (listening && typeof window !== 'undefined') {
    window.removeEventListener('beforeinstallprompt', onBeforeInstall);
    window.removeEventListener('appinstalled', onAppInstalled);
  }
  listening = false;
  if (wasInstalling) {
    emitChange();
  }
}

export function subscribePwaInstallPrompt(listener: Listener): () => void {
  initPwaInstallPrompt();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPwaInstallPromptSnapshot(): PwaInstallPromptSnapshot {
  return snapshot;
}

export function getPwaInstallPromptServerSnapshot(): PwaInstallPromptSnapshot {
  return INITIAL_SNAPSHOT;
}

export function dismissPwaInstallError(): void {
  if (error === null) return;
  error = null;
  emitChange();
}

export function dismissPwaInstallNotice(): void {
  if (notice === null) return;
  notice = null;
  emitChange();
}

export async function triggerPwaInstall(): Promise<void> {
  if (installing || installed || !deferredPrompt) {
    return;
  }

  const promptEvent = deferredPrompt;
  deferredPrompt = null;

  const reqId = ++requestSeq;
  activeRequestId = reqId;
  installing = true;
  showInstalling = false;
  error = null;
  notice = null;

  clearLoadingTimer();
  loadingTimer = setTimeout(() => {
    loadingTimer = null;
    if (activeRequestId !== reqId || !installing) {
      return;
    }
    showInstalling = true;
    emitChange();
  }, PWA_INSTALL_LOADING_DELAY_MS);

  emitChange();

  try {
    const promptPromise = promptEvent.prompt();
    await promptPromise;
    const choice = await promptEvent.userChoice;
    if (activeRequestId !== reqId) {
      return;
    }
    clearLoadingTimer();
    activeRequestId = null;
    installing = false;
    showInstalling = false;
    if (choice?.outcome === 'accepted') {
      if (deferredPrompt !== null) {
        installed = false;
        notice = null;
      } else {
        installed = true;
        notice = INSTALL_ACCEPTED_NOTICE;
      }
      error = null;
    } else {
      notice = INSTALL_DISMISSED_NOTICE;
      error = null;
    }
    emitChange();
  } catch (err) {
    if (activeRequestId !== reqId) {
      return;
    }
    clearLoadingTimer();
    activeRequestId = null;
    installing = false;
    showInstalling = false;
    error = formatUiError(err, INSTALL_ERROR_FALLBACK);
    notice = null;
    emitChange();
  }
}

export function resetPwaInstallPromptForTest(): void {
  disposePwaInstallPrompt();
  deferredPrompt = null;
  installing = false;
  showInstalling = false;
  installed = false;
  notice = null;
  error = null;
  requestSeq = 0;
  emitChange();
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    disposePwaInstallPrompt();
  });
}
