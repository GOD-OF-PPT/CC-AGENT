import { Fragment, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import '../../styles/timeline-typography.css';
import { parseFileLineRef, type ParsedFileLineRef } from '../../features/workbench/timeline/timelineModel';
import { CodeHighlight, getHighlightSkipReason } from './CodeHighlight';
import { useConfirmArm } from './ConfirmArm';
import {
  CheckIcon,
  CopyIcon,
  FileCodeIcon,
  ImageIcon,
  PlayIcon,
  WrapTextIcon,
} from './icons';
import { MermaidBlock } from './MermaidBlock';
import { useCopyFeedback } from '../../lib/shortcuts';

export { parseFileLineRef };

interface MarkdownContentProps {
  text: string;
  onOpenFilePath?: (filePath: string, line?: number) => void;
  onZoomImage?: (src: string, alt?: string, filePath?: string) => void;
  onRunCommandInTerminal?: (command: string) => void;
  resolveLocalImageUrl?: (filePath: string) => string | null;
}

export const IMAGE_FILE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|ico|svg)$/i;

export function isImageFilePath(filePath: string): boolean {
  const clean = filePath.trim().replace(/[?#].*$/, '');
  return IMAGE_FILE_EXT_RE.test(clean);
}

function getFileBasename(filePath: string): string {
  const parts = filePath.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || filePath;
}

export function appendCacheBust(url: string, retryTick: number): string {
  if (!url || retryTick <= 0 || /^(?:data|blob):/i.test(url)) return url;
  const hashIdx = url.indexOf('#');
  const beforeHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : '';
  const qIdx = beforeHash.indexOf('?');
  const base = qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash;
  const rawQuery = qIdx >= 0 ? beforeHash.slice(qIdx + 1) : '';
  const keptParams = rawQuery
    .split('&')
    .filter((part) => part.length > 0 && part !== '_r' && !part.startsWith('_r='));
  keptParams.push(`_r=${retryTick}`);
  return `${base}?${keptParams.join('&')}${hash}`;
}

interface CodeFenceOpen {
  indentLen: number;
  markerChar: '`' | '~';
  markerLen: number;
  info: string;
}

function matchCodeFenceOpen(line: string, minIndent = 0): CodeFenceOpen | null {
  const m = line.match(/^(\s*)(`{3,}|~{3,})([^\n]*)$/);
  if (!m) return null;
  const indentLen = (m[1] ?? '').replace(/\t/g, '  ').length;
  if (indentLen < minIndent) return null;
  const marker = m[2]!;
  const markerChar = marker[0] as '`' | '~';
  const info = m[3] ?? '';
  if (markerChar === '`' && info.includes('`')) return null;
  return {
    indentLen,
    markerChar,
    markerLen: marker.length,
    info,
  };
}

function isCodeFenceClose(
  line: string,
  open: Pick<CodeFenceOpen, 'markerChar' | 'markerLen'>,
): boolean {
  const trimmed = line.trim();
  if (trimmed.length < open.markerLen) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== open.markerChar) return false;
  }
  return true;
}

function LocalImagePreviewCard({
  src,
  alt,
  filePath,
  onZoomImage,
  onOpenFilePath,
  onLoadFailed,
}: {
  src: string;
  alt: string;
  filePath: string;
  onZoomImage?: (src: string, alt?: string, filePath?: string) => void;
  onOpenFilePath?: (filePath: string) => void;
  onLoadFailed?: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  useEffect(() => {
    setFailed(false);
    setRetryTick(0);
  }, [src]);
  const effectiveSrc = appendCacheBust(src, retryTick);
  const label = alt || getFileBasename(filePath);

  if (failed) {
    if (onLoadFailed) return null;
    return (
      <div className="cc-md-local-img-fallback">
        <ImageIcon size={13} />
        <span className="mono">图片加载失败 · {filePath}</span>
        <button
          type="button"
          className="cc-mini-btn"
          onClick={() => {
            setFailed(false);
            setRetryTick((n) => n + 1);
          }}
        >
          重试加载
        </button>
        {onOpenFilePath && (
          <button
            type="button"
            className="cc-mini-btn"
            onClick={() => onOpenFilePath(filePath)}
          >
            右侧打开
          </button>
        )}
      </div>
    );
  }

  return (
    <button
      type="button"
      className="cc-md-local-img-card"
      onClick={() => {
        if (onZoomImage) {
          onZoomImage(effectiveSrc, filePath, filePath);
        } else {
          onOpenFilePath?.(filePath);
        }
      }}
      title={`点击放大查看：${filePath}`}
    >
      <img
        src={effectiveSrc}
        alt={label}
        className="cc-md-local-img"
        loading="lazy"
        decoding="async"
        onError={() => {
          setFailed(true);
          onLoadFailed?.();
        }}
      />
      <span className="cc-md-local-img-caption mono">{getFileBasename(filePath)}</span>
    </button>
  );
}

function ExternalMarkdownImage({
  src,
  alt,
  onZoomImage,
  inLink = false,
}: {
  src: string;
  alt: string;
  onZoomImage?: (src: string, alt?: string, filePath?: string) => void;
  inLink?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  useEffect(() => {
    setFailed(false);
    setRetryTick(0);
  }, [src]);
  const effectiveSrc = appendCacheBust(src, retryTick);

  if (failed) {
    if (inLink) {
      return (
        <span className="cc-md-local-img-fallback" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <ImageIcon size={13} />
          <span>图片加载失败：{alt || '外部图片'}</span>
        </span>
      );
    }
    return (
      <span className="cc-md-local-img-fallback" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        <ImageIcon size={13} />
        <span>图片加载失败：{alt || (/^(?:data|blob):/i.test(src) ? '内嵌图片' : src)}</span>
        {!/^(?:data|blob):/i.test(src) && (
          <button
            type="button"
            className="cc-mini-btn"
            onClick={() => {
              setFailed(false);
              setRetryTick((n) => n + 1);
            }}
          >
            重试
          </button>
        )}
        {/^https?:\/\//i.test(src) && (
          <a href={src} target="_blank" rel="noopener noreferrer" className="cc-md-link">
            打开原图 ↗
          </a>
        )}
      </span>
    );
  }

  if (!inLink && onZoomImage) {
    return (
      <button
        type="button"
        className="cc-md-img-btn"
        onClick={() => onZoomImage(effectiveSrc, alt)}
        title={`点击放大查看：${alt}`}
      >
        <img
          src={effectiveSrc}
          alt={alt}
          className="cc-md-img"
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
        />
      </button>
    );
  }

  return (
    <img
      src={effectiveSrc}
      alt={alt}
      className="cc-md-img"
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
    />
  );
}

const IMAGE_VARIANT_SHORTHAND_RE = /(?:^|[-_])\d{2,4}\/\d{2,4}\.(?:png|jpe?g|gif|webp|bmp|ico|svg)$/i;

/**
 * Collects unique local image paths referenced via backtick file chips or Markdown links
 * (outside fenced code blocks and `<details>` blocks, and excluding images already rendered
 * inline by explicit `![alt](path)` syntax) so messages can show automatic inline thumbnails.
 */
export function extractReferencedLocalImagesAll(markdown: string): Array<{ path: string; label: string }> {
  if (!markdown) return [];
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const explicitImageKeys = new Set<string>();
  const collected: Array<{ path: string; label: string }> = [];
  const seenKeys = new Set<string>();

  const normKey = (p: string) => {
    const slash = p.trim().replace(/\\/g, '/');
    return /^[A-Za-z]:\//.test(slash) ? slash.toLowerCase() : slash;
  };

  let activeFence: CodeFenceOpen | null = null;
  let inDetails = false;
  const tokenRe =
    /(!\[[^\]]*\]\((?:[^()\s]|\([^()\s]*\))+\)|`[^`\n]+`|\[(?:[^[\]\n]|\[[^[\]\n]*\])+\]\((?:[^()\s]|\([^()\s]*\))+\))/g;

  for (const line of lines) {
    if (activeFence) {
      if (isCodeFenceClose(line, activeFence)) {
        activeFence = null;
      }
      continue;
    }
    const fenceOpen = matchCodeFenceOpen(line);
    if (fenceOpen) {
      activeFence = fenceOpen;
      continue;
    }
    if (/^\s*<details(?:\s[^>]*)?>\s*$/i.test(line)) {
      inDetails = true;
      continue;
    }
    if (/^\s*<\/details>\s*$/i.test(line)) {
      inDetails = false;
      continue;
    }
    if (inDetails) continue;

    tokenRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(line)) !== null) {
      const tok = match[0];
      if (tok.startsWith('![')) {
        const im = tok.match(/^!\[([^\]]*)\]\((.+)\)$/);
        if (im) {
          const src = im[2].trim();
          const { openPath } = compactLocalLinkLabel(im[1] || src, src);
          if (openPath && isImageFilePath(openPath)) {
            explicitImageKeys.add(normKey(openPath));
          }
        }
      } else if (tok.startsWith('`') && tok.endsWith('`')) {
        const inner = tok.slice(1, -1);
        const ref = extractClickableFileRef(inner);
        if (ref && !ref.line && isImageFilePath(ref.path) && !IMAGE_VARIANT_SHORTHAND_RE.test(ref.path)) {
          const k = normKey(ref.path);
          if (!seenKeys.has(k)) {
            seenKeys.add(k);
            collected.push({ path: ref.path, label: getFileBasename(ref.path) });
          }
        }
      } else if (tok.startsWith('[')) {
        const lm = tok.match(/^\[((?:[^[\]\n]|\[[^[\]\n]*\])+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)$/);
        if (lm && !/^https?:\/\//i.test(lm[2])) {
          const plainLabel = lm[1].replace(/^`(.+)`$/, '$1');
          const { openPath, openLine } = compactLocalLinkLabel(plainLabel, lm[2]);
          if (openPath && !openLine && isImageFilePath(openPath)) {
            const k = normKey(openPath);
            if (!seenKeys.has(k)) {
              seenKeys.add(k);
              collected.push({ path: openPath, label: plainLabel || getFileBasename(openPath) });
            }
          }
        }
      }
    }
  }

  return collected.filter((item) => !explicitImageKeys.has(normKey(item.path)));
}

export function extractReferencedLocalImages(markdown: string): Array<{ path: string; label: string }> {
  return extractReferencedLocalImagesAll(markdown).slice(0, 6);
}

const SHELL_LANG_RE = /^(?:sh|bash|zsh|fish|shell|powershell|pwsh)$/i;

export function parseCodeFenceHeader(rawInfo: string): { lang: string; title?: string } {
  const trimmed = rawInfo.trim();
  if (!trimmed) return { lang: '' };
  const langMatch = trimmed.match(/^([a-zA-Z0-9_+-]+)(?:\s+(.*))?$/);
  if (!langMatch) return { lang: trimmed };
  const lang = langMatch[1] ?? '';
  const rest = (langMatch[2] ?? '').trim();
  if (!rest) return { lang };
  const titleAttr = rest.match(/title=(?:"([^"]+)"|'([^']+)'|(\S+))/i);
  if (titleAttr) {
    const title = (titleAttr[1] || titleAttr[2] || titleAttr[3] || '').trim();
    return title ? { lang, title } : { lang };
  }
  if (!rest.includes('=') && rest.length <= 120) {
    return { lang, title: rest };
  }
  return { lang };
}

function extractClickableFileRef(codeText: string): ParsedFileLineRef | null {
  return parseFileLineRef(codeText);
}

const NON_FILE_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

function isPathOrCodeLabel(display: string): boolean {
  const trimmed = display.trim();
  if (!trimmed) return true;
  if (/[\\/]/.test(trimmed)) return true;
  if (/\s/.test(trimmed)) return false;
  return /^[\x21-\x7E]+$/.test(trimmed);
}

function compactLocalLinkLabel(
  label: string,
  rawTarget: string,
): { display: string; fullPath: string; openPath: string | null; openLine?: number; isCodeLabel: boolean } {
  const trimmedTarget = rawTarget.trim();
  const rawLabel = label.trim();
  let cleanTarget = trimmedTarget;

  // Reject bare in-page anchors and non-file URI schemes (mailto:, javascript:, data:, vscode:, etc.)
  if (
    !cleanTarget ||
    cleanTarget.startsWith('#') ||
    (NON_FILE_SCHEME_RE.test(cleanTarget) &&
      !/^file:\/\//i.test(cleanTarget) &&
      !/^[A-Za-z]:[\\/]/.test(cleanTarget))
  ) {
    const display = rawLabel || cleanTarget;
    return {
      display,
      fullPath: cleanTarget,
      openPath: null,
      isCodeLabel: isPathOrCodeLabel(display),
    };
  }

  if (/^file:\/\//i.test(cleanTarget)) {
    if (/^file:\/\/localhost(?=\/|[A-Za-z]:)/i.test(cleanTarget)) {
      cleanTarget = cleanTarget.replace(/^file:\/\/localhost/i, '');
    } else if (/^file:\/\/(?=\/|[A-Za-z]:)/i.test(cleanTarget)) {
      cleanTarget = cleanTarget.replace(/^file:\/\//i, '');
    } else {
      const display = rawLabel || cleanTarget;
      return {
        display,
        fullPath: cleanTarget,
        openPath: null,
        isCodeLabel: isPathOrCodeLabel(display),
      };
    }
  }

  // Normalize Codex Windows `/C:/Users/...` -> `C:/Users/...`
  if (/^\/+[A-Za-z]:[\\/]/.test(cleanTarget)) {
    cleanTarget = cleanTarget.replace(/^\/+/, '');
  }
  try {
    cleanTarget = decodeURIComponent(cleanTarget);
  } catch {
    // keep raw if malformed URI escape
  }
  if (/^\/+[A-Za-z]:[\\/]/.test(cleanTarget)) {
    cleanTarget = cleanTarget.replace(/^\/+/, '');
  }
  const fullPath = cleanTarget;

  let openLine: number | undefined;
  let noAnchor = cleanTarget;
  const hashMatch = noAnchor.match(/#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i);
  if (hashMatch) {
    const ln = Number(hashMatch[1]);
    if (Number.isFinite(ln) && ln > 0) openLine = ln;
    noAnchor = noAnchor.slice(0, hashMatch.index);
  } else {
    const colonMatch = noAnchor.match(/:(\d+)(?::\d+)?$/);
    if (colonMatch) {
      const ln = Number(colonMatch[1]);
      if (Number.isFinite(ln) && ln > 0) openLine = ln;
      noAnchor = noAnchor.slice(0, colonMatch.index);
    }
  }

  const isExplicitDir = /[\\/]$/.test(noAnchor);
  const normalizedSlashes = noAnchor.replace(/\\/g, '/').replace(/^\.\//, '');
  const isInvalidRootOrUnc =
    isExplicitDir ||
    !normalizedSlashes ||
    normalizedSlashes === '.' ||
    normalizedSlashes === '..' ||
    normalizedSlashes === '/' ||
    normalizedSlashes.startsWith('//') ||
    /^[A-Za-z]:\/?$/.test(normalizedSlashes);
  const openPath = isInvalidRootOrUnc ? null : normalizedSlashes;

  let display = rawLabel || fullPath;
  // Shorten ultra-long raw absolute path labels (e.g. C:\Users\KSG\.codex\worktrees\84b6\tuilan-demo)
  if (display.length > 44 && (/^[\\/]?[A-Za-z]:[\\/]/.test(display) || display.startsWith('/'))) {
    const parts = display.replace(/\\/g, '/').split('/').filter(Boolean);
    if (parts.length > 3) {
      display = `…/${parts.slice(-3).join('/')}`;
    }
  }
  return { display, fullPath, openPath, openLine, isCodeLabel: isPathOrCodeLabel(display) };
}

function renderInline(
  line: string,
  keyPrefix: string,
  onOpenFilePath?: (filePath: string, line?: number) => void,
  onZoomImage?: (src: string, alt?: string, filePath?: string) => void,
  depth = 0,
  resolveLocalImageUrl?: (filePath: string) => string | null,
  inLink = false,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  // Tokenize Markdown images, inline code, bold, italic, strikethrough, balanced [label](target) links, and bare URLs
  const tokenRe =
    /(!\[[^\]]*\]\((?:[^()\s]|\([^()\s]*\))+\)|`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*(?!\s)([^*\n]+?)(?<!\s)\*|\[(?:[^[\]\n]|\[[^[\]\n]*\])+\]\((?:[^()\s]|\([^()\s]*\))+\)|https?:\/\/[^\s<>（）「」【】《》“”‘’。，；：！？、]+)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(<Fragment key={`${keyPrefix}-t-${idx++}`}>{line.slice(lastIdx, match.index)}</Fragment>);
    }
    const tok = match[0];

    if (tok.startsWith('![')) {
      const im = tok.match(/^!\[([^\]]*)\]\((.+)\)$/);
      if (im) {
        const alt = im[1] || '图片';
        const src = im[2].trim();
        if (src.startsWith('data:image/') || src.startsWith('https://') || src.startsWith('http://') || src.startsWith('/api/')) {
          nodes.push(
            <ExternalMarkdownImage
              key={`${keyPrefix}-img-${idx++}`}
              src={src}
              alt={alt}
              onZoomImage={inLink ? undefined : onZoomImage}
              inLink={inLink}
            />,
          );
        } else {
          const { display, fullPath, openPath, isCodeLabel } = compactLocalLinkLabel(alt || src, src);
          const resolvedImgUrl =
            !inLink && openPath && isImageFilePath(openPath) ? resolveLocalImageUrl?.(openPath) ?? null : null;
          if (!inLink && openPath && resolvedImgUrl) {
            nodes.push(
              <LocalImagePreviewCard
                key={`${keyPrefix}-limg-${idx++}`}
                src={resolvedImgUrl}
                alt={alt}
                filePath={openPath}
                onZoomImage={onZoomImage}
                onOpenFilePath={onOpenFilePath}
              />,
            );
          } else if (!inLink && openPath && onOpenFilePath) {
            nodes.push(
              <button
                key={`${keyPrefix}-imgchip-${idx++}`}
                type="button"
                className={`cc-md-file-chip${isCodeLabel ? ' mono' : ''}`}
                onClick={() => onOpenFilePath(openPath)}
                title={`点击在右侧预览图片：${fullPath}`}
              >
                <ImageIcon size={12} />
                <span>{display}</span>
              </button>,
            );
          } else {
            nodes.push(
              <code
                key={`${keyPrefix}-imgref-${idx++}`}
                className="cc-md-inline-code cc-md-local-ref"
                title={fullPath}
              >
                {display}
              </code>,
            );
          }
        }
      }
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      const inner = tok.slice(1, -1);
      const upper = inner.trim().toUpperCase();
      if (upper === 'PASS' || upper === 'PASSED' || upper === 'OK') {
        nodes.push(
          <span key={`${keyPrefix}-sp-${idx++}`} className="cc-md-status pass mono">
            {inner}
          </span>,
        );
      } else if (upper === 'REJECT' || upper === 'REJECTED' || upper === 'FAIL' || upper === 'FAILED') {
        nodes.push(
          <span key={`${keyPrefix}-sf-${idx++}`} className="cc-md-status fail mono">
            {inner}
          </span>,
        );
      } else {
        const fileCandidate = !inLink && (onOpenFilePath || resolveLocalImageUrl) ? extractClickableFileRef(inner) : null;
        if (!inLink && fileCandidate && (onOpenFilePath || resolveLocalImageUrl)) {
          const isImgFile = isImageFilePath(fileCandidate.path);
          const resolvedImgUrl = isImgFile && !fileCandidate.line ? resolveLocalImageUrl?.(fileCandidate.path) ?? null : null;
          if (resolvedImgUrl && onZoomImage) {
            nodes.push(
              <button
                key={`${keyPrefix}-f-${idx++}`}
                type="button"
                className="cc-md-file-chip mono"
                title={`点击放大预览图片：${fileCandidate.path}`}
                onClick={() => onZoomImage(resolvedImgUrl, fileCandidate.path, fileCandidate.path)}
              >
                <ImageIcon size={12} />
                <span>{inner}</span>
              </button>,
            );
          } else if (onOpenFilePath) {
            nodes.push(
              <button
                key={`${keyPrefix}-f-${idx++}`}
                type="button"
                className="cc-md-file-chip mono"
                title={`点击在右侧文件预览中打开 ${fileCandidate.path}${fileCandidate.line ? ` 第 ${fileCandidate.line} 行` : ''}`}
                onClick={() => onOpenFilePath(fileCandidate.path, fileCandidate.line)}
              >
                {isImgFile && <ImageIcon size={12} />}
                <span>{inner}</span>
              </button>,
            );
          } else {
            nodes.push(
              <code key={`${keyPrefix}-c-${idx++}`} className="cc-md-inline-code">
                {inner}
              </code>,
            );
          }
        } else {
          nodes.push(
            <code key={`${keyPrefix}-c-${idx++}`} className="cc-md-inline-code">
              {inner}
            </code>,
          );
        }
      }
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      const inner = tok.slice(2, -2);
      nodes.push(
        <strong key={`${keyPrefix}-b-${idx++}`} className="cc-md-strong">
          {depth < 2 ? renderInline(inner, `${keyPrefix}-b-${idx}`, onOpenFilePath, onZoomImage, depth + 1, resolveLocalImageUrl, inLink) : inner}
        </strong>,
      );
    } else if (tok.startsWith('~~') && tok.endsWith('~~')) {
      const inner = tok.slice(2, -2);
      nodes.push(
        <del key={`${keyPrefix}-del-${idx++}`} style={{ opacity: 0.72 }}>
          {depth < 2 ? renderInline(inner, `${keyPrefix}-del-${idx}`, onOpenFilePath, onZoomImage, depth + 1, resolveLocalImageUrl, inLink) : inner}
        </del>,
      );
    } else if (tok.startsWith('*') && tok.endsWith('*') && tok.length > 2) {
      const inner = tok.slice(1, -1);
      nodes.push(
        <em key={`${keyPrefix}-em-${idx++}`}>
          {depth < 2 ? renderInline(inner, `${keyPrefix}-em-${idx}`, onOpenFilePath, onZoomImage, depth + 1, resolveLocalImageUrl, inLink) : inner}
        </em>,
      );
    } else if (tok.startsWith('[')) {
      const lm = tok.match(/^\[((?:[^[\]\n]|\[[^[\]\n]*\])+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)$/);
      if (lm) {
        const linkLabel = lm[1];
        const linkTarget = lm[2];
        if (/^https?:\/\//i.test(linkTarget)) {
          if (inLink) {
            nodes.push(
              <Fragment key={`${keyPrefix}-la-${idx++}`}>
                {depth < 2
                  ? renderInline(linkLabel, `${keyPrefix}-la-${idx}`, undefined, undefined, depth + 1, undefined, true)
                  : linkLabel}
              </Fragment>,
            );
          } else {
            nodes.push(
              <a
                key={`${keyPrefix}-la-${idx++}`}
                href={linkTarget}
                target="_blank"
                rel="noopener noreferrer"
                className="cc-md-link"
              >
                {depth < 2
                  ? renderInline(linkLabel, `${keyPrefix}-la-${idx}`, undefined, undefined, depth + 1, undefined, true)
                  : linkLabel}
              </a>,
            );
          }
        } else {
          const plainLabel = linkLabel.replace(/^`(.+)`$/, '$1');
          const { display, fullPath, openPath, openLine, isCodeLabel } = compactLocalLinkLabel(plainLabel, linkTarget);
          const isImgFile = isImageFilePath(openPath ?? fullPath);
          const resolvedImgUrl =
            !inLink && isImgFile && openPath && !openLine ? resolveLocalImageUrl?.(openPath) ?? null : null;
          if (!inLink && openPath && resolvedImgUrl && onZoomImage) {
            nodes.push(
              <button
                key={`${keyPrefix}-lf-${idx++}`}
                type="button"
                className={`cc-md-file-chip${isCodeLabel ? ' mono' : ''}`}
                title={`点击放大预览图片：${fullPath}`}
                onClick={() => onZoomImage(resolvedImgUrl, fullPath, openPath)}
              >
                <ImageIcon size={12} />
                <span>{display}</span>
              </button>,
            );
          } else if (!inLink && openPath && onOpenFilePath) {
            nodes.push(
              <button
                key={`${keyPrefix}-lf-${idx++}`}
                type="button"
                className={`cc-md-file-chip${isCodeLabel ? ' mono' : ''}`}
                title={`点击在右侧预览：${fullPath}${openLine ? ` (第 ${openLine} 行)` : ''}`}
                onClick={() => onOpenFilePath(openPath, openLine)}
              >
                {isImgFile && <ImageIcon size={12} />}
                <span>{display}</span>
              </button>,
            );
          } else {
            nodes.push(
              <code
                key={`${keyPrefix}-lp-${idx++}`}
                className="cc-md-inline-code cc-md-local-ref"
                title={fullPath}
              >
                {display}
              </code>,
            );
          }
        }
      }
    } else if (/^https?:\/\//.test(tok)) {
      if (inLink) {
        nodes.push(<Fragment key={`${keyPrefix}-a-${idx++}`}>{tok}</Fragment>);
      } else {
        // Trim trailing ASCII sentence punctuation, quotes, and unbalanced closing ')' / ']' from bare URLs
        let url = tok;
        let trailing = '';
        while (url.length > 0) {
          const last = url[url.length - 1]!;
          if (/[.,;:!?'"。，；：！？]/.test(last)) {
            trailing = last + trailing;
            url = url.slice(0, -1);
            continue;
          }
          if (last === ')' && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)) {
            trailing = ')' + trailing;
            url = url.slice(0, -1);
            continue;
          }
          if (last === ']' && (url.match(/\[/g)?.length ?? 0) < (url.match(/\]/g)?.length ?? 0)) {
            trailing = ']' + trailing;
            url = url.slice(0, -1);
            continue;
          }
          break;
        }
        if (/^https?:\/\/\S/i.test(url)) {
          nodes.push(
            <a
              key={`${keyPrefix}-a-${idx++}`}
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="cc-md-link mono"
            >
              {url}
            </a>,
          );
          if (trailing) {
            nodes.push(<Fragment key={`${keyPrefix}-tr-${idx++}`}>{trailing}</Fragment>);
          }
        } else {
          nodes.push(<Fragment key={`${keyPrefix}-tr-${idx++}`}>{tok}</Fragment>);
        }
      }
    }
    lastIdx = match.index + tok.length;
  }

  if (lastIdx < line.length) {
    nodes.push(<Fragment key={`${keyPrefix}-e-${idx++}`}>{line.slice(lastIdx)}</Fragment>);
  }
  return nodes;
}

