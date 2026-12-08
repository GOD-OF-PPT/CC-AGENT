import { Fragment, useState, type ReactNode } from 'react';
import { parseFileLineRef, type ParsedFileLineRef } from '../../features/workbench/timeline/timelineModel';
import { CodeHighlight } from './CodeHighlight';
import { MermaidBlock } from './MermaidBlock';

export { parseFileLineRef };

interface MarkdownContentProps {
  text: string;
  onOpenFilePath?: (filePath: string, line?: number) => void;
  onZoomImage?: (src: string, alt?: string) => void;
}

function extractClickableFileRef(codeText: string): ParsedFileLineRef | null {
  return parseFileLineRef(codeText);
}

function compactLocalLinkLabel(
  label: string,
  rawTarget: string,
): { display: string; fullPath: string; openPath: string | null; openLine?: number } {
  let cleanTarget = rawTarget.trim();
  if (cleanTarget.startsWith('file:///')) {
    cleanTarget = cleanTarget.slice('file:///'.length);
  }
  // Normalize Codex Windows `/C:/Users/...` -> `C:/Users/...`
  if (/^\/[A-Za-z]:[\\/]/.test(cleanTarget)) {
    cleanTarget = cleanTarget.slice(1);
  }
  try {
    cleanTarget = decodeURIComponent(cleanTarget);
  } catch {
    // keep raw if malformed URI escape
  }
  const fullPath = cleanTarget;

  let openLine: number | undefined;
  let noAnchor = cleanTarget;
  const hashMatch = noAnchor.match(/#L(\d+)(?:-L?\d+)?$/i);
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

  const normalizedSlashes = noAnchor.replace(/\\/g, '/').replace(/^\.\//, '');
  const isAbs = normalizedSlashes.startsWith('/') || /^[A-Za-z]:\//.test(normalizedSlashes);
  const openPath = !isAbs && normalizedSlashes ? normalizedSlashes : null;

  let display = label.trim() || fullPath;
  // Shorten ultra-long raw absolute path labels (e.g. C:\Users\KSG\.codex\worktrees\84b6\tuilan-demo)
  if (display.length > 44 && (/^[\\/]?[A-Za-z]:[\\/]/.test(display) || display.startsWith('/'))) {
    const parts = display.replace(/\\/g, '/').split('/').filter(Boolean);
    if (parts.length > 3) {
      display = `…/${parts.slice(-3).join('/')}`;
    }
  }
  return { display, fullPath, openPath, openLine };
}

function renderInline(
  line: string,
  keyPrefix: string,
  onOpenFilePath?: (filePath: string, line?: number) => void,
  onZoomImage?: (src: string, alt?: string) => void,
  depth = 0,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  // Tokenize Markdown images, inline code, bold, strikethrough, ANY [label](target) link, and bare URLs
  const tokenRe =
    /(!\[[^\]]*\]\([^)]+\)|`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\s]+\)|https?:\/\/[^\s)<>]+)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(<Fragment key={`${keyPrefix}-t-${idx++}`}>{line.slice(lastIdx, match.index)}</Fragment>);
    }
    const tok = match[0];

    if (tok.startsWith('![')) {
      const im = tok.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
      if (im) {
        const alt = im[1] || '图片';
        const src = im[2].trim();
        if (src.startsWith('data:image/') || src.startsWith('https://') || src.startsWith('http://') || src.startsWith('/api/')) {
          nodes.push(
            <button
              key={`${keyPrefix}-img-${idx++}`}
              type="button"
              className="cc-md-img-btn"
              onClick={() => onZoomImage?.(src, alt)}
              title={`点击放大查看：${alt}`}
            >
              <img src={src} alt={alt} className="cc-md-img" />
            </button>,
          );
        } else {
          const clean = src.replace(/^\.[\\/]/, '').replace(/\\/g, '/');
          nodes.push(
            <button
              key={`${keyPrefix}-imgchip-${idx++}`}
              type="button"
              className="cc-md-file-chip mono"
              onClick={() => onOpenFilePath?.(clean)}
              title={`点击在右侧预览图片：${clean}`}
            >
              <span aria-hidden="true">🖼</span>
              <span>{alt || clean}</span>
            </button>,
          );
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
        const fileCandidate = onOpenFilePath ? extractClickableFileRef(inner) : null;
        if (fileCandidate && onOpenFilePath) {
          const isImgFile = /\.(?:png|jpg|jpeg|gif|webp|svg)$/i.test(fileCandidate.path);
          nodes.push(
            <button
              key={`${keyPrefix}-f-${idx++}`}
              type="button"
              className="cc-md-file-chip mono"
              title={`点击在右侧文件预览中打开 ${fileCandidate.path}${fileCandidate.line ? ` 第 ${fileCandidate.line} 行` : ''}`}
              onClick={() => onOpenFilePath(fileCandidate.path, fileCandidate.line)}
            >
              <span aria-hidden="true">{isImgFile ? '🖼' : '📄'}</span>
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
      }
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      const inner = tok.slice(2, -2);
      nodes.push(
        <strong key={`${keyPrefix}-b-${idx++}`} style={{ color: 'var(--ink)', fontWeight: 600 }}>
          {depth < 2 ? renderInline(inner, `${keyPrefix}-b-${idx}`, onOpenFilePath, onZoomImage, depth + 1) : inner}
        </strong>,
      );
    } else if (tok.startsWith('~~') && tok.endsWith('~~')) {
      const inner = tok.slice(2, -2);
      nodes.push(
        <del key={`${keyPrefix}-del-${idx++}`} style={{ opacity: 0.72 }}>
          {depth < 2 ? renderInline(inner, `${keyPrefix}-del-${idx}`, onOpenFilePath, onZoomImage, depth + 1) : inner}
        </del>,
      );
    } else if (tok.startsWith('[')) {
      const lm = tok.match(/^\[([^\]\n]+)\]\(([^)\s]+)\)$/);
      if (lm) {
        const linkLabel = lm[1];
        const linkTarget = lm[2];
        if (/^https?:\/\//i.test(linkTarget)) {
          nodes.push(
            <a
              key={`${keyPrefix}-la-${idx++}`}
              href={linkTarget}
              target="_blank"
              rel="noreferrer"
              className="cc-md-link"
            >
              {linkLabel}
            </a>,
          );
        } else {
          const { display, fullPath, openPath, openLine } = compactLocalLinkLabel(linkLabel, linkTarget);
          const isImgFile = /\.(?:png|jpg|jpeg|gif|webp|svg)$/i.test(fullPath);
          if (openPath && onOpenFilePath) {
            nodes.push(
              <button
                key={`${keyPrefix}-lf-${idx++}`}
                type="button"
                className="cc-md-file-chip mono"
                title={`点击在右侧预览：${fullPath}${openLine ? ` (第 ${openLine} 行)` : ''}`}
                onClick={() => onOpenFilePath(openPath, openLine)}
              >
                <span aria-hidden="true">{isImgFile ? '🖼' : '📄'}</span>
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
      nodes.push(
        <a
          key={`${keyPrefix}-a-${idx++}`}
          href={tok}
          target="_blank"
          rel="noreferrer"
          className="cc-md-link mono"
        >
          {tok}
        </a>,
      );
    }
    lastIdx = match.index + tok.length;
  }

  if (lastIdx < line.length) {
    nodes.push(<Fragment key={`${keyPrefix}-e-${idx++}`}>{line.slice(lastIdx)}</Fragment>);
  }
  return nodes;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const codeLines = code.split('\n');
  const isLong = codeLines.length > 28;
  const [collapsed, setCollapsed] = useState(isLong);
  const isDiff = lang.toLowerCase() === 'diff' || lang.toLowerCase() === 'patch';
  const displayed = collapsed ? codeLines.slice(0, 16) : codeLines;

  return (
    <div className="cc-md-codewrap">
      <div className="cc-md-codebar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="mono">{lang || 'code'}</span>
          <span className="mono" style={{ opacity: 0.65 }}>{codeLines.length} 行</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {isLong && (
            <button
              type="button"
              className="cc-md-copy"
              onClick={() => setCollapsed((v) => !v)}
            >
              {collapsed ? `展开全部 (${codeLines.length} 行)` : '折叠代码'}
            </button>
          )}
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
      <pre className="cc-md-pre mono">
        {isDiff ? (
          displayed.map((ln, i) => {
            const cls = ln.startsWith('+') && !ln.startsWith('+++')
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
          <CodeHighlight code={displayed.join('\n')} lang={lang} />
        )}
        {collapsed && (
          <div className="cc-md-collapsed-hint">… 已折叠其余 {codeLines.length - displayed.length} 行 …</div>
        )}
      </pre>
    </div>
  );
}

interface ParsedListItem {
  indent: number;
  ordered: boolean;
  marker: string;
  text: string;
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

export function MarkdownContent({ text, onOpenFilePath, onZoomImage }: MarkdownContentProps) {
  if (!text) return null;

  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockIdx = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block (even if indented inside a list)
    const fence = line.match(/^\s*```([a-zA-Z0-9_+-]*)\s*$/);
    if (fence) {
      const lang = fence[1] || '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      if (lang.toLowerCase() === 'mermaid') {
        blocks.push(<MermaidBlock key={`mmd-${blockIdx++}`} code={codeLines.join('\n')} />);
      } else {
        blocks.push(<CodeBlock key={`cb-${blockIdx++}`} lang={lang} code={codeLines.join('\n')} />);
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
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = parseTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(parseTableRow(lines[i]));
        i++;
      }
      const keyBase = `tbl-${blockIdx++}`;
      blocks.push(
        <div key={keyBase} className="cc-md-table-wrap">
          <table className="cc-md-table">
            <thead>
              <tr>
                {headers.map((h, hi) => (
                  <th key={hi}>{renderInline(h, `${keyBase}-h-${hi}`, onOpenFilePath, onZoomImage)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {headers.map((_, ci) => (
                    <td key={ci}>
                      {renderInline(row[ci] ?? '', `${keyBase}-r-${ri}-${ci}`, onOpenFilePath, onZoomImage)}
                    </td>
                  ))}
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
      const level = heading[1].length;
      const content = renderInline(heading[2], `h-${blockIdx}`, onOpenFilePath, onZoomImage);
      const size = level === 1 ? 15.5 : level === 2 ? 14.5 : level === 3 ? 13.5 : 13;
      blocks.push(
        <div
          key={`h-${blockIdx++}`}
          className="cc-md-heading"
          style={{
            fontSize: size,
            marginTop: blocks.length > 0 ? 12 : 0,
          }}
        >
          {content}
        </div>,
      );
      i++;
      continue;
    }

    // Blockquote / Admonition Callout
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      const firstLine = quoteLines[0] ?? '';
      const alertMatch = firstLine.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
      const keyBase = `bq-${blockIdx++}`;
      if (alertMatch) {
        const kind = alertMatch[1].toUpperCase();
        const tone = kind === 'WARNING' || kind === 'CAUTION' ? 'amber' : 'blue';
        const bodyLines = [alertMatch[2], ...quoteLines.slice(1)].filter((l) => l.trim().length > 0);
        blocks.push(
          <div key={keyBase} className={`cc-md-callout ${tone}`}>
            <div className="cc-md-callout-title">{kind}</div>
            {bodyLines.map((ql, qi) => (
              <div key={qi}>{renderInline(ql, `${keyBase}-${qi}`, onOpenFilePath, onZoomImage)}</div>
            ))}
          </div>,
        );
      } else {
        blocks.push(
          <blockquote key={keyBase} className="cc-md-quote">
            {quoteLines.map((ql, qi) => (
              <div key={qi}>{renderInline(ql, `${keyBase}-${qi}`, onOpenFilePath, onZoomImage)}</div>
            ))}
          </blockquote>,
        );
      }
      continue;
    }

    // Callout paragraph starting with 生效提示： / 注意： / 警告： / 提示：
    if (/^(?:生效提示|注意|警告|重要提示)[：:]/.test(line.trim())) {
      const calloutLines: string[] = [];
      while (i < lines.length && lines[i].trim() && !/^\s*```/.test(lines[i])) {
        calloutLines.push(lines[i].trim());
        i++;
      }
      const keyBase = `co-${blockIdx++}`;
      blocks.push(
        <div key={keyBase} className="cc-md-callout amber">
          {calloutLines.map((cl, ci) => (
            <div key={ci}>{renderInline(cl, `${keyBase}-${ci}`, onOpenFilePath, onZoomImage)}</div>
          ))}
        </div>,
      );
      continue;
    }

    // Nested Multi-Level Lists (supports mixed bullets, sub-bullets, and numbered items with indentation)
    const listMatch = line.match(/^(\s*)(?:([-*•◦▪])|(\d+\.))\s+(.+)$/);
    if (listMatch) {
      const listItems: ParsedListItem[] = [];
      while (i < lines.length) {
        const lm = lines[i].match(/^(\s*)(?:([-*•◦▪])|(\d+\.))\s+(.+)$/);
        if (lm) {
          const spaces = lm[1].replace(/\t/g, '  ').length;
          const level = Math.min(3, Math.floor(spaces / 2));
          listItems.push({
            indent: level,
            ordered: Boolean(lm[3]),
            marker: lm[3] || (level === 0 ? '•' : level === 1 ? '▪' : '◦'),
            text: lm[4],
          });
          i++;
        } else if (
          listItems.length > 0 &&
          /^\s{2,}\S/.test(lines[i]) &&
          !/^\s*```/.test(lines[i]) &&
          !lines[i].includes('|')
        ) {
          // Indented continuation line belonging to previous list item
          listItems[listItems.length - 1].text += ` ${lines[i].trim()}`;
          i++;
        } else {
          break;
        }
      }
      const keyBase = `lst-${blockIdx++}`;
      blocks.push(
        <div key={keyBase} className="cc-md-nested-list">
          {listItems.map((it, li) => (
            <div
              key={li}
              className="cc-md-nested-row"
              style={{ paddingLeft: it.indent * 18 }}
            >
              <span className={`cc-md-marker ${it.ordered ? 'ordered mono' : ''}`}>
                {it.marker}
              </span>
              <span className="cc-md-nested-body">
                {renderInline(it.text, `${keyBase}-${li}`, onOpenFilePath, onZoomImage)}
              </span>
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
      lines[i].trim() &&
      !/^\s*```/.test(lines[i]) &&
      !/^(#{1,6})\s+/.test(lines[i]) &&
      !/^\s*(?:[-*•◦▪]|\d+\.)\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^(?:生效提示|注意|警告|重要提示)[：:]/.test(lines[i].trim()) &&
      !/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    const keyBase = `p-${blockIdx++}`;
    blocks.push(
      <p key={keyBase} className="cc-md-p">
        {paraLines.map((pl, pi) => (
          <Fragment key={pi}>
            {pi > 0 && <br />}
            {renderInline(pl, `${keyBase}-${pi}`, onOpenFilePath, onZoomImage)}
          </Fragment>
        ))}
      </p>,
    );
  }

  return <div className="cc-md">{blocks}</div>;
}
