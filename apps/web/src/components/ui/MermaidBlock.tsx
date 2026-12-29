import { useEffect, useId, useRef, useState } from 'react';
import { useCopyFeedback } from '../../lib/shortcuts';
import { normalizeThemePreset, type ThemeMode, type ThemePreset } from '../../lib/theme';

export const MERMAID_LOAD_TIMEOUT_MS = 12_000;

export const MERMAID_FONT_FAMILY =
  "'Geist', -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei UI', 'Microsoft YaHei', 'Noto Sans SC', sans-serif";

interface MermaidThemeVariables {
  darkMode: boolean;
  fontFamily: string;
  fontSize: string;
  background: string;
  primaryColor: string;
  primaryTextColor: string;
  primaryBorderColor: string;
  secondaryColor: string;
  secondaryTextColor: string;
  secondaryBorderColor: string;
  tertiaryColor: string;
  tertiaryTextColor: string;
  tertiaryBorderColor: string;
  lineColor: string;
  textColor: string;
  mainBkg: string;
  nodeBorder: string;
  clusterBkg: string;
  clusterBorder: string;
  edgeLabelBackground: string;
  actorBkg: string;
  actorBorder: string;
  actorTextColor: string;
  actorLineColor: string;
  signalColor: string;
  signalTextColor: string;
  noteBkgColor: string;
  noteBorderColor: string;
  noteTextColor: string;
}

export interface MermaidThemeConfig {
  theme: 'base';
  fontFamily: string;
  themeVariables: MermaidThemeVariables;
  flowchart: { useMaxWidth: false };
  sequence: { useMaxWidth: false };
  gantt: { useMaxWidth: false };
  class: { useMaxWidth: false };
  state: { useMaxWidth: false };
  er: { useMaxWidth: false };
  journey: { useMaxWidth: false };
}

interface MermaidThemeKey {
  mode: ThemeMode;
  preset: ThemePreset;
}

