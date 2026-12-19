import { useMemo, useState } from 'react';
import { CheckIcon, CopyIcon } from '../../components/ui/icons';
import { Banner, Button, Card } from '../../components/ui/primitives';
import { copyTextToClipboard } from '../../lib/mobileTouch';

export function AddToHomeScreenGuide() {
  const [copied, setCopied] = useState(false);
  const { isStandalone, isIOS } = useMemo(() => {
    const nav = window.navigator as Navigator & { standalone?: boolean };
    const standalone =
      Boolean(nav.standalone) || window.matchMedia?.('(display-mode: standalone)').matches;
    const ios = /iPad|iPhone|iPod/.test(navigator.userAgent);
    return { isStandalone: standalone, isIOS: ios };
  }, []);

  const currentUrl = typeof window !== 'undefined' ? window.location.origin : '';

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, maxWidth: 720 }}>
      <div>
        <h3 className="v3-settings-group-title" style={{ margin: 0, fontSize: 13.5, color: 'var(--ink)' }}>
          添加到 iOS 主屏幕 (PWA)
        </h3>
        <p style={{ margin: '3px 0 0', fontSize: 12, color: 'var(--dim)' }}>
          安装为主屏幕独立应用后，可使用 Face ID Passkey 快速登录并接收 iOS Web Push 审批推送。
        </p>
      </div>

      {isStandalone ? (
        <Banner tone="green">
          当前已运行在独立 PWA（Standalone）模式下，可直接使用全屏体验与系统推送。
        </Banner>
      ) : (
        <Banner tone={isIOS ? 'amber' : 'info'}>
          {isIOS
            ? '检测到当前在 iOS Safari 标签页中打开，请按以下 3 步添加到主屏幕。'
            : '在 iPhone 上用 Safari 打开下方地址，即可安装为原生全屏体验的 PWA。'}
        </Banner>
      )}

      <Card title="3 步完成安装" subtitle="对齐 iOS 16.4+ Safari Web Push 要求">
        <ol style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 12, color: 'var(--text)' }}>
          <li>
            <strong style={{ color: 'var(--ink)' }}>用 iPhone Safari 打开控制台地址</strong>
            <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
              <div className="cc-code-block" style={{ flex: '1 1 180px', minWidth: 0, overflowWrap: 'anywhere' }}>
                {currentUrl}
              </div>
              <Button
                type="button"
                size="sm"
                onClick={async () => {
                  const ok = await copyTextToClipboard(currentUrl);
                  if (ok) {
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1800);
                  }
                }}
              >
                {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />} {copied ? '已复制' : '复制'}
              </Button>
            </div>
          </li>
          <li>
            <strong style={{ color: 'var(--ink)' }}>点击底部「分享」按钮，选择「添加到主屏幕」</strong>
            <div style={{ fontSize: 12, color: 'var(--dim)', marginTop: 3 }}>
              确认应用名称为 <code>CC-AGENT</code> 并点击右上角「添加」。
            </div>
          </li>
          <li>
            <strong style={{ color: 'var(--ink)' }}>从桌面图标启动，并在「设置」中绑定 iPhone Face ID Passkey</strong>
            <div style={{ fontSize: 12, color: 'var(--dim)', marginTop: 3 }}>
              独立模式下支持全屏手势审批与 iOS Web Push 实时推送通知。
            </div>
          </li>
        </ol>
      </Card>
    </div>
  );
}
