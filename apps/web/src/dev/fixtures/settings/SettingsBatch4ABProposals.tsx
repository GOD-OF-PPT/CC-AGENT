import { useMemo, useState } from 'react';
import type { AuditLogItem, CredentialItem } from '../../../lib/api';
import {
  BrainIcon,
  CloseIcon,
  ContrastIcon,
  KeyIcon,
  LogoutIcon,
  RefreshIcon,
  ServerIcon,
  ShieldIcon,
} from '../../../components/ui/icons';
import { Button } from '../../../components/ui/primitives';
import { fixtureUser } from './settingsFixtureData';
import '../../../features/modals/settings-modal.css';
import './settings-batch4-ab.css';

function kindLabel(c: CredentialItem): { text: string; warn?: boolean } {
  if (c.kind === 'passkey') return { text: 'Passkey' };
  if (c.kind === 'totp') return { text: 'TOTP 动态码' };
  const rem = c.remainingRecoveryCodes ?? 0;
  return { text: `恢复码 · 剩余 ${rem} 个`, warn: rem <= 3 };
}

function actionTone(action: string): 'ok' | 'warn' | 'alert' | 'soft' {
  if (/revoke|delete|fail|error/i.test(action)) return 'alert';
  if (/approve|update|clear/i.test(action)) return 'warn';
  if (/passkey|pair|login|verify/i.test(action)) return 'ok';
  return 'soft';
}

