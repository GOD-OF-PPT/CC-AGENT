import { useState } from 'react';
import {
  BrainIcon,
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  ContrastIcon,
  CopyIcon,
  MoonIcon,
  ServerIcon,
  ShieldIcon,
  SunIcon,
} from '../../../components/ui/icons';
import { Banner, Button } from '../../../components/ui/primitives';
import {
  getThemePresetDefinition,
  THEME_PRESETS,
  type ThemeMode,
  type ThemePreset,
} from '../../../lib/theme';
import '../../../features/modals/settings-modal.css';
import './settings-batch3-ab.css';

const SHORTCUT_ITEMS = [
  { title: '全局跳转与搜索', desc: '速切会话、打开文件或动作', kbd: 'Ctrl+J / Ctrl+K' },
  { title: '收起 / 展开会话侧栏', desc: '快速切换聚焦与浏览空间', kbd: 'Ctrl+B' },
  { title: '独立设置弹窗', desc: '任意工作区呼出设置控制台', kbd: 'Ctrl+,' },
  { title: '快捷键与触发器全表', desc: '查看所有编辑与导航快捷键', kbd: 'Ctrl+/' },
  { title: '暂存 / 恢复输入框草稿', desc: '多槽位暂存当前提示词与引用', kbd: 'Ctrl+S' },
  { title: '撤销结案或置顶', desc: '操作后 5 秒内一键撤回', kbd: 'Ctrl+Z' },
] as const;

const CONCISE_TAGLINE: Record<ThemePreset, string> = {
  classic: '敦煌白描莲台、泥金双界栏与温润经卷质感',
  song_zen: '南宋简笔圆相、茶灰素宣与汝窑天青气韵',
  monochrome: '纯净无彩色灰阶、利落轮廓与极简高对比',
};

function Batch3Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="v3-modal-card wide cc-set-modal" role="dialog" aria-label="设置中心">
      <div className="v3-modal-head">
        <h3 className="cc-set-head-title">设置中心</h3>
        <button type="button" className="v3-modal-close-btn" aria-label="关闭设置中心">
          <CloseIcon size={15} />
        </button>
      </div>
      <div className="v3-settings-layout">
        <nav className="v3-settings-nav cc-settings-nav" aria-label="设置分组">
          <button type="button" className="cc-settings-nav-item">
            <span className="cc-settings-nav-ic" aria-hidden="true"><BrainIcon size={15} /></span>
            <span className="cc-settings-nav-copy">
              <span className="cc-settings-nav-title-row">
                <span className="cc-settings-nav-title">模型与配额</span>
                <span className="cc-set-nav-count mono">3 启用</span>
              </span>
            </span>
          </button>
          <button type="button" className="cc-settings-nav-item">
            <span className="cc-settings-nav-ic" aria-hidden="true"><ServerIcon size={15} /></span>
            <span className="cc-settings-nav-copy">
              <span className="cc-settings-nav-title-row">
                <span className="cc-settings-nav-title">宿主机与连接</span>
                <span className="cc-set-nav-count mono">2/3</span>
              </span>
            </span>
          </button>
          <button type="button" className="cc-settings-nav-item active" aria-current="page">
            <span className="cc-settings-nav-ic" aria-hidden="true"><ContrastIcon size={15} /></span>
            <span className="cc-settings-nav-copy">
              <span className="cc-settings-nav-title-row">
                <span className="cc-settings-nav-title">外观与偏好</span>
              </span>
            </span>
          </button>
          <button type="button" className="cc-settings-nav-item">
            <span className="cc-settings-nav-ic" aria-hidden="true"><ShieldIcon size={15} /></span>
            <span className="cc-settings-nav-copy">
              <span className="cc-settings-nav-title-row">
                <span className="cc-settings-nav-title">安全与审计</span>
              </span>
            </span>
          </button>
        </nav>
        <div className="v3-settings-content" data-visual-overflow-boundary="1">
          {children}
        </div>
      </div>
    </div>
  );
}