function CodeBlock({
  lang,
  title,
  code,
  onRunCommandInTerminal,
}: {
  lang: string;
  title?: string;
  code: string;
  onRunCommandInTerminal?: (command: string) => void;
}) {
  const copyFb = useCopyFeedback(1500);
  const [wrapped, setWrapped] = useState(false);
  const [sentToTerm, setSentToTerm] = useState(false);
  const sentTimerRef = useRef<number | null>(null);
  const runMultiConfirm = useConfirmArm(3500);
  const { disarm: disarmRunMultiConfirm } = runMultiConfirm;
  const codeLines = code.split('\n');
  const isLong = codeLines.length > 48;
  const [folded, setFolded] = useState<boolean | null>(null);
  const effectiveCollapsed = isLong && (folded ?? true);
  const isDiff = lang.toLowerCase() === 'diff' || lang.toLowerCase() === 'patch';
  const displayed = effectiveCollapsed ? codeLines.slice(0, 24) : codeLines;
  const displayedText = displayed.join('\n');
  const highlightSkipReason = !isDiff && lang ? getHighlightSkipReason(displayedText, lang) : null;
  const trimmedCmd = code.trim();
  const isMultiLineShell = trimmedCmd.includes('\n');
  const canRunShell =
    Boolean(onRunCommandInTerminal) &&
    SHELL_LANG_RE.test(lang) &&
    trimmedCmd.length > 0 &&
    trimmedCmd.length <= 2000 &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmedCmd);

  useEffect(() => {
    disarmRunMultiConfirm();
    setSentToTerm(false);
    if (sentTimerRef.current !== null) {
      window.clearTimeout(sentTimerRef.current);
      sentTimerRef.current = null;
    }
  }, [code, disarmRunMultiConfirm]);

  useEffect(() => {
    return () => {
      if (sentTimerRef.current !== null) window.clearTimeout(sentTimerRef.current);
    };
  }, []);

  function fireRunShell() {
    onRunCommandInTerminal?.(trimmedCmd);
    setSentToTerm(true);
    if (sentTimerRef.current !== null) window.clearTimeout(sentTimerRef.current);
    sentTimerRef.current = window.setTimeout(() => {
      setSentToTerm(false);
      sentTimerRef.current = null;
    }, 1500);
  }

  return (
    <div className="cc-md-codewrap">
      <div className="cc-md-codebar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          {title ? (
            <>
              <FileCodeIcon size={12} />
              <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {title}
              </span>
            </>
          ) : (
            <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {lang || 'code'}
            </span>
          )}
          <span className="cc-md-code-lines" style={{ flexShrink: 0 }}>
            {codeLines.length} 行
          </span>
          {highlightSkipReason === 'oversized' && (
            <span className="cc-md-code-lines" style={{ flexShrink: 0 }} title="代码块过大，已跳过语法高亮以保持流畅">
              未高亮
            </span>
          )}
        </div>
        <div className="cc-md-code-actions">
          {isLong && (
            <button
              type="button"
              className="cc-md-copy"
              aria-expanded={!effectiveCollapsed}
              onClick={() => setFolded(!effectiveCollapsed)}
            >
              {effectiveCollapsed ? `展开 (${codeLines.length} 行)` : '折叠'}
            </button>
          )}
          <button
            type="button"
            className={`cc-md-copy ${wrapped ? 'is-active' : ''}`}
            title={wrapped ? '取消自动换行' : '开启自动换行'}
            aria-label={wrapped ? '取消自动换行' : '开启自动换行'}
            aria-pressed={wrapped}
            onClick={() => setWrapped((v) => !v)}
          >
            <WrapTextIcon size={12} />
          </button>
          {canRunShell && (
            <button
              type="button"
              className={`cc-md-copy${runMultiConfirm.armed ? ' v3-inline-confirm-danger' : sentToTerm ? ' is-active' : ''}`}
              title={isMultiLineShell ? '发送多行脚本至右侧终端（需二次点击确认）' : '发送到右侧终端'}
              onClick={() => {
                if (isMultiLineShell) {
                  runMultiConfirm.trigger(fireRunShell);
                } else {
                  fireRunShell();
                }
              }}
            >
              {sentToTerm ? <CheckIcon size={11} /> : <PlayIcon size={11} />}
              <span>
                {sentToTerm
                  ? '已发送'
                  : runMultiConfirm.armed
                    ? `确认执行 ${codeLines.length} 行？`
                    : '终端'}
              </span>
            </button>
          )}
          <button
            type="button"
            className={`cc-md-copy${copyFb.state === 'ok' ? ' is-ok' : copyFb.state === 'fail' ? ' is-fail' : ''}`}
            title="复制代码"
            onClick={() => void copyFb.copy(code)}
          >
            {copyFb.state === 'ok' ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
            <span>{copyFb.state === 'ok' ? '已复制' : copyFb.state === 'fail' ? '复制失败' : '复制'}</span>
          </button>
        </div>
        <span className="cc-sr-only" role="status" aria-live="polite">
          {copyFb.state === 'ok' ? '已复制代码' : copyFb.state === 'fail' ? '复制代码失败' : ''}
        </span>
      </div>
      <pre className={`cc-md-pre mono ${wrapped ? 'is-wrapped' : ''}`}>
        {isDiff ? (
          displayed.map((ln, i) => {
            const cls =
              ln.startsWith('+') && !ln.startsWith('+++')
                ? 'cc-md-diff-add'
                : ln.startsWith('-') && !ln.startsWith('---')
                  ? 'cc-md-diff-del'
                  : ln.startsWith('@@')
                    ? 'cc-md-diff-hunk'
                    : '';
            return (
              <div key={i} className={cls}>
                {ln || ' '}
              </div>
            );
          })
        ) : (
          <CodeHighlight code={displayedText} lang={lang} />
        )}
      </pre>
      {effectiveCollapsed ? (
        <button
          type="button"
          className="cc-md-collapsed-hint"
          aria-expanded={false}
          onClick={() => setFolded(false)}
        >
          … 点击展开其余 {codeLines.length - displayed.length} 行 …
        </button>
      ) : isLong ? (
        <button
          type="button"
          className="cc-md-collapsed-hint"
          aria-expanded={true}
          onClick={() => setFolded(true)}
        >
          收起代码块 ({codeLines.length} 行)
        </button>
      ) : null}
    </div>
  );
}