function Batch4Shell({ children }: { children: React.ReactNode }) {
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
          <button type="button" className="cc-settings-nav-item">
            <span className="cc-settings-nav-ic" aria-hidden="true"><ContrastIcon size={15} /></span>
            <span className="cc-settings-nav-copy">
              <span className="cc-settings-nav-title-row">
                <span className="cc-settings-nav-title">外观与偏好</span>
              </span>
            </span>
          </button>
          <button type="button" className="cc-settings-nav-item active" aria-current="page">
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

export interface Batch4ProposalProps {
  credentials: CredentialItem[];
  auditLogs: AuditLogItem[];
  initialSubTab?: 'creds' | 'audit';
}

/* ============================================================================
 * 方案 A：对称双子页签安全控制台（凭证与会话 / 只读审计日志 · 4/4 Tab 全统一）
 * ============================================================================ */
export function Batch4PlanAModal({
  credentials,
  auditLogs,
  initialSubTab = 'creds',
}: Batch4ProposalProps) {
  const [subTab, setSubTab] = useState<'creds' | 'audit'>(initialSubTab);
  const [label, setLabel] = useState('');
  const [query, setQuery] = useState('');
  const [catFilter, setCatFilter] = useState<'all' | 'auth' | 'host' | 'other'>('all');
  const [auditLimit, setAuditLimit] = useState(8);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const filteredLogs = useMemo(() => {
    const q = query.trim().toLowerCase();
    return auditLogs.filter((l) => {
      if (catFilter === 'auth' && !l.action.startsWith('auth.')) return false;
      if (catFilter === 'host' && !l.action.startsWith('host.')) return false;
      if (catFilter === 'other' && (l.action.startsWith('auth.') || l.action.startsWith('host.'))) return false;
      if (!q) return true;
      return (
        l.action.toLowerCase().includes(q) ||
        l.actor.toLowerCase().includes(q) ||
        (l.targetId ?? '').toLowerCase().includes(q) ||
        (l.ip ?? '').toLowerCase().includes(q)
      );
    });
  }, [auditLogs, query, catFilter]);

  const visibleLogs = filteredLogs.slice(0, auditLimit);

  return (
    <Batch4Shell>
      <div className="b4-pane">
        {/* Symmetric 2-Subtab Toolbar (Matches Tab 1 / 2 / 3) */}
        <div className="cc-set-toolbar">
          <div className="cc-settings-subtabs" role="tablist" aria-label="安全与审计子页面">
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'creds'}
              className={`cc-settings-subtab${subTab === 'creds' ? ' active' : ''}`}
              onClick={() => setSubTab('creds')}
            >
              <span>凭证与会话</span>
              <span className="cc-set-subtab-num mono">{credentials.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'audit'}
              className={`cc-settings-subtab${subTab === 'audit' ? ' active' : ''}`}
              onClick={() => setSubTab('audit')}
            >
              <span>只读审计日志</span>
              <span className="cc-set-subtab-num mono">{auditLogs.length}</span>
            </button>
          </div>
          <div className="cc-set-toolbar-actions">
            <Button type="button" size="sm" variant="ghost">
              <RefreshIcon size={12} /> 刷新
            </Button>
          </div>
        </div>

        {subTab === 'creds' && (
          <>
            <form className="b4-add-bar" onSubmit={(e) => e.preventDefault()}>
              <input
                className="cc-set-b2-input"
                aria-label="新设备名称"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="新设备名称（如 iPhone Face ID / MacBook Touch ID）"
              />
              <Button type="submit" size="sm" variant="primary">
                <KeyIcon size={13} /> 添加 Passkey
              </Button>
            </form>

            <div className="cc-set-dir-surface">
              {credentials.slice(0, 10).map((c) => {
                const kl = kindLabel(c);
                return (
                  <div key={c.id} className="b4-cred-row">
                    <div className="b4-cred-lead">
                      <span
                        className={`cc-set-sig ${kl.warn ? 'is-warn' : c.kind === 'passkey' ? 'is-ok' : 'is-soft'}`}
                        aria-hidden="true"
                      >
                        {kl.warn ? '▲' : c.kind === 'passkey' ? '●' : '○'}
                      </span>
                      <div className="cc-set-dir-body">
                        <div className="b4-cred-title-line">
                          <strong className="b4-cred-name">{c.label}</strong>
                          <span className={`b4-cred-kind mono${kl.warn ? ' is-warn' : ''}`}>
                            {kl.text}
                          </span>
                        </div>
                        <span className="cc-set-dir-meta-num mono">
                          {c.kind === 'recovery_codes'
                            ? '用于所有设备不可用时的紧急恢复'
                            : `绑定于 ${new Date(c.createdAt).toLocaleDateString('zh-CN')}`}
                        </span>
                      </div>
                    </div>
                    {c.kind === 'passkey' && (
                      <button type="button" className="cc-set-act-btn is-danger">
                        移除
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="b4-session-strip">
              <div style={{ minWidth: 0, flex: '1 1 200px' }}>
                <strong style={{ fontSize: 14, color: 'var(--text-1)' }}>
                  当前登录会话 · {fixtureUser.displayName} (@{fixtureUser.username})
                </strong>
                <div className="cc-set-section-sub">
                  退出仅清除本设备会话，运行中的宿主机任务不受影响。
                </div>
              </div>
              <Button type="button" size="sm" variant="danger">
                <LogoutIcon size={13} /> 退出登录
              </Button>
            </div>
          </>
        )}

        {subTab === 'audit' && (
          <>
            <div className="cc-set-filter-bar">
              <input
                className="cc-set-search-input"
                aria-label="筛选审计日志"
                placeholder="筛选操作、目标、详情或 IP…"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setAuditLimit(8);
                }}
              />
              <div className="cc-set-filter-pills" role="group" aria-label="按审计类别筛选">
                {(
                  [
                    ['all', '全部'],
                    ['auth', '认证'],
                    ['host', '宿主机'],
                    ['other', '渠道与配额'],
                  ] as const
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    className={`cc-set-pill-btn${catFilter === k ? ' is-active' : ''}`}
                    aria-pressed={catFilter === k}
                    onClick={() => {
                      setCatFilter(k);
                      setAuditLimit(8);
                    }}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
              <span className="cc-set-count-meta mono">{filteredLogs.length} 条</span>
            </div>

            <div className="cc-set-dir-surface">
              {visibleLogs.map((log) => {
                const tone = actionTone(log.action);
                const open = expandedId === log.id;
                return (
                  <div key={log.id} className="b4-audit-row">
                    <div className="b4-audit-top">
                      <span className="b4-audit-action mono">
                        <span className={`cc-set-sig is-${tone}`} aria-hidden="true">
                          {tone === 'alert' ? '!' : tone === 'warn' ? '▲' : '●'}
                        </span>
                        <span>{log.action}</span>
                      </span>
                      <span className="b4-audit-time mono">
                        {new Date(log.createdAt).toLocaleString('zh-CN', { hour12: false })}
                      </span>
                    </div>
                    <div className="b4-audit-bottom mono">
                      <span className="b4-audit-meta-text">
                        {log.actor} · {log.targetType}
                        {log.targetId ? `/${log.targetId.slice(0, 14)}` : ''} · {log.ip || '—'}
                      </span>
                      <button
                        type="button"
                        className="cc-set-act-btn"
                        aria-expanded={open}
                        onClick={() => setExpandedId(open ? null : log.id)}
                      >
                        {open ? '收起详情' : '详情'}
                      </button>
                    </div>
                    {open && log.detail && (
                      <pre className="b4-audit-pre mono">{JSON.stringify(log.detail, null, 2)}</pre>
                    )}
                  </div>
                );
              })}
            </div>

            {filteredLogs.length > auditLimit && (
              <div className="cc-set-pager">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setAuditLimit((n) => n + 12)}
                >
                  显示更多（剩余 {filteredLogs.length - auditLimit} 条）
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </Batch4Shell>
  );
}

/* ============================================================================
 * 方案 B：全宽单页分层安全流（零子页签切换 · 顶栏登出直达 + 凭证可折叠 + 全宽审计）
 * ============================================================================ */
export function Batch4PlanBModal({ credentials, auditLogs }: Batch4ProposalProps) {
  const [label, setLabel] = useState('');
  const [showAllCreds, setShowAllCreds] = useState(false);
  const [query, setQuery] = useState('');
  const [auditLimit, setAuditLimit] = useState(8);

  const visibleCreds = showAllCreds ? credentials : credentials.slice(0, 5);
  const hiddenCreds = credentials.length - visibleCreds.length;
  const filteredLogs = query.trim()
    ? auditLogs.filter((l) => l.action.toLowerCase().includes(query.trim().toLowerCase()))
    : auditLogs;

  return (
    <Batch4Shell>
      <div className="b4-pane">
        <div className="cc-set-toolbar">
          <div style={{ minWidth: 0 }}>
            <h2 className="cc-set-section-title">安全与审计</h2>
            <span className="cc-set-section-sub">
              {fixtureUser.displayName} (@{fixtureUser.username}) · {credentials.length} 项凭证 · {auditLogs.length} 条只读记录
            </span>
          </div>
          <div className="cc-set-toolbar-actions">
            <Button type="button" size="sm" variant="ghost">
              <RefreshIcon size={12} /> 刷新
            </Button>
            <Button type="button" size="sm" variant="danger">
              <LogoutIcon size={12} /> 退出登录
            </Button>
          </div>
        </div>

        {/* Tier 1: Passkey & Credentials (Collapsed at 5 on stress) */}
        <div className="cc-set-section-stack" style={{ gap: 8 }}>
          <form className="b4-add-bar" onSubmit={(e) => e.preventDefault()}>
            <input
              className="cc-set-b2-input"
              aria-label="新设备名称"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="输入设备名以绑定新 Passkey（如 iPhone Face ID）"
            />
            <Button type="submit" size="sm" variant="primary">
              <KeyIcon size={13} /> 添加 Passkey
            </Button>
          </form>

          <div className="cc-set-dir-surface">
            {visibleCreds.map((c) => {
              const kl = kindLabel(c);
              return (
                <div key={c.id} className="b4-cred-row">
                  <div className="b4-cred-lead">
                    <span
                      className={`cc-set-sig ${kl.warn ? 'is-warn' : c.kind === 'passkey' ? 'is-ok' : 'is-soft'}`}
                      aria-hidden="true"
                    >
                      {kl.warn ? '▲' : c.kind === 'passkey' ? '●' : '○'}
                    </span>
                    <div className="cc-set-dir-body">
                      <div className="b4-cred-title-line">
                        <strong className="b4-cred-name">{c.label}</strong>
                        <span className={`b4-cred-kind mono${kl.warn ? ' is-warn' : ''}`}>
                          {kl.text}
                        </span>
                      </div>
                    </div>
                  </div>
                  {c.kind === 'passkey' && (
                    <button type="button" className="cc-set-act-btn is-danger">
                      移除
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          {hiddenCreds > 0 && (
            <div className="cc-set-pager">
              <Button type="button" size="sm" variant="ghost" onClick={() => setShowAllCreds(true)}>
                展开其余 {hiddenCreds} 项凭证
              </Button>
            </div>
          )}
        </div>

        {/* Tier 2: Full-Width Read-only Audit Logs */}
        <div className="cc-set-section-stack" style={{ gap: 8 }}>
          <div className="cc-set-section-head">
            <h3 className="cc-set-section-title" style={{ fontSize: 14 }}>不可篡改安全审计日志</h3>
            <span className="cc-set-count-meta mono">{filteredLogs.length} 条</span>
          </div>
          <div className="cc-set-filter-bar">
            <input
              className="cc-set-search-input"
              aria-label="筛选审计日志"
              placeholder="筛选操作、目标、详情或 IP…"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setAuditLimit(8);
              }}
            />
          </div>
          <div className="cc-set-dir-surface">
            {filteredLogs.slice(0, auditLimit).map((log) => {
              const tone = actionTone(log.action);
              return (
                <div key={log.id} className="b4-audit-row">
                  <div className="b4-audit-top">
                    <span className="b4-audit-action mono">
                      <span className={`cc-set-sig is-${tone}`} aria-hidden="true">
                        {tone === 'alert' ? '!' : tone === 'warn' ? '▲' : '●'}
                      </span>
                      <span>{log.action}</span>
                    </span>
                    <span className="b4-audit-time mono">
                      {new Date(log.createdAt).toLocaleString('zh-CN', { hour12: false })}
                    </span>
                  </div>
                  <div className="b4-audit-bottom mono">
                    <span className="b4-audit-meta-text">
                      {log.actor} · {log.targetType}
                      {log.targetId ? `/${log.targetId.slice(0, 14)}` : ''} · {log.ip || '—'}
                    </span>
                    <button type="button" className="cc-set-act-btn">
                      详情
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
          {filteredLogs.length > auditLimit && (
            <div className="cc-set-pager">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setAuditLimit((n) => n + 12)}
              >
                显示更多（剩余 {filteredLogs.length - auditLimit} 条）
              </Button>
            </div>
          )}
        </div>
      </div>
    </Batch4Shell>
  );
}
