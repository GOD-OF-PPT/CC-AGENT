import { useEffect, useId, useState } from 'react';
import { copyTextToClipboard } from '../../lib/mobileTouch';

interface MermaidGlobalApi {
  initialize: (config: Record<string, unknown>) => void;
  render: (id: string, text: string) => Promise<{ svg: string }>;
}

declare global {
  interface Window {
    mermaid?: MermaidGlobalApi;
  }
}

let renderSeq = 0;
let mermaidLoadPromise: Promise<MermaidGlobalApi> | null = null;

function loadMermaidRuntime(): Promise<MermaidGlobalApi> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('Mermaid 渲染需要浏览器环境'));
  }
  if (window.mermaid) return Promise.resolve(window.mermaid);
  if (mermaidLoadPromise) return mermaidLoadPromise;

  mermaidLoadPromise = new Promise<MermaidGlobalApi>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/vendor/mermaid.min.js';
    script.async = true;
    script.onload = () => {
      if (window.mermaid) {
        resolve(window.mermaid);
      } else {
        mermaidLoadPromise = null;
        reject(new Error('Mermaid 运行时已加载但未暴露 window.mermaid'));
      }
    };
    script.onerror = () => {
      mermaidLoadPromise = null;
      script.remove();
      reject(new Error('加载 /vendor/mermaid.min.js 失败'));
    };
    document.head.appendChild(script);
  });

  return mermaidLoadPromise;
}

function detectIsLightTheme(): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.documentElement;
  return el.getAttribute('data-theme') === 'light' || el.classList.contains('light');
}

export function MermaidBlock({
  code,
  onZoomImage,
}: {
  code: string;
  onZoomImage?: (src: string, alt?: string) => void;
}) {
  const reactId = useId();
  const [mode, setMode] = useState<'diagram' | 'source'>('diagram');
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [copyState, setCopyState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const [isLight, setIsLight] = useState<boolean>(detectIsLightTheme);

  // Re-render Mermaid diagram when dark/light theme toggles
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const obs = new MutationObserver(() => {
      setIsLight(detectIsLightTheme());
    });
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    });
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    if (mode !== 'diagram') return;
    let cancelled = false;
    setLoading(true);
    setError(null);

    const safePrefix = reactId.replace(/[^a-zA-Z0-9_-]/g, '');
    const diagramId = `cc-mmd-${safePrefix}-${++renderSeq}`;

    void loadMermaidRuntime()
      .then(async (mermaid) => {
        if (cancelled) return;
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: isLight ? 'neutral' : 'dark',
          fontFamily: 'inherit',
        });
        const rendered = await mermaid.render(diagramId, code.trim());
        if (!cancelled) {
          setSvg(rendered.svg);
          setError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setSvg(null);
          setError(err instanceof Error ? err.message : 'Mermaid 图表语法解析失败');
        }
        // Clean up any detached error container Mermaid may leave in body
        if (typeof document !== 'undefined') {
          const orphan = document.getElementById(`d${diagramId}`);
          orphan?.remove();
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [code, isLight, mode, reactId]);

  return (
    <div className="cc-md-codewrap v3-mermaid-wrap">
      <div className="cc-md-codebar">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 8px', minWidth: 0 }}>
          <span className="mono">mermaid</span>
          {error && <span className="v3-mermaid-err-pill">渲染失败 · 已回退源码</span>}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          {svg && mode === 'diagram' && onZoomImage && (
            <button
              type="button"
              className="cc-md-copy"
              onClick={() => {
                const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
                onZoomImage(url, 'Mermaid 图表');
              }}
            >
              放大
            </button>
          )}
          <button
            type="button"
            className="cc-md-copy"
            onClick={() => setMode((m) => (m === 'diagram' ? 'source' : 'diagram'))}
          >
            {mode === 'diagram' ? '源码' : '图表'}
          </button>
          <button
            type="button"
            className="cc-md-copy"
            onClick={async () => {
              const ok = await copyTextToClipboard(code);
              setCopyState(ok ? 'ok' : 'fail');
              window.setTimeout(() => setCopyState('idle'), 1500);
            }}
          >
            {copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制'}
          </button>
        </div>
      </div>

      {mode === 'source' || error ? (
        <div className="v3-mermaid-fallback">
          {error && <div className="v3-mermaid-err-msg mono">{error}</div>}
          <pre className="cc-md-pre mono">
            <code>{code}</code>
          </pre>
        </div>
      ) : loading && !svg ? (
        <div className="v3-mermaid-loading">
          <span className="v3-spinner" />
          <span>正在渲染 Mermaid 图表…</span>
        </div>
      ) : (
        <div
          className="v3-mermaid-svg"
          role="img"
          aria-label="Mermaid 图表"
          dangerouslySetInnerHTML={{ __html: svg ?? '' }}
        />
      )}
    </div>
  );
}
