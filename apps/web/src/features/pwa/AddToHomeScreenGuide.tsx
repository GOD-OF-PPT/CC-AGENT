import { useMemo, useSyncExternalStore } from 'react';
import { CheckIcon, CopyIcon } from '../../components/ui/icons';
import { Banner, Button, FieldHint } from '../../components/ui/primitives';
import { useCopyFeedback } from '../../lib/shortcuts';
import {
  dismissPwaInstallError,
  dismissPwaInstallNotice,
  getPwaInstallPromptServerSnapshot,
  getPwaInstallPromptSnapshot,
  subscribePwaInstallPrompt,
  triggerPwaInstall,
} from './installPrompt';

export function AddToHomeScreenGuide({ embedded = false }: { embedded?: boolean } = {}) {
  const copyUrl = useCopyFeedback(2000);
  const installState = useSyncExternalStore(
    subscribePwaInstallPrompt,
    getPwaInstallPromptSnapshot,
    getPwaInstallPromptServerSnapshot,
  );

  const env = useMemo(() => {
    if (typeof window === 'undefined' || typeof navigator === 'undefined') {
      return {
        isStandalone: false,
        isIOS: false,
        isIOSSafari: false,
        isAndroid: false,
        inAppName: null as string | null,
        isInsecureContext: false,
      };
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
    const inAppName = /MicroMessenger/i.test(ua)
      ? '微信内置浏览器'
      : /\bQQ\//i.test(ua)
        ? 'QQ 内置浏览器'
        : /Lark|Feishu/i.test(ua)
          ? '飞书内置浏览器'
          : /DingTalk/i.test(ua)
            ? '钉钉内置浏览器'
            : null;
    const isInsecureContext = window.isSecureContext === false;
    return { isStandalone: standalone, isIOS, isIOSSafari, isAndroid, inAppName, isInsecureContext };
  }, []);

  const currentUrl = typeof window !== 'undefined' ? window.location.origin : '';

  const titleText = env.isIOS
    ? '添加到 iOS / iPadOS 主屏幕 (PWA)'
    : env.isAndroid
      ? '安装到 Android 主屏幕 (PWA)'
      : '安装为手机 / 桌面独立应用 (PWA)';

  return (
    <div className="cc-set-b3-pwa-guide">
      {!embedded && (
        <div>
          <h3 className="v3-settings-group-title" style={{ margin: 0, fontSize: 14, color: 'var(--text-1)' }}>
            {titleText}
          </h3>
          <p style={{ margin: '3px 0 0', fontSize: 12, color: 'var(--text-2)' }}>
            安装为独立应用后，可全屏无地址栏使用、绑定设备 Passkey 快速登录并接收系统推送审批通知。
          </p>
        </div>
      )}

      {env.isInsecureContext && (
        <Banner tone="amber">
          当前访问地址非安全上下文（非 HTTPS / localhost），浏览器将禁用 PWA 一键安装、Passkey 生物识别与 Web Push 通知。请通过 HTTPS 域名访问。
        </Banner>
      )}

      {env.inAppName && (
        <Banner tone="amber">
          检测到当前正在「{env.inAppName}」中打开，内置网页视图不支持添加到主屏幕或 Passkey。请点击右上角菜单选择「在系统浏览器中打开」，或复制下方地址前往 {env.isIOS ? 'Safari' : 'Chrome / 系统浏览器'} 打开。
        </Banner>
      )}

      {installState.error && (
        <Banner tone="error" onDismiss={dismissPwaInstallError}>
          {installState.error}
        </Banner>
      )}
      {installState.notice && (
        <Banner tone="info" onDismiss={dismissPwaInstallNotice}>
          {installState.notice}
        </Banner>
      )}

      {env.isStandalone ? (
        <Banner tone="green">
          当前已运行在独立 PWA（Standalone）模式下，可直接使用全屏体验与系统推送。
        </Banner>
      ) : installState.canInstall || installState.installing ? (
        <Banner tone="green">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <span>当前浏览器支持一键安装为独立应用窗口。</span>
            <Button
              type="button"
              size="sm"
              variant="primary"
              loading={installState.showInstalling}
              loadingLabel="安装中…"
              disabled={installState.installing}
              onClick={() => void triggerPwaInstall()}
            >
              立即安装应用
            </Button>
          </div>
        </Banner>
      ) : installState.installed ? (
        <Banner tone="green">
          已完成应用安装！可从桌面或主屏幕图标独立启动 CC-AGENT。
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

      <div className="cc-set-b3-pwa-steps-wrap">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <strong style={{ fontSize: 14, color: 'var(--text-1)' }}>
            {env.isIOS ? 'iOS / iPadOS 3 步安装指南' : '手机 / 桌面安装指南'}
          </strong>
          <span style={{ fontSize: 12, color: 'var(--text-2)' }}>
            {env.isIOS ? '对齐 iOS 16.4+ Safari Web Push 要求' : '支持 Chrome、Edge、Android 与 iOS Safari'}
          </span>
        </div>
        <ol
          style={{
            margin: 0,
            paddingLeft: 20,
            display: 'grid',
            gridTemplateColumns: 'minmax(0, 1fr)',
            gap: 10,
            fontSize: 12,
            color: 'var(--text-1)',
          }}
        >
          <li style={{ minWidth: 0 }}>
            <strong style={{ color: 'var(--text-1)' }}>
              {env.isIOS ? '用系统 Safari 打开控制台地址' : '在支持 PWA 的浏览器中打开控制台地址'}
            </strong>
            <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
              <div
                className="cc-code-block cc-set-b3-pwa-url mono"
                style={{ flex: '1 1 180px', minWidth: 0, overflowWrap: 'anywhere' }}
              >
                {currentUrl}
              </div>
              <Button
                type="button"
                size="sm"
                className={copyUrl.state === 'ok' ? 'is-ok' : copyUrl.state === 'fail' ? 'is-fail' : undefined}
                disabled={!currentUrl}
                onClick={() => void copyUrl.copy(currentUrl)}
              >
                {copyUrl.state === 'ok' ? <CheckIcon size={13} /> : <CopyIcon size={13} />}{' '}
                {copyUrl.state === 'ok' ? '已复制' : copyUrl.state === 'fail' ? '复制失败' : '复制'}
              </Button>
            </div>
            {copyUrl.state === 'fail' && (
              <FieldHint tone="error">剪贴板写入被拒绝，请长按或手动选中上方网址后复制。</FieldHint>
            )}
          </li>
          <li style={{ minWidth: 0 }}>
            <strong style={{ color: 'var(--text-1)' }}>
              {env.isIOS
                ? '点击底部「分享」按钮，选择「添加到主屏幕」'
                : env.isAndroid
                  ? '点击浏览器右上角「⋮」菜单，选择「安装应用」或「添加到主屏幕」'
                  : '点击地址栏右侧「安装」图标（或菜单 → 安装 CC-AGENT）'}
            </strong>
            <div style={{ fontSize: 12, color: 'var(--text-2)', marginTop: 3 }}>
              确认应用名称为 <code className="cc-inline-code">CC-AGENT</code> 并确认安装即可生成独立桌面图标。
            </div>
          </li>
          <li style={{ minWidth: 0 }}>
            <strong style={{ color: 'var(--text-1)' }}>从桌面图标启动，并在「安全与审计」绑定设备 Passkey</strong>
            <div style={{ fontSize: 12, color: 'var(--text-2)', marginTop: 3 }}>
              独立模式下支持全屏手势审批与 Web Push 实时推送通知。
            </div>
          </li>
        </ol>
      </div>
    </div>
  );
}