interface ParsedListCodeBlock {
  lang: string;
  title?: string;
  code: string;
}

interface ParsedListItem {
  indent: number;
  ordered: boolean;
  marker: string;
  checked?: boolean;
  text: string;
  codeBlocks?: ParsedListCodeBlock[];
}

function parseTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i++;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  return /^\|?[\s:|-]+\|?$/.test(trimmed);
}

export function parseTableAlignments(
  separatorLine: string,
): Array<'left' | 'center' | 'right' | null> {
  return parseTableRow(separatorLine).map((cell) => {
    const trimmed = cell.trim();
    const left = trimmed.startsWith(':');
    const right = trimmed.endsWith(':');
    if (left && right && trimmed.length >= 2) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return null;
  });
}

function stripCommonIndent(lines: string[], maxStrip: number): string[] {
  if (maxStrip <= 0) return lines;
  return lines.map((ln) => {
    let count = 0;
    while (count < maxStrip && count < ln.length && ln[count] === ' ') count++;
    return ln.slice(count);
  });
}

export function MarkdownContent({
  text,
  onOpenFilePath,
  onZoomImage,
  onRunCommandInTerminal,
  resolveLocalImageUrl,
}: MarkdownContentProps) {
  const [failedGalleryPaths, setFailedGalleryPaths] = useState<Record<string, true>>({});
  const [galleryExpanded, setGalleryExpanded] = useState(false);
  useEffect(() => {
    setFailedGalleryPaths((prev) => (Object.keys(prev).length === 0 ? prev : {}));
  }, [text]);
  if (!text) return null;

  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockIdx = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Collapsible <details><summary>...</summary>...</details> block
    if (/^\s*<details(?:\s[^>]*)?>\s*$/i.test(line)) {
      const innerLines: string[] = [];
      let summaryText = '详细信息';
      i++;
      while (i < lines.length && !/^\s*<\/details>\s*$/i.test(lines[i]!)) {
        const sumMatch = lines[i]!.match(/^\s*<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary>\s*$/i);
        if (sumMatch) {
          summaryText = sumMatch[1]!.trim() || summaryText;
        } else {
          innerLines.push(lines[i]!);
        }
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        <details key={`det-${blockIdx++}`} className="cc-md-details">
          <summary>{summaryText}</summary>
          <div className="cc-md-details-body">
            <MarkdownContent
              text={innerLines.join('\n').trim()}
              onOpenFilePath={onOpenFilePath}
              onZoomImage={onZoomImage}
              onRunCommandInTerminal={onRunCommandInTerminal}
              resolveLocalImageUrl={resolveLocalImageUrl}
            />
          </div>
        </details>,
      );
      continue;
    }

    // Fenced code block (```/~~~~ lang [title])
    const fenceOpen = matchCodeFenceOpen(line);
    if (fenceOpen) {
      const { lang, title } = parseCodeFenceHeader(fenceOpen.info);
      const baseIndent = fenceOpen.indentLen;
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !isCodeFenceClose(lines[i]!, fenceOpen)) {
        codeLines.push(lines[i]!);
        i++;
      }
      const closed = i < lines.length;
      if (closed) i++;
      const cleanCode = stripCommonIndent(codeLines, baseIndent).join('\n');
      if (!closed) {
        blocks.push(<pre key={`cb-${blockIdx++}`} className="cc-md-pre mono">{cleanCode}</pre>);
      } else if (lang.toLowerCase() === 'mermaid') {
        blocks.push(<MermaidBlock key={`mmd-${blockIdx++}`} code={cleanCode} onZoomImage={onZoomImage} />);
      } else {
        blocks.push(
          <CodeBlock
            key={`cb-${blockIdx++}`}
            lang={lang}
            title={title}
            code={cleanCode}
            onRunCommandInTerminal={onRunCommandInTerminal}
          />,
        );
      }
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      blocks.push(<hr key={`hr-${blockIdx++}`} className="cc-md-hr" />);
      i++;
      continue;
    }

    // Markdown Table (header | separator | rows)
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = parseTableRow(line);
      const alignments = parseTableAlignments(lines[i + 1]!);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes('|')) {
        rows.push(parseTableRow(lines[i]!));
        i++;
      }
      const keyBase = `tbl-${blockIdx++}`;
      blocks.push(
        <div key={keyBase} className="cc-md-table-wrap">
          <table className="cc-md-table">
            <thead>
              <tr>
                {headers.map((h, hi) => {
                  const align = alignments[hi] ?? null;
                  return (
                    <th key={hi} className={align ? `is-align-${align}` : undefined}>
                      {renderInline(h, `${keyBase}-h-${hi}`, onOpenFilePath, onZoomImage, 0, resolveLocalImageUrl)}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {headers.map((_, ci) => {
                    const align = alignments[ci] ?? null;
                    return (
                      <td key={ci} className={align ? `is-align-${align}` : undefined}>
                        {renderInline(row[ci] ?? '', `${keyBase}-r-${ri}-${ci}`, onOpenFilePath, onZoomImage, 0, resolveLocalImageUrl)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Heading (# through ######)
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      const level = heading[1]!.length;
      const content = renderInline(heading[2]!, `h-${blockIdx}`, onOpenFilePath, onZoomImage, 0, resolveLocalImageUrl);
      const levelCls = `h-lv${Math.min(level, 4)}`;
      const HeadingTag = level <= 1 ? 'h2' : level === 2 ? 'h3' : level === 3 ? 'h4' : 'h5';
      blocks.push(
        <HeadingTag
          key={`h-${blockIdx++}`}
          className={`cc-md-heading ${levelCls}${blocks.length === 0 ? ' is-first' : ''}`}
        >
          {content}
        </HeadingTag>,
      );
      i++;
      continue;
    }

    // Blockquote / Admonition Callout
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ''));
        i++;
      }
      const firstLine = quoteLines[0] ?? '';
      const alertMatch = firstLine.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
      const keyBase = `bq-${blockIdx++}`;
      if (alertMatch) {
        const kind = alertMatch[1]!.toUpperCase();
        const tone = kind === 'WARNING' || kind === 'CAUTION' ? 'amber' : 'blue';
        const bodyLines = [alertMatch[2]!, ...quoteLines.slice(1)].filter((l) => l.trim().length > 0);
        blocks.push(
          <div key={keyBase} className={`cc-md-callout ${tone}`}>
            <div className="cc-md-callout-title">{kind}</div>
            {bodyLines.map((ql, qi) => (
              <div key={qi}>{renderInline(ql, `${keyBase}-${qi}`, onOpenFilePath, onZoomImage, 0, resolveLocalImageUrl)}</div>
            ))}
          </div>,
        );
      } else {
        blocks.push(
          <blockquote key={keyBase} className="cc-md-quote">
            {quoteLines.map((ql, qi) => (
              <div key={qi}>{renderInline(ql, `${keyBase}-${qi}`, onOpenFilePath, onZoomImage, 0, resolveLocalImageUrl)}</div>
            ))}
          </blockquote>,
        );
      }
      continue;
    }

    // Callout paragraph starting with 生效提示： / 注意： / 警告： / 提示：
    if (/^(?:生效提示|注意|警告|重要提示)[：:]/.test(line.trim())) {
      const calloutLines: string[] = [];
      while (i < lines.length && lines[i]!.trim() && !matchCodeFenceOpen(lines[i]!)) {
        calloutLines.push(lines[i]!.trim());
        i++;
      }
      const keyBase = `co-${blockIdx++}`;
      blocks.push(
        <div key={keyBase} className="cc-md-callout amber">
          {calloutLines.map((cl, ci) => (
            <div key={ci}>{renderInline(cl, `${keyBase}-${ci}`, onOpenFilePath, onZoomImage, 0, resolveLocalImageUrl)}</div>
          ))}
        </div>,
      );
      continue;
    }

    // Nested Multi-Level Lists (supports mixed bullets, task checkboxes, numbered items, and nested indented code blocks)
    const listMatch = line.match(/^(\s*)(?:([-*•◦▪])|(\d+\.))\s+(.+)$/);
    if (listMatch) {
      const listItems: ParsedListItem[] = [];
      while (i < lines.length) {
        const curLine = lines[i]!;
        const lm = curLine.match(/^(\s*)(?:([-*•◦▪])|(\d+\.))\s+(.+)$/);
        if (lm) {
          const spaces = lm[1]!.replace(/\t/g, '  ').length;
          const level = Math.min(3, Math.floor(spaces / 2));
          let rawBody = lm[4]!;
          let checked: boolean | undefined;
          if (!lm[3]) {
            const taskMatch = rawBody.match(/^\[([ xX])\]\s+(.+)$/);
            if (taskMatch) {
              checked = taskMatch[1]!.toLowerCase() === 'x';
              rawBody = taskMatch[2]!;
            }
          }
          listItems.push({
            indent: level,
            ordered: Boolean(lm[3]),
            marker: lm[3] || (level === 0 ? '•' : level === 1 ? '▪' : '◦'),
            ...(checked !== undefined ? { checked } : {}),
            text: rawBody,
          });
          i++;
          continue;
        }

        // Indented fenced code block belonging to previous list item
        const indentedFence = listItems.length > 0 ? matchCodeFenceOpen(curLine, 2) : null;
        if (indentedFence) {
          const { lang, title } = parseCodeFenceHeader(indentedFence.info);
          const baseIndent = indentedFence.indentLen;
          const codeLines: string[] = [];
          i++;
          while (i < lines.length && !isCodeFenceClose(lines[i]!, indentedFence)) {
            codeLines.push(lines[i]!);
            i++;
          }
          if (i < lines.length) i++;
          const prev = listItems[listItems.length - 1]!;
          if (!prev.codeBlocks) prev.codeBlocks = [];
          prev.codeBlocks.push({
            lang,
            title,
            code: stripCommonIndent(codeLines, baseIndent).join('\n'),
          });
          continue;
        }

        // Single blank line inside a list if followed by another list item or indented code block
        if (
          !curLine.trim() &&
          listItems.length > 0 &&
          i + 1 < lines.length &&
          (/^(\s*)(?:([-*•◦▪])|(\d+\.))\s+/.test(lines[i + 1]!) || Boolean(matchCodeFenceOpen(lines[i + 1]!, 2)))
        ) {
          i++;
          continue;
        }

        if (
          listItems.length > 0 &&
          /^\s{2,}\S/.test(curLine) &&
          !matchCodeFenceOpen(curLine) &&
          !curLine.includes('|')
        ) {
          // Indented continuation line belonging to previous list item
          listItems[listItems.length - 1]!.text += ` ${curLine.trim()}`;
          i++;
          continue;
        }
        break;
      }
      const keyBase = `lst-${blockIdx++}`;
      blocks.push(
        <div key={keyBase} className="cc-md-nested-list">
          {listItems.map((it, li) => (
            <div
              key={li}
              className="cc-md-nested-row"
              style={it.indent > 0 ? ({ '--md-indent-level': it.indent } as CSSProperties) : undefined}
            >
              {it.checked !== undefined ? (
                <span
                  className={`cc-md-task-box ${it.checked ? 'is-checked' : ''}`}
                  aria-label={it.checked ? '已完成' : '未完成'}
                >
                  {it.checked ? <CheckIcon size={10} /> : null}
                </span>
              ) : it.ordered ? (
                <span className="cc-md-marker ordered">{it.marker}</span>
              ) : (
                <span className={`cc-md-marker bullet lv-${it.indent}`} aria-hidden="true" />
              )}
              <div className="cc-md-nested-body">
                <span>{renderInline(it.text, `${keyBase}-${li}`, onOpenFilePath, onZoomImage, 0, resolveLocalImageUrl)}</span>
                {it.codeBlocks && it.codeBlocks.length > 0 && (
                  <div className="cc-md-nested-codes">
                    {it.codeBlocks.map((cb, cbi) =>
                      cb.lang.toLowerCase() === 'mermaid' ? (
                        <MermaidBlock key={cbi} code={cb.code} onZoomImage={onZoomImage} />
                      ) : (
                        <CodeBlock
                          key={cbi}
                          lang={cb.lang}
                          title={cb.title}
                          code={cb.code}
                          onRunCommandInTerminal={onRunCommandInTerminal}
                        />
                      ),
                    )}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>,
      );
      continue;
    }

    // Paragraph (collect consecutive non-special lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !matchCodeFenceOpen(lines[i]!) &&
      !/^\s*<details(?:\s[^>]*)?>\s*$/i.test(lines[i]!) &&
      !/^(#{1,6})\s+/.test(lines[i]!) &&
      !/^\s*(?:[-*•◦▪]|\d+\.)\s+/.test(lines[i]!) &&
      !/^\s*>\s?/.test(lines[i]!) &&
      !/^(?:生效提示|注意|警告|重要提示)[：:]/.test(lines[i]!.trim()) &&
      !/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(lines[i]!) &&
      !(lines[i]!.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!))
    ) {
      paraLines.push(lines[i]!);
      i++;
    }
    const keyBase = `p-${blockIdx++}`;
    blocks.push(
      <p key={keyBase} className="cc-md-p">
        {paraLines.map((pl, pi) => (
          <Fragment key={pi}>
            {pi > 0 && <br />}
            {renderInline(pl, `${keyBase}-${pi}`, onOpenFilePath, onZoomImage, 0, resolveLocalImageUrl)}
          </Fragment>
        ))}
      </p>,
    );
  }

  const allReferencedImages = resolveLocalImageUrl
    ? extractReferencedLocalImagesAll(text)
        .filter((item) => !failedGalleryPaths[item.path])
        .map((item) => {
          const url = resolveLocalImageUrl(item.path);
          return url ? { ...item, url } : null;
        })
        .filter((x): x is { path: string; label: string; url: string } => x !== null)
    : [];
  const referencedImages = galleryExpanded ? allReferencedImages : allReferencedImages.slice(0, 6);
  const hiddenGalleryCount = Math.max(0, allReferencedImages.length - referencedImages.length);

  return (
    <div className="cc-md">
      {blocks}
      {referencedImages.length > 0 && (
        <div className="cc-md-local-img-gallery" aria-label="图片预览">
          {referencedImages.map((img) => (
            <LocalImagePreviewCard
              key={img.url}
              src={img.url}
              alt={img.label}
              filePath={img.path}
              onZoomImage={onZoomImage}
              onOpenFilePath={onOpenFilePath}
              onLoadFailed={() =>
                setFailedGalleryPaths((prev) =>
                  prev[img.path] ? prev : { ...prev, [img.path]: true },
                )
              }
            />
          ))}
          {hiddenGalleryCount > 0 && (
            <button
              type="button"
              className="cc-mini-btn"
              onClick={() => setGalleryExpanded(true)}
            >
              +{hiddenGalleryCount} 张未预览（点击展开）
            </button>
          )}
        </div>
      )}
    </div>
  );
}
