import { Component, type ErrorInfo, type ReactNode } from 'react';
import { copyTextToClipboard } from '../../lib/mobileTouch';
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
  componentStack: string | null;
  retryCount: number;
  copyState: 'idle' | 'ok' | 'fail';
  copying: boolean;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  private mounted = true;
  private copyingInFlight = false;
  private copySeq = 0;
  private copyResetTimer: number | null = null;

  override state: ErrorBoundaryState = {
    error: null,
    componentStack: null,
    retryCount: 0,
    copyState: 'idle',
    copying: false,
  };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return {
      error,
      copyState: 'idle',
      copying: false,
    };
  }

  override componentDidMount(): void {
    this.mounted = true;
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(
      `[ErrorBoundary${this.props.scopeLabel ? `:${this.props.scopeLabel}` : ''}]`,
      error,
      info.componentStack,
    );
    const trimmedStack = info.componentStack?.trim() || null;
    if (this.mounted && trimmedStack !== this.state.componentStack) {
      this.setState({ componentStack: trimmedStack });
    }
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey) {
      this.copySeq += 1;
      this.copyingInFlight = false;
      this.clearCopyResetTimer();
      if (
        this.state.error !== null ||
        this.state.componentStack !== null ||
        this.state.retryCount !== 0 ||
        this.state.copyState !== 'idle' ||
        this.state.copying
      ) {
        this.setState({
          error: null,
          componentStack: null,
          retryCount: 0,
          copyState: 'idle',
          copying: false,
        });
      }
    }
  }

  override componentWillUnmount(): void {
    this.mounted = false;
    this.copySeq += 1;
    this.copyingInFlight = false;
    this.clearCopyResetTimer();
  }

  private clearCopyResetTimer(): void {
    if (this.copyResetTimer !== null) {
      window.clearTimeout(this.copyResetTimer);
      this.copyResetTimer = null;
    }
  }

  private handleReset = () => {
    this.copySeq += 1;
    this.copyingInFlight = false;
    this.clearCopyResetTimer();
    this.setState((prev) => ({
      error: null,
      componentStack: null,
      retryCount: prev.retryCount + 1,
      copyState: 'idle',
      copying: false,
    }));
  };

  private handleCopyDetails = async () => {
    if (this.copyingInFlight || !this.state.error) return;
    const seq = ++this.copySeq;
    this.copyingInFlight = true;
    this.clearCopyResetTimer();

    const { error, componentStack } = this.state;
    const scope = this.props.scopeLabel || (this.props.fullPage ? 'FullPage' : 'Panel');
    const reportLines = [
      `Scope: ${scope}`,
      `Error: ${error.name ? `${error.name}: ` : ''}${error.message || '未知运行时错误'}`,
    ];
    if (error.stack?.trim()) {
      reportLines.push('', 'Stack:', error.stack.trim());
    }
    if (componentStack) {
      reportLines.push('', 'Component Stack:', componentStack);
    }
    const report = reportLines.join('\n');

    if (this.mounted && this.copySeq === seq) {
      this.setState({ copying: true });
    }

    try {
      const ok = await copyTextToClipboard(report);
      if (!this.mounted || this.copySeq !== seq) return;
      this.setState({ copyState: ok ? 'ok' : 'fail' });
      this.copyResetTimer = window.setTimeout(
        () => {
          this.copyResetTimer = null;
          if (this.mounted && this.copySeq === seq) {
            this.setState({ copyState: 'idle' });
          }
        },
        ok ? 2200 : 3200,
      );
    } catch {
      if (!this.mounted || this.copySeq !== seq) return;
      this.setState({ copyState: 'fail' });
      this.copyResetTimer = window.setTimeout(() => {
        this.copyResetTimer = null;
        if (this.mounted && this.copySeq === seq) {
          this.setState({ copyState: 'idle' });
        }
      }, 3200);
    } finally {
      if (this.copySeq === seq) {
        this.copyingInFlight = false;
        if (this.mounted) {
          this.setState({ copying: false });
        }
      }
    }
  };

  override render() {
    const { error, componentStack, retryCount, copyState, copying } = this.state;
    if (!error) {
      return this.props.children;
    }

    const { fullPage, scopeLabel } = this.props;
    const title = scopeLabel ? `「${scopeLabel}」渲染时出现异常` : '页面渲染出现异常';
    const stackText =
      [
        error.stack?.trim(),
        componentStack ? `Component Stack:\n${componentStack}` : '',
      ]
        .filter(Boolean)
        .join('\n\n') || `${error.name || 'Error'}: ${error.message || '未知运行时错误'}`;

    const copyLabel =
      copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制错误详情';
    const copyStatusAnnouncement =
      copyState === 'ok'
        ? '已复制错误详情到剪贴板'
        : copyState === 'fail'
          ? '复制错误详情失败，请手动展开技术堆栈复制'
          : '';

    return (
      <div className={`cc-error-boundary ${fullPage ? 'is-fullpage' : 'is-inline'}`}>
        <div className="cc-error-boundary-card">
          <Banner tone="error">
            <div className="cc-error-boundary-title">{title}</div>
            <div className="cc-error-boundary-msg mono">
              {error.message || '未知运行时错误'}
            </div>
          </Banner>

          {retryCount > 0 && (
            <div className="cc-error-boundary-hint">
              已连续恢复失败 {retryCount} 次，建议刷新页面以重置运行环境。
            </div>
          )}

          <details className="cc-error-boundary-details">
            <summary className="cc-error-boundary-summary">查看技术堆栈详情</summary>
            <pre className="cc-error-boundary-stack mono">{stackText}</pre>
          </details>

          <div className="cc-error-boundary-actions">
            <Button
              type="button"
              variant={fullPage ? 'primary' : 'default'}
              size="sm"
              onClick={this.handleReset}
            >
              {fullPage ? '尝试恢复' : '重新渲染此面板'}
            </Button>
            {fullPage && (
              <Button type="button" size="sm" onClick={() => window.location.reload()}>
                刷新页面
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={copying}
              className={`cc-error-boundary-copy-btn${copyState === 'ok' ? ' is-ok' : copyState === 'fail' ? ' is-fail' : ''}`}
              onClick={() => void this.handleCopyDetails()}
            >
              {copyLabel}
            </Button>
          </div>

          <span className="cc-sr-only" role="status" aria-live="polite">
            {copyStatusAnnouncement}
          </span>
        </div>
      </div>
    );
  }
}
