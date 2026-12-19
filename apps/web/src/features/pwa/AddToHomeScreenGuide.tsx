import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckIcon, CopyIcon } from '../../components/ui/icons';
import { Banner, Button, Card } from '../../components/ui/primitives';
import { copyTextToClipboard } from '../../lib/mobileTouch';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export function AddToHomeScreenGuide() {
  const [copyState, setCopyState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [installing, setInstalling] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  const env = useMemo(() => {
    if (typeof window === 'undefined' || typeof navigator === 'undefined') {
      return { isStandalone: false, isIOS: false, isIOSSafari: false, isAndroid: false };
    }
    const nav = window.navigator as Navigator & { standalone?: boolean };
    const ua = navigator.userAgent || '';
    const standalone =
      Boolean(nav.standalone) || Boolean(window.matchMedia?.('(display-mode: standalone)').matches);
    const isIPadOS = navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1;
    const isIOS = /iPad|iPhone|iPod/.test(ua) || isIPadOS;
    const isIOSThirdParty = /CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
    const isIOSSafari = isIOS && !isIOSThirdParty && /Safari/i.test(ua);
    const isAndroid = /Android/i.test(ua);
    return { isStandalone: standalone, isIOS, isIOSSafari, isAndroid };
  }, []);

  useEffect(() => {
    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e as BeforeInstallPromptEvent);
    };
    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const currentUrl = typeof window !== 'undefined' ? window.location.origin : '';

  const handleCopyUrl = async () => {
    const ok = await copyTextToClipboard(currentUrl);
    setCopyState(ok ? 'ok' : 'fail');
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopyState('idle');
      copyTimerRef.current = null;
    }, 1800);
  };

  const handleNativeInstall = async () => {
    if (!installPrompt || installing) return;
    setInstalling(true);
    try {
      await installPrompt.prompt();
      const choice = await installPrompt.userChoice;
      if (choice.outcome === 'accepted') {
        setInstallPrompt(null);
      }
    } finally {
      setInstalling(false);
    }
  };

  const titleText = env.isIOS
    ? '添加到 iOS / iPadOS 主屏幕 (PWA)'
    : env.isAndroid
      ? '安装到 Android 主屏幕 (PWA)'
      : '安装为手机 / 桌面独立应用 (PWA)';

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, maxWidth: 720 }}>
      <div>
        <h3 className="v3-settings-group-title" style={{ margin: 0, fontSize: 13.5, color: 'var(--ink)' }}>
          {titleText}
        </h3>
        <p style={{ margin: '3px 0 0', fontSize: 12, color: 'var(--dim)' }}>
          安装为独立应用后，可全屏无地址栏使用、绑定设备 Passkey 快速登录并接收系统推送审批通知。
        </p>
      </div>

      {env.isStandalone ? (
        <Banner tone="green">
          当前已运行在独立 PWA（Standalone）模式下，可直接使用全屏体验与系统推送。
        </Banner>
      ) : installPrompt ? (
        <Banner tone="green">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <span>当前浏览器支持一键安装为独立应用窗口。</span>
            <Button type="button" size="sm" variant="primary" disabled={installing} onClick={() => void handleNativeInstall()}>
              {installing ? '安装中…' : '立即安装应用'}
            </Button>
          </div>
        </Banner>
      ) : (
        <Banner tone={env.isIOS ? 'amber' : 'info'}>
          {env.isIOSSafari
            ? '检测到当前在 iOS / iPadOS Safari 标签页中打开，请按以下 3 步添加到主屏幕。'
            : env.isIOS
              ? '检测到当前为 iOS 第三方浏览器（如 Chrome/Edge/Firefox），请复制下方地址并在系统 Safari 中打开后再添加到主屏幕。'
              : env.isAndroid
                ? '在 Android Chrome 右上角菜单点击「安装应用 / 添加到主屏幕」即可一键安装。'
                : '在桌面 Chrome / Edge 地址栏右侧点击安装图标，或在手机浏览器打开下方地址即可安装为 PWA。'}
        </Banner>
      )}

      <Card
        title={env.isIOS ? 'iOS / iPadOS 3 步安装指南' : '手机 / 桌面安装指南'}
        subtitle={env.isIOS ? '对齐 iOS 16.4+ Safari Web Push 要求' : '支持 Chrome、Edge、Android 与 iOS Safari'}
      >
        <ol style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 12, color: 'var(--text)' }}>
          <li>
            <strong style={{ color: 'var(--ink)' }}>
              {env.isIOS ? '用系统 Safari 打开控制台地址' : '在支持 PWA 的浏览器中打开控制台地址'}
            </strong>
            <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
              <div className="cc-code-block" style={{ flex: '1 1 180px', minWidth: 0, overflowWrap: 'anywhere' }}>
                {currentUrl}
              </div>
              <Button type="button" size="sm" onClick={() => void handleCopyUrl()}>
                {copyState === 'ok' ? <CheckIcon size={13} /> : <CopyIcon size={13} />}{' '}
                {copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制'}
              </Button>
            </div>
          </li>
          <li>
            <strong style={{ color: 'var(--ink)' }}>
              {env.isIOS
                ? '点击底部「分享」按钮，选择「添加到主屏幕」'
                : env.isAndroid
                  ? '点击浏览器右上角「⋮」菜单，选择「安装应用」或「添加到主屏幕」'
                  : '点击地址栏右侧「安装」图标（或菜单 → 安装 CC-AGENT）'}
            </strong>
            <div style={{ fontSize: 12, color: 'var(--dim)', marginTop: 3 }}>
              确认应用名称为 <code>CC-AGENT</code> 并确认安装即可生成独立桌面图标。
            </div>
          </li>
          <li>
            <strong style={{ color: 'var(--ink)' }}>从桌面图标启动，并在「安全与审计」绑定设备 Passkey</strong>
            <div style={{ fontSize: 12, color: 'var(--dim)', marginTop: 3 }}>
              独立模式下支持全屏手势审批与 Web Push 实时推送通知。
            </div>
          </li>
        </ol>
      </Card>
    </div>
  );
}