const MERMAID_PALETTES: Record<ThemePreset, Record<ThemeMode, Omit<MermaidThemeVariables, 'darkMode' | 'fontFamily' | 'fontSize'>>> = {
  classic: {
    light: {
      background: '#efe6d3',
      primaryColor: '#fcf9f2',
      primaryTextColor: '#1a140e',
      primaryBorderColor: '#9a6b21',
      secondaryColor: '#f4ecdc',
      secondaryTextColor: '#1a140e',
      secondaryBorderColor: '#8b6b3e',
      tertiaryColor: '#e7dac0',
      tertiaryTextColor: '#2d231a',
      tertiaryBorderColor: '#9a6b21',
      lineColor: '#6b4f2a',
      textColor: '#1a140e',
      mainBkg: '#fcf9f2',
      nodeBorder: '#9a6b21',
      clusterBkg: '#f6efdf',
      clusterBorder: '#9a6b21',
      edgeLabelBackground: '#fcf9f2',
      actorBkg: '#fcf9f2',
      actorBorder: '#9a6b21',
      actorTextColor: '#1a140e',
      actorLineColor: '#6b4f2a',
      signalColor: '#1a140e',
      signalTextColor: '#1a140e',
      noteBkgColor: '#f7e7c4',
      noteBorderColor: '#9a6b21',
      noteTextColor: '#1a140e',
    },
    dark: {
      background: '#14120f',
      primaryColor: '#211d17',
      primaryTextColor: '#f6f2ea',
      primaryBorderColor: '#c8923b',
      secondaryColor: '#2a241b',
      secondaryTextColor: '#f6f2ea',
      secondaryBorderColor: '#a3762e',
      tertiaryColor: '#1b1712',
      tertiaryTextColor: '#e5dccb',
      tertiaryBorderColor: '#8f6829',
      lineColor: '#c8923b',
      textColor: '#f6f2ea',
      mainBkg: '#211d17',
      nodeBorder: '#c8923b',
      clusterBkg: '#1a1611',
      clusterBorder: '#a3762e',
      edgeLabelBackground: '#1e1a14',
      actorBkg: '#211d17',
      actorBorder: '#c8923b',
      actorTextColor: '#f6f2ea',
      actorLineColor: '#a89a84',
      signalColor: '#f6f2ea',
      signalTextColor: '#f6f2ea',
      noteBkgColor: '#2f2618',
      noteBorderColor: '#c8923b',
      noteTextColor: '#f6f2ea',
    },
  },
  song_zen: {
    light: {
      background: '#efeee6',
      primaryColor: '#faf9f5',
      primaryTextColor: '#1a1a17',
      primaryBorderColor: '#3a6661',
      secondaryColor: '#e8ece8',
      secondaryTextColor: '#1a1a17',
      secondaryBorderColor: '#4a706b',
      tertiaryColor: '#e4e3da',
      tertiaryTextColor: '#2c2d29',
      tertiaryBorderColor: '#596661',
      lineColor: '#3a5551',
      textColor: '#1a1a17',
      mainBkg: '#faf9f5',
      nodeBorder: '#3a6661',
      clusterBkg: '#f5f4ee',
      clusterBorder: '#3a6661',
      edgeLabelBackground: '#faf9f5',
      actorBkg: '#faf9f5',
      actorBorder: '#3a6661',
      actorTextColor: '#1a1a17',
      actorLineColor: '#4a5e5a',
      signalColor: '#1a1a17',
      signalTextColor: '#1a1a17',
      noteBkgColor: '#e6eee9',
      noteBorderColor: '#3a6661',
      noteTextColor: '#1a1a17',
    },
    dark: {
      background: '#0b0d12',
      primaryColor: '#1b1f28',
      primaryTextColor: '#f6f5f2',
      primaryBorderColor: '#6e7bf2',
      secondaryColor: '#222733',
      secondaryTextColor: '#f6f5f2',
      secondaryBorderColor: '#5a67c9',
      tertiaryColor: '#15181f',
      tertiaryTextColor: '#dcdad5',
      tertiaryBorderColor: '#4c556e',
      lineColor: '#8b96f5',
      textColor: '#f6f5f2',
      mainBkg: '#1b1f28',
      nodeBorder: '#6e7bf2',
      clusterBkg: '#141720',
      clusterBorder: '#5a67c9',
      edgeLabelBackground: '#181c26',
      actorBkg: '#1b1f28',
      actorBorder: '#6e7bf2',
      actorTextColor: '#f6f5f2',
      actorLineColor: '#9ca3b8',
      signalColor: '#f6f5f2',
      signalTextColor: '#f6f5f2',
      noteBkgColor: '#23283a',
      noteBorderColor: '#6e7bf2',
      noteTextColor: '#f6f5f2',
    },
  },
  monochrome: {
    light: {
      background: '#f7f7f8',
      primaryColor: '#ffffff',
      primaryTextColor: '#0a0a0a',
      primaryBorderColor: '#262626',
      secondaryColor: '#f4f4f5',
      secondaryTextColor: '#0a0a0a',
      secondaryBorderColor: '#52525b',
      tertiaryColor: '#ececef',
      tertiaryTextColor: '#18181b',
      tertiaryBorderColor: '#52525b',
      lineColor: '#3f3f46',
      textColor: '#0a0a0a',
      mainBkg: '#ffffff',
      nodeBorder: '#262626',
      clusterBkg: '#fafafa',
      clusterBorder: '#52525b',
      edgeLabelBackground: '#ffffff',
      actorBkg: '#ffffff',
      actorBorder: '#262626',
      actorTextColor: '#0a0a0a',
      actorLineColor: '#52525b',
      signalColor: '#0a0a0a',
      signalTextColor: '#0a0a0a',
      noteBkgColor: '#f4f4f5',
      noteBorderColor: '#3f3f46',
      noteTextColor: '#0a0a0a',
    },
    dark: {
      background: '#0c0c0d',
      primaryColor: '#18181b',
      primaryTextColor: '#fafafa',
      primaryBorderColor: '#d4d4d8',
      secondaryColor: '#27272a',
      secondaryTextColor: '#fafafa',
      secondaryBorderColor: '#a1a1aa',
      tertiaryColor: '#141417',
      tertiaryTextColor: '#e4e4e7',
      tertiaryBorderColor: '#71717a',
      lineColor: '#a1a1aa',
      textColor: '#fafafa',
      mainBkg: '#18181b',
      nodeBorder: '#d4d4d8',
      clusterBkg: '#121215',
      clusterBorder: '#71717a',
      edgeLabelBackground: '#18181b',
      actorBkg: '#18181b',
      actorBorder: '#d4d4d8',
      actorTextColor: '#fafafa',
      actorLineColor: '#a1a1aa',
      signalColor: '#fafafa',
      signalTextColor: '#fafafa',
      noteBkgColor: '#232327',
      noteBorderColor: '#a1a1aa',
      noteTextColor: '#fafafa',
    },
  },
};

