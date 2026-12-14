import type { ButtonHTMLAttributes, ReactNode } from 'react';
import type { HarnessKind } from '@cc-agent/protocol';
import { MoonIcon, SunIcon } from './icons';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'default' | 'primary' | 'danger' | 'ghost';
  size?: 'md' | 'sm';
  block?: boolean;
}

export function Button({
  variant = 'default',
  size = 'md',
  block = false,
  className = '',
  ...props
}: ButtonProps) {
  const classes = [
    'cc-btn',
    variant === 'primary' ? 'cc-btn-primary' : '',
    variant === 'danger' ? 'cc-btn-danger' : '',
    variant === 'ghost' ? 'cc-btn-ghost' : '',
    size === 'sm' ? 'cc-btn-sm' : '',
    block ? 'cc-btn-block' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');
  return <button className={classes} {...props} />;
}

export function Card({
  title,
  subtitle,
  action,
  children,
  className = '',
}: {
  title?: string;
  subtitle?: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`cc-card ${className}`}>
      {(title || action) && (
        <div className="cc-card-header">
          <div>
            {title && <h2 className="cc-card-title">{title}</h2>}
            {subtitle && <p className="cc-card-subtitle">{subtitle}</p>}
          </div>
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

export function Badge({
  tone = 'default',
  children,
}: {
  tone?: 'default' | 'blue' | 'green' | 'amber' | 'red' | 'purple';
  children: ReactNode;
}) {
  const cls = tone === 'default' ? 'cc-badge' : `cc-badge cc-badge-${tone}`;
  return <span className={cls}>{children}</span>;
}

const HARNESS_META: Record<HarnessKind, { label: string; cls: string }> = {
  claude: { label: 'Claude', cls: 'cl' },
  codex: { label: 'Codex', cls: 'co' },
  droid: { label: 'Droid', cls: 'dr' },
  antigravity: { label: 'Antigravity', cls: 'an' },
  dsh: { label: 'DSH', cls: 'ds' },
  pty: { label: 'PTY', cls: 'co' },
};

export function HarnessBadge({ kind }: { kind: HarnessKind }) {
  const meta = HARNESS_META[kind] ?? { label: kind, cls: 'co' };
  return <span className={`cc-harness ${meta.cls}`}>{meta.label}</span>;
}

export function StatusDot({ status }: { status: 'online' | 'offline' | 'amber' | 'red' }) {
  return <span className={`cc-dot cc-dot-${status}`} />;
}

export function Banner({
  tone = 'info',
  children,
}: {
  tone?: 'info' | 'error' | 'amber' | 'green';
  children: ReactNode;
}) {
  return <div className={`cc-banner cc-banner-${tone}`}>{children}</div>;
}

export function ThemeToggle({
  theme,
  onToggle,
}: {
  theme: 'dark' | 'light';
  onToggle: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      onClick={onToggle}
      title={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
      aria-label="切换主题"
    >
      {theme === 'dark' ? <SunIcon size={15} /> : <MoonIcon size={15} />}
      <span>{theme === 'dark' ? '浅色' : '深色'}</span>
    </Button>
  );
}