function FlattenedPwaGuide() {
  const [copied, setCopied] = useState(false);
  return (
    <div className="b3-pwa-body">
      <Banner tone="info">
        在桌面 Chrome / Edge 地址栏右侧点击安装图标，或在手机浏览器打开下方地址即可安装为独立 PWA 应用。
      </Banner>
      <ol className="b3-pwa-steps">
        <li>
          <strong>在支持 PWA 的浏览器中打开控制台地址</strong>
          <div className="b3-pwa-url-row">
            <div className="b3-pwa-url-box mono">https://cloud.cc-agent.example.com</div>
            <Button type="button" size="sm" onClick={() => setCopied(true)}>
              {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}{' '}
              {copied ? '已复制' : '复制'}
            </Button>
          </div>
        </li>
        <li>
          <strong>点击地址栏右侧「安装」图标（或菜单 → 安装 CC-AGENT）</strong>
          <div className="cc-set-section-sub">
            确认应用名称为 <code className="cc-inline-code">CC-AGENT</code> 即可生成独立桌面图标。
          </div>
        </li>
        <li>
          <strong>从桌面图标启动，并在「安全与审计」绑定设备 Passkey</strong>
          <div className="cc-set-section-sub">
            独立模式下支持全屏手势审批与 Web Push 实时推送通知。
          </div>
        </li>
      </ol>
    </div>
  );
}

export interface Batch3ProposalProps {
  openPwaGuide?: boolean;
}

/* ============================================================================
 * 方案 A：精致单页呼吸画廊（顶栏明暗快切 + 3 列迷你界面预览卡 + 扁平快捷键 + 底部 PWA）
 * ============================================================================ */
