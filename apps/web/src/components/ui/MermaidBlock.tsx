import { useEffect, useId, useState } from 'react';

let renderSeq = 0;

function detectIsLightTheme(): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.documentElement;
  return el.getAttribute('data-theme') === 'light' || el.classList.contains('light');
}

export function MermaidBlock({ code }: { code: string }) {
  const reactId = useId();
  const [mode, setMode] = useState<'diagram' | 'source'>('diagram');
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);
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

    void import('mermaid')
      .then(async (mod) => {
        if (cancelled) return;
        const mermaid = mod.default;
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
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="mono">mermaid</span>
          {error && <span className="v3-mermaid-err-pill">渲染失败 · 已回退源码</span>}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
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
            onClick={() => {
              void navigator.clipboard?.writeText(code);
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1400);
            }}
          >
            {copied ? '已复制' : '复制'}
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