export function resolveMermaidThemeConfig(
  mode: ThemeMode,
  preset: ThemePreset,
): MermaidThemeConfig {
  const safePreset = normalizeThemePreset(preset);
  const safeMode: ThemeMode = mode === 'light' ? 'light' : 'dark';
  const palette = MERMAID_PALETTES[safePreset][safeMode];
  return {
    theme: 'base',
    fontFamily: MERMAID_FONT_FAMILY,
    themeVariables: {
      darkMode: safeMode === 'dark',
      fontFamily: MERMAID_FONT_FAMILY,
      fontSize: '13px',
      ...palette,
    },
    flowchart: { useMaxWidth: false },
    sequence: { useMaxWidth: false },
    gantt: { useMaxWidth: false },
    class: { useMaxWidth: false },
    state: { useMaxWidth: false },
    er: { useMaxWidth: false },
    journey: { useMaxWidth: false },
  };
}

function formatSvgDim(value: number): string {
  return String(Math.round(value * 100) / 100);
}

function hasPositiveAbsoluteSvgDim(openTag: string, attrName: 'width' | 'height'): boolean {
  const withoutStyle = openTag.replace(/\bstyle\s*=\s*(["'])[\s\S]*?\1/gi, '');
  const re = new RegExp(`(?:^|[\\s])${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = withoutStyle.match(re);
  if (!m) return false;
  const raw = (m[1] ?? m[2] ?? '').trim();
  if (!raw || /%/.test(raw) || /^auto$/i.test(raw)) return false;
  const numMatch = raw.match(/^([0-9]+(?:\.[0-9]+)?)(?:px)?$/i);
  if (!numMatch) return false;
  const n = Number(numMatch[1]);
  return Number.isFinite(n) && n > 0;
}

function setSvgDimAttr(openTag: string, attrName: 'width' | 'height', numericValue: string): string {
  const styleTokens: string[] = [];
  let masked = openTag.replace(/\bstyle\s*=\s*(["'])[\s\S]*?\1/gi, (full) => {
    const idx = styleTokens.length;
    styleTokens.push(full);
    return `__CC_STYLE_TOKEN_${idx}__`;
  });
  const attrRe = new RegExp(`(^|[\\s])${attrName}\\s*=\\s*(?:"[^"]*"|'[^']*')`, 'i');
  if (attrRe.test(masked)) {
    masked = masked.replace(attrRe, `$1${attrName}="${numericValue}"`);
  } else {
    masked = masked.replace(/(\s*\/?>)$/, ` ${attrName}="${numericValue}"$1`);
  }
  return masked.replace(/__CC_STYLE_TOKEN_(\d+)__/g, (_, i) => styleTokens[Number(i)] ?? '');
}

export function serializeMermaidSvgForLightbox(rawSvg: string, backgroundColor: string): string {
  const openTagMatch = rawSvg.match(/<svg\b[^>]*>/i);
  if (!openTagMatch) return rawSvg;
  const openTag = openTagMatch[0];
  let nextOpenTag = openTag;
  if (!/\bxmlns\s*=/i.test(nextOpenTag)) {
    nextOpenTag = nextOpenTag.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  const vbMatch = nextOpenTag.match(/\bviewBox\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  if (vbMatch) {
    const vbRaw = (vbMatch[1] ?? vbMatch[2] ?? '').trim();
    const parts = vbRaw.split(/[\s,]+/).filter(Boolean).map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) {
      const vbW = parts[2]!;
      const vbH = parts[3]!;
      if (vbW > 0 && vbH > 0) {
        if (!hasPositiveAbsoluteSvgDim(nextOpenTag, 'width')) {
          nextOpenTag = setSvgDimAttr(nextOpenTag, 'width', formatSvgDim(vbW));
        }
        if (!hasPositiveAbsoluteSvgDim(nextOpenTag, 'height')) {
          nextOpenTag = setSvgDimAttr(nextOpenTag, 'height', formatSvgDim(vbH));
        }
      }
    }
  }
  const safeExtraStyle = `background-color: ${backgroundColor}; font-family: ${MERMAID_FONT_FAMILY.replace(/"/g, "'")};`;
  const styleAttrMatch = nextOpenTag.match(/\bstyle\s*=\s*(["'])([\s\S]*?)\1/i);
  if (styleAttrMatch) {
    const existing = styleAttrMatch[2]!.trim().replace(/"/g, "'").replace(/;+\s*$/, '');
    const merged = existing ? `${existing}; ${safeExtraStyle}` : safeExtraStyle;
    nextOpenTag = nextOpenTag.replace(styleAttrMatch[0], `style="${merged}"`);
  } else {
    nextOpenTag = nextOpenTag.replace(/(\s*\/?>)$/, ` style="${safeExtraStyle}"$1`);
  }
  return rawSvg.replace(openTag, nextOpenTag);
}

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
let mermaidRenderTail: Promise<void> | null = null;

function enqueueMermaidRender(
  isCancelled: () => boolean,
  task: () => Promise<void>,
): Promise<void> {
  const runIfActive = (): Promise<void> => {
    if (isCancelled()) return Promise.resolve();
    try {
      return Promise.resolve(task());
    } catch (err) {
      return Promise.reject(err);
    }
  };

  const prev = mermaidRenderTail;
  const run = prev === null ? runIfActive() : prev.then(runIfActive, runIfActive);
  const tail = run.then(
    () => {
      if (mermaidRenderTail === tail) mermaidRenderTail = null;
    },
    () => {
      if (mermaidRenderTail === tail) mermaidRenderTail = null;
    },
  );
  mermaidRenderTail = tail;
  return run;
}

function cleanupMermaidOrphans(diagramId: string): void {
  if (typeof document === 'undefined') return;
  for (const id of [diagramId, `d${diagramId}`]) {
    const el = document.getElementById(id);
    if (el && !el.closest('.v3-mermaid-svg')) {
      el.remove();
    }
  }
}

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
    let settled = false;

    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      mermaidLoadPromise = null;
      script.remove();
      reject(new Error('Mermaid 渲染脚本加载超时，请检查网络后重试'));
    }, MERMAID_LOAD_TIMEOUT_MS);

    script.onload = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      if (window.mermaid) {
        mermaidLoadPromise = null;
        resolve(window.mermaid);
      } else {
        mermaidLoadPromise = null;
        script.remove();
        reject(new Error('Mermaid 渲染组件加载异常，请重试'));
      }
    };
    script.onerror = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      mermaidLoadPromise = null;
      script.remove();
      reject(new Error('Mermaid 渲染脚本加载失败，请检查网络后重试'));
    };
    document.head.appendChild(script);
  });

  return mermaidLoadPromise;
}

function detectMermaidThemeKey(): MermaidThemeKey {
  if (typeof document === 'undefined') {
    return { mode: 'dark', preset: normalizeThemePreset(undefined) };
  }
  const el = document.documentElement;
  const isLight = el.getAttribute('data-theme') === 'light' || el.classList.contains('light');
  const preset = normalizeThemePreset(el.getAttribute('data-theme-preset'));
  return { mode: isLight ? 'light' : 'dark', preset };
}

export function MermaidBlock({
  code,
  onZoomImage,
}: {
  code: string;
  onZoomImage?: (src: string, alt?: string) => void;
}) {
  const reactId = useId();
  const trimmedCode = code.trim();
  const isEmptyCode = trimmedCode.length === 0;
  const [mode, setMode] = useState<'diagram' | 'source'>('diagram');
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rawError, setRawError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!isEmptyCode);
  const [retrySeq, setRetrySeq] = useState(0);
  const { state: copyState, copy } = useCopyFeedback(1600);
  const [themeKey, setThemeKey] = useState<MermaidThemeKey>(detectMermaidThemeKey);
  const lastRenderedSigRef = useRef<string | null>(null);
  const renderedSvgRef = useRef<string | null>(null);
  const errorRef = useRef<string | null>(null);

  // Re-render Mermaid diagram when dark/light mode or theme preset changes
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const obs = new MutationObserver(() => {
      setThemeKey((prev) => {
        const next = detectMermaidThemeKey();
        return prev.mode === next.mode && prev.preset === next.preset ? prev : next;
      });
    });
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-theme-preset', 'class'],
    });
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    if (mode !== 'diagram') return;
    if (isEmptyCode) {
      lastRenderedSigRef.current = null;
      renderedSvgRef.current = null;
      errorRef.current = null;
      setSvg(null);
      setError(null);
      setRawError(null);
      setLoading(false);
      return;
    }

    const renderSig = `${trimmedCode}\u0000${themeKey.mode}\u0000${themeKey.preset}\u0000${retrySeq}`;
    if (
      lastRenderedSigRef.current === renderSig &&
      renderedSvgRef.current !== null &&
      !errorRef.current
    ) {
      setSvg(renderedSvgRef.current);
      setError(null);
      setRawError(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);
    setRawError(null);

    const safePrefix = reactId.replace(/[^a-zA-Z0-9_-]/g, '');
    const diagramId = `cc-mmd-${safePrefix}-${++renderSeq}`;

    void enqueueMermaidRender(
      () => cancelled,
      async () => {
        try {
          const mermaid =
            typeof window !== 'undefined' && window.mermaid
              ? window.mermaid
              : await loadMermaidRuntime();
          if (cancelled) return;
          const themeCfg = resolveMermaidThemeConfig(themeKey.mode, themeKey.preset);
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            ...themeCfg,
          });
          const rendered = await mermaid.render(diagramId, trimmedCode);
          cleanupMermaidOrphans(diagramId);
          if (!cancelled) {
            lastRenderedSigRef.current = renderSig;
            renderedSvgRef.current = rendered.svg;
            errorRef.current = null;
            setSvg(rendered.svg);
            setError(null);
            setRawError(null);
          }
        } catch (err) {
          cleanupMermaidOrphans(diagramId);
          if (!cancelled) {
            lastRenderedSigRef.current = null;
            renderedSvgRef.current = null;
            setSvg(null);
            const msg = err instanceof Error ? err.message : '';
            const isLoadFailure = /脚本加载失败|脚本加载超时|渲染组件加载异常|浏览器环境/.test(msg);
            const userMsg = isLoadFailure
              ? msg
              : 'Mermaid 图表语法解析失败，已自动回退为源码视图';
            errorRef.current = userMsg;
            setError(userMsg);
            setRawError(msg && !isLoadFailure ? msg : null);
          }
        } finally {
          cleanupMermaidOrphans(diagramId);
          if (!cancelled) setLoading(false);
        }
      },
    );

    return () => {
      cancelled = true;
      cleanupMermaidOrphans(diagramId);
    };
  }, [trimmedCode, isEmptyCode, themeKey.mode, themeKey.preset, mode, reactId, retrySeq]);

  const showingSource = mode === 'source' || Boolean(error);

  const handleRetryRender = () => {
    lastRenderedSigRef.current = null;
    errorRef.current = null;
    setError(null);
    setRawError(null);
    setMode('diagram');
    setRetrySeq((n) => n + 1);
  };

  return (
    <div className="cc-md-codewrap v3-mermaid-wrap">
      <div className="cc-md-codebar v3-mermaid-head">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 8px', minWidth: 0 }}>
          <span className="mono">mermaid</span>
          {error && <span className="v3-mermaid-err-pill">渲染失败 · 已回退源码</span>}
          {!error && !isEmptyCode && loading && svg && (
            <span className="v3-mermaid-updating">正在更新图表…</span>
          )}
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 4, minWidth: 0 }}>
          {svg && !showingSource && onZoomImage && (
            <button
              type="button"
              className="cc-md-copy"
              aria-label="放大查看 Mermaid 图表"
              onClick={() => {
                const bg = resolveMermaidThemeConfig(themeKey.mode, themeKey.preset).themeVariables.background;
                const exportSvg = serializeMermaidSvgForLightbox(svg, bg);
                const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(exportSvg)}`;
                onZoomImage(url, 'Mermaid 图表');
              }}
            >
              放大
            </button>
          )}
          {error ? (
            <button
              type="button"
              className="cc-md-copy"
              aria-label="重试渲染 Mermaid 图表"
              disabled={loading}
              onClick={handleRetryRender}
            >
              {loading ? '重试中…' : '重试渲染'}
            </button>
          ) : (
            <button
              type="button"
              className="cc-md-copy"
              aria-pressed={showingSource}
              aria-label={showingSource ? '切换为 Mermaid 图表视图' : '查看 Mermaid 源码'}
              onClick={() => setMode((m) => (m === 'diagram' ? 'source' : 'diagram'))}
            >
              {showingSource ? '图表' : '源码'}
            </button>
          )}
          <button
            type="button"
            className={`cc-md-copy${copyState === 'ok' ? ' is-ok' : copyState === 'fail' ? ' is-fail' : ''}`}
            aria-label="复制 Mermaid 源码"
            onClick={() => void copy(code)}
          >
            {copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制'}
          </button>
        </div>
        <span className="cc-sr-only" role="status" aria-live="polite">
          {copyState === 'ok'
            ? '已复制 Mermaid 源码'
            : copyState === 'fail'
              ? '复制 Mermaid 源码失败'
              : ''}
        </span>
      </div>

      {showingSource ? (
        <div className="v3-mermaid-fallback">
          {error && (
            <div className="v3-mermaid-err-msg" role="alert">
              <span>{error}</span>
              {rawError && (
                <details className="v3-mermaid-err-details">
                  <summary className="v3-mermaid-err-summary">
                    查看语法错误详情
                  </summary>
                  <pre className="mono v3-mermaid-err-pre">
                    {rawError}
                  </pre>
                </details>
              )}
            </div>
          )}
          <pre className="cc-md-pre mono">
            <code>{code}</code>
          </pre>
        </div>
      ) : isEmptyCode ? (
        <div className="v3-mermaid-loading v3-mermaid-empty" role="status">
          <span>等待 Mermaid 图表内容…</span>
        </div>
      ) : loading && !svg ? (
        <div className="v3-mermaid-loading" role="status">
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