export function Batch3PlanAModal({ openPwaGuide = false }: Batch3ProposalProps) {
  const [preset, setPreset] = useState<ThemePreset>(() => {
    const raw = document.documentElement.getAttribute('data-theme-preset');
    return raw === 'classic' || raw === 'monochrome' ? raw : 'song_zen';
  });
  const [mode, setMode] = useState<ThemeMode>(() =>
    document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark',
  );
  const [pwaOpen, setPwaOpen] = useState(openPwaGuide);
  const activeDef = getThemePresetDefinition(preset);

  return (
    <Batch3Shell>
      <div className="b3-pane">
        {/* Merged Single-Row Header + Day/Night Segmented Switch */}
        <div className="cc-set-toolbar">
          <div style={{ minWidth: 0 }}>
            <h2 className="cc-set-section-title">外观与偏好</h2>
            <span className="cc-set-section-sub">
              {activeDef.name} · {mode === 'light' ? activeDef.lightLabel : activeDef.darkLabel}
            </span>
          </div>
          <div className="b3-mode-seg" role="group" aria-label="日夜明暗切换">
            <button
              type="button"
              aria-pressed={mode === 'light'}
              className={`b3-mode-btn${mode === 'light' ? ' is-active' : ''}`}
              onClick={() => setMode('light')}
            >
              <SunIcon size={13} />
              <span>浅色 · {activeDef.lightLabel}</span>
            </button>
            <button
              type="button"
              aria-pressed={mode === 'dark'}
              className={`b3-mode-btn${mode === 'dark' ? ' is-active' : ''}`}
              onClick={() => setMode('dark')}
            >
              <MoonIcon size={13} />
              <span>深色 · {activeDef.darkLabel}</span>
            </button>
          </div>
        </div>

        {/* 3-Column Miniature UI Canvas Theme Cards */}
        <div className="b3a-theme-grid" role="radiogroup" aria-label="选择视觉主题风格">
          {THEME_PRESETS.map((p) => {
            const isActive = p.id === preset;
            const sw = mode === 'light' ? p.swatches.light : p.swatches.dark;
            return (
              <button
                key={p.id}
                type="button"
                role="radio"
                aria-checked={isActive}
                className={`b3a-theme-card${isActive ? ' is-active' : ''}`}
                onClick={() => setPreset(p.id)}
              >
                <div className="b3-mini-canvas" aria-hidden="true">
                  <div className="b3-mini-rail" style={{ background: sw[0] }}>
                    <span className="b3-mini-bar" style={{ background: sw[2] }} />
                    <span className="b3-mini-bar is-short" style={{ background: sw[3] }} />
                    <span className="b3-mini-bar is-short" style={{ background: sw[3] }} />
                  </div>
                  <div className="b3-mini-main" style={{ background: sw[1] }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <span className="b3-mini-bar" style={{ background: sw[3], width: '74%' }} />
                      <span className="b3-mini-bar is-short" style={{ background: sw[3] }} />
                    </div>
                    <span className="b3-mini-pill" style={{ background: sw[2] }} />
                  </div>
                </div>

                <div className="b3a-card-head">
                  <span className="b3a-card-name">{p.name}</span>
                  {isActive && (
                    <span className="b3a-card-active">
                      <CheckIcon size={12} /> 使用中
                    </span>
                  )}
                </div>

                <span className="b3a-card-desc">{CONCISE_TAGLINE[p.id]}</span>

                <div className="b3a-swatch-row">
                  <span>双境色板</span>
                  <span className="b3-dots" aria-hidden="true">
                    <span className="b3-dot" style={{ background: p.swatches.light[1] }} />
                    <span className="b3-dot" style={{ background: p.swatches.light[2] }} />
                    <span className="b3-dot" style={{ background: p.swatches.dark[1] }} />
                    <span className="b3-dot" style={{ background: p.swatches.dark[2] }} />
                  </span>
                </div>
              </button>
            );
          })}
        </div>

        {/* Flattened Shortcuts Directory */}
        <div className="cc-set-section-stack" style={{ gap: 8 }}>
          <div className="cc-set-section-head">
            <h3 className="cc-set-section-title" style={{ fontSize: 14 }}>高频全局快捷键</h3>
            <button type="button" className="cc-set-act-btn">
              查看完整快捷键表 (Ctrl+/)
            </button>
          </div>
          <div className="b3-kbd-surface">
            {SHORTCUT_ITEMS.map((sc) => (
              <div key={sc.kbd} className="b3-kbd-cell">
                <div className="b3-kbd-copy">
                  <span className="b3-kbd-title">{sc.title}</span>
                  <span className="b3-kbd-desc">{sc.desc}</span>
                </div>
                <span className="b3-kbd-chip mono">{sc.kbd}</span>
              </div>
            ))}
          </div>
        </div>

        {/* Quiet Collapsible PWA Guide */}
        <section className="b3-pwa-surface">
          <button
            type="button"
            className="b3-pwa-head"
            aria-expanded={pwaOpen}
            onClick={() => setPwaOpen((v) => !v)}
          >
            <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <ChevronRightIcon size={13} className={`v3-chev-svg ${pwaOpen ? 'open' : ''}`} />
              <span style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
                <strong style={{ fontSize: 14, color: 'var(--text-1)' }}>
                  安装为手机 / 桌面应用（PWA 主屏幕）
                </strong>
                <span className="cc-set-section-sub">
                  全屏无地址栏、设备 Passkey 登录与 Web Push 通知
                </span>
              </span>
            </span>
            <span className="cc-set-dir-meta-num mono">{pwaOpen ? '收起' : '展开'}</span>
          </button>
          {pwaOpen && <FlattenedPwaGuide />}
        </section>
      </div>
    </Batch3Shell>
  );
}

/* ============================================================================
 * 方案 B：对称双子页签工作台（主题与快捷键 / 应用安装 PWA）+ 宽幅双境拼镜陈列条
 * ============================================================================ */
export function Batch3PlanBModal({ openPwaGuide = false }: Batch3ProposalProps) {
  const [subTab, setSubTab] = useState<'theme' | 'pwa'>(openPwaGuide ? 'pwa' : 'theme');
  const [preset, setPreset] = useState<ThemePreset>(() => {
    const raw = document.documentElement.getAttribute('data-theme-preset');
    return raw === 'classic' || raw === 'monochrome' ? raw : 'song_zen';
  });
  const [mode, setMode] = useState<ThemeMode>(() =>
    document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark',
  );
  const activeDef = getThemePresetDefinition(preset);

  return (
    <Batch3Shell>
      <div className="b3-pane">
        {/* Symmetric 2-Subtab Toolbar + Persistent Compact Day/Night Toggle */}
        <div className="cc-set-toolbar">
          <div className="cc-settings-subtabs" role="tablist" aria-label="外观与偏好子页面">
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'theme'}
              className={`cc-settings-subtab${subTab === 'theme' ? ' active' : ''}`}
              onClick={() => setSubTab('theme')}
            >
              <span>主题与快捷键</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'pwa'}
              className={`cc-settings-subtab${subTab === 'pwa' ? ' active' : ''}`}
              onClick={() => setSubTab('pwa')}
            >
              <span>安装为应用 (PWA)</span>
            </button>
          </div>

          <div className="b3-mode-seg" role="group" aria-label="日夜明暗切换">
            <button
              type="button"
              aria-pressed={mode === 'light'}
              className={`b3-mode-btn${mode === 'light' ? ' is-active' : ''}`}
              onClick={() => setMode('light')}
            >
              <SunIcon size={13} />
              <span>浅色</span>
            </button>
            <button
              type="button"
              aria-pressed={mode === 'dark'}
              className={`b3-mode-btn${mode === 'dark' ? ' is-active' : ''}`}
              onClick={() => setMode('dark')}
            >
              <MoonIcon size={13} />
              <span>深色</span>
            </button>
          </div>
        </div>

        {subTab === 'theme' && (
          <>
            {/* Horizontal Split-Mirror Light/Dark Theme List */}
            <div className="b3b-theme-list" role="radiogroup" aria-label="选择视觉主题风格">
              {THEME_PRESETS.map((p) => {
                const isActive = p.id === preset;
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="radio"
                    aria-checked={isActive}
                    className={`b3b-theme-row${isActive ? ' is-active' : ''}`}
                    onClick={() => setPreset(p.id)}
                  >
                    <div className="b3b-split-preview" aria-hidden="true">
                      <div className="b3b-half" style={{ background: p.swatches.light[1] }}>
                        <span className="b3-mini-bar" style={{ background: p.swatches.light[3], width: '75%' }} />
                        <span className="b3-mini-pill" style={{ background: p.swatches.light[2], width: 20 }} />
                      </div>
                      <div className="b3b-half" style={{ background: p.swatches.dark[1] }}>
                        <span className="b3-mini-bar" style={{ background: p.swatches.dark[3], width: '75%' }} />
                        <span className="b3-mini-pill" style={{ background: p.swatches.dark[2], width: 20 }} />
                      </div>
                    </div>

                    <div className="b3b-row-copy">
                      <div className="b3b-row-title">
                        <strong className="b3a-card-name">{p.name}</strong>
                        <span className="b3b-row-en">
                          {p.lightLabel} / {p.darkLabel}
                        </span>
                      </div>
                      <span className="b3a-card-desc">{p.tagline}</span>
                    </div>

                    <span className={isActive ? 'b3a-card-active' : 'cc-set-dir-meta-num'}>
                      {isActive ? (
                        <>
                          <CheckIcon size={12} /> 使用中
                        </>
                      ) : (
                        '选用'
                      )}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="cc-set-section-stack" style={{ gap: 8 }}>
              <div className="cc-set-section-head">
                <h3 className="cc-set-section-title" style={{ fontSize: 14 }}>高频全局快捷键</h3>
                <button type="button" className="cc-set-act-btn">
                  查看完整快捷键表 (Ctrl+/)
                </button>
              </div>
              <div className="b3-kbd-surface">
                {SHORTCUT_ITEMS.map((sc) => (
                  <div key={sc.kbd} className="b3-kbd-cell">
                    <div className="b3-kbd-copy">
                      <span className="b3-kbd-title">{sc.title}</span>
                      <span className="b3-kbd-desc">{sc.desc}</span>
                    </div>
                    <span className="b3-kbd-chip mono">{sc.kbd}</span>
                  </div>
                ))}
              </div>
            </div>
          </>
        )}

        {subTab === 'pwa' && (
          <section className="b3-pwa-surface">
            <div style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 2 }}>
              <strong style={{ fontSize: 15, color: 'var(--text-1)' }}>
                安装为手机 / 桌面独立应用 (PWA)
              </strong>
              <span className="cc-set-section-sub">
                当前主题「{activeDef.name}」自动同步系统状态栏与主屏幕独立窗口色
              </span>
            </div>
            <FlattenedPwaGuide />
          </section>
        )}
      </div>
    </Batch3Shell>
  );
}
