import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Banner, Button } from './primitives';

export interface ErrorBoundaryProps {
  children: ReactNode;
  /** Optional reset trigger (e.g. active settings tab) that clears a caught error */
  resetKey?: string | number | null;
  /** Human-readable section name shown in the recovery banner */
  scopeLabel?: string;
  /** Full-page mode for top-level app crashes vs inline card mode for modal sections */
  fullPage?: boolean;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[ErrorBoundary${this.props.scopeLabel ? `:${this.props.scopeLabel}` : ''}]`, error, info.componentStack);
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleReset = () => {
    this.setState({ error: null });
  };

  override render() {
    const { error } = this.state;
    if (!error) {
      return this.props.children;
    }

    const title = this.props.scopeLabel
      ? `「${this.props.scopeLabel}」渲染时出现异常`
      : '页面渲染出现异常';

    if (this.props.fullPage) {
      return (
        <div
          style={{
            minHeight: '100dvh',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 24,
            background: 'var(--bg)',
            color: 'var(--ink)',
          }}
        >
          <div style={{ width: '100%', maxWidth: 480, display: 'grid', gap: 12 }}>
            <Banner tone="error">
              <div style={{ fontWeight: 600, marginBottom: 4 }}>{title}</div>
              <div className="mono" style={{ fontSize: 11.5, overflowWrap: 'anywhere' }}>
                {error.message || '未知运行时错误'}
              </div>
            </Banner>
            <div style={{ display: 'flex', gap: 8 }}>
              <Button type="button" variant="primary" size="sm" onClick={this.handleReset}>
                尝试恢复
              </Button>
              <Button type="button" size="sm" onClick={() => window.location.reload()}>
                刷新页面
              </Button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div style={{ display: 'grid', gap: 10, minWidth: 0, maxWidth: '100%' }}>
        <Banner tone="error">
          <div style={{ fontWeight: 600, marginBottom: 4 }}>{title}</div>
          <div className="mono" style={{ fontSize: 11.5, overflowWrap: 'anywhere' }}>
            {error.message || '未知运行时错误'}
          </div>
        </Banner>
        <div>
          <Button type="button" size="sm" onClick={this.handleReset}>
            重新渲染此面板
          </Button>
        </div>
      </div>
    );
  }
}
