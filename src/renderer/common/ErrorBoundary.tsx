/**
 * **通用 React 错误边界**（v5.1.7）。
 *
 * 防止任意弹窗/子页面运行期抛错导致整窗永久白屏：
 * 捕获后立即释放原生模态锁（避免 mpv 被永久隐藏）、记录错误摘要并提供一键恢复。
 */
import React from 'react';

interface ErrorBoundaryProps {
  readonly scope: 'app' | 'hud';
  readonly children: React.ReactNode;
}

interface ErrorBoundaryState {
  readonly error: Error | null;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo): void {
    try {
      console.error(`[ErrorBoundary:${this.props.scope}]`, error, info.componentStack);
    } catch { /* */ }
    if (this.props.scope === 'app') {
      try {
        const star = (window as unknown as { star?: { invoke?: (ch: string, ...a: unknown[]) => Promise<unknown> } }).star;
        void star?.invoke?.('stage:setModalOpen', false)?.catch?.(() => { /* */ });
      } catch { /* */ }
    }
  }

  private handleRecover = (): void => {
    this.setState({ error: null });
  };

  private handleReload = (): void => {
    try { window.location.reload(); } catch { this.setState({ error: null }); }
  };

  override render(): React.ReactNode {
    const err = this.state.error;
    if (!err) return this.props.children;
    if (this.props.scope === 'hud') {
      return (
        <div
          data-role="hud-error-fallback"
          style={{
            position: 'fixed', top: 16, right: 16, zIndex: 9999,
            padding: '10px 14px', borderRadius: 12,
            background: 'rgba(18, 20, 26, 0.94)', color: '#f3f6fb',
            border: '1px solid rgba(255,255,255,0.16)', fontSize: 12.5,
            display: 'flex', alignItems: 'center', gap: 10,
          }}
        >
          <span>播放浮层遇到异常</span>
          <button
            type="button"
            onClick={this.handleRecover}
            style={{
              padding: '4px 10px', borderRadius: 8, border: 0,
              background: '#3b82f6', color: '#fff', cursor: 'pointer', fontSize: 12,
            }}
          >
            恢复
          </button>
        </div>
      );
    }
    return (
      <div
        data-role="app-error-fallback"
        style={{
          position: 'fixed', inset: 0, display: 'grid', placeItems: 'center', padding: 24,
          background: 'var(--bg, #0d1016)', color: 'var(--ink, #eef2f8)',
          fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
        }}
      >
        <div style={{
          maxWidth: 460, width: '100%', padding: 24, borderRadius: 16,
          background: 'var(--surface, #161a24)', border: '1px solid var(--line, rgba(255,255,255,0.12))',
          boxShadow: '0 20px 50px rgba(0,0,0,0.35)',
        }}>
          <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 8 }}>界面渲染出现异常</div>
          <div style={{ fontSize: 12.5, opacity: 0.78, lineHeight: 1.6, marginBottom: 16, wordBreak: 'break-word' }}>
            {err.message || '未知界面错误'}
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            <button
              type="button"
              onClick={this.handleRecover}
              style={{
                padding: '8px 14px', borderRadius: 10, border: 0,
                background: 'var(--accent, #3b82f6)', color: '#fff', fontWeight: 600, fontSize: 13, cursor: 'pointer',
              }}
            >
              尝试恢复
            </button>
            <button
              type="button"
              onClick={this.handleReload}
              style={{
                padding: '8px 14px', borderRadius: 10,
                border: '1px solid var(--line, rgba(255,255,255,0.16))',
                background: 'transparent', color: 'inherit', fontSize: 13, cursor: 'pointer',
              }}
            >
              重新加载界面
            </button>
          </div>
        </div>
      </div>
    );
  }
}
