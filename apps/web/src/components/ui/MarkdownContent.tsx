import { Fragment, useState, type ReactNode } from 'react';

interface MarkdownContentProps {
  text: string;
  onOpenFilePath?: (filePath: string) => void;
}

const FILE_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|go|py|ps1|sh|bash|zsh|yml|yaml|toml|css|scss|html|sql|rs|java|kt|swift|c|cpp|h|hpp|env|lock|txt|log|xml|vue|svelte|dockerfile)$/i;

const KNOWN_FILENAMES = new Set([
  'readme',
  'readme.md',
  'agents.md',
  'claude.md',
  'dockerfile',
  'makefile',
  'package.json',
  'go.mod',
  'cargo.toml',
  'pyproject.toml',
  'tsconfig.json',
]);

function extractClickableFilePath(codeText: string): string | null {
  const trimmed = codeText.trim();
  if (!trimmed || trimmed.length > 180 || /\s/.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) return null;
  // Strip optional :line or :line:col suffix or leading ./
  const noLine = trimmed.replace(/:\d+(?::\d+)?$/, '');
  const cleaned = noLine.replace(/^\.[\\/]/, '').replace(/\\/g, '/');
  if (!cleaned || cleaned.startsWith('/') || /^[a-zA-Z]:/.test(cleaned) || cleaned.startsWith('-')) {
    return null;
  }
  const lower = cleaned.toLowerCase();
  if (KNOWN_FILENAMES.has(lower) || FILE_EXT_RE.test(lower)) {
    return cleaned;
  }
  return null;
}

function renderInline(
  line: string,
  keyPrefix: string,
  onOpenFilePath?: (filePath: string) => void,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  // Tokenize inline code (`...`), bold (**...**), and http(s) URLs
  const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|https?:\/\/[^\s)<>]+)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(<Fragment key={`${keyPrefix}-t-${idx++}`}>{line.slice(lastIdx, match.index)}</Fragment>);
    }
    const tok = match[0];
    if (tok.startsWith('`') && tok.endsWith('`')) {
      const inner = tok.slice(1, -1);
      const fileCandidate = onOpenFilePath ? extractClickableFilePath(inner) : null;
      if (fileCandidate && onOpenFilePath) {
        nodes.push(
          <button
            key={`${keyPrefix}-f-${idx++}`}
            type="button"
            className="cc-md-file-chip mono"
            title={`点击在右侧文件预览中打开 ${fileCandidate}`}
            onClick={() => onOpenFilePath(fileCandidate)}
          >
            <span aria-hidden="true">📄</span>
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
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      nodes.push(
        <strong key={`${keyPrefix}-b-${idx++}`} style={{ color: 'var(--ink)', fontWeight: 600 }}>
          {tok.slice(2, -2)}
        </strong>,
      );
    } else if (/^https?:\/\//.test(tok)) {
      nodes.push(
        <a
          key={`${keyPrefix}-a-${idx++}`}
          href={tok}
          target="_blank"
          rel="noreferrer"
          style={{ color: 'var(--blue)', textDecoration: 'underline', wordBreak: 'break-all' }}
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
  return (
    <div className="cc-md-codewrap">
      <div className="cc-md-codebar">
        <span className="mono">{lang || 'code'}</span>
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
      <pre className="cc-md-pre mono">
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function MarkdownContent({ text, onOpenFilePath }: MarkdownContentProps) {
  if (!text) return null;

  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockIdx = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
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
      blocks.push(<CodeBlock key={`cb-${blockIdx++}`} lang={lang} code={codeLines.join('\n')} />);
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

    // Heading
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      const content = renderInline(heading[2], `h-${blockIdx}`, onOpenFilePath);
      const size = level === 1 ? 16 : level === 2 ? 14.5 : level === 3 ? 13.5 : 13;
      blocks.push(
        <div
          key={`h-${blockIdx++}`}
          style={{
            fontSize: size,
            fontWeight: 650,
            color: 'var(--ink)',
            marginTop: blocks.length > 0 ? 10 : 0,
            marginBottom: 4,
            lineHeight: 1.4,
          }}
        >
          {content}
        </div>,
      );
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push(
        <blockquote key={`bq-${blockIdx++}`} className="cc-md-quote">
          {quoteLines.map((ql, qi) => (
            <div key={qi}>{renderInline(ql, `bq-${blockIdx}-${qi}`, onOpenFilePath)}</div>
          ))}
        </blockquote>,
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*•]\s+/, ''));
        i++;
      }
      blocks.push(
        <ul key={`ul-${blockIdx++}`} className="cc-md-list">
          {items.map((item, li) => (
            <li key={li}>{renderInline(item, `ul-${blockIdx}-${li}`, onOpenFilePath)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
        i++;
      }
      blocks.push(
        <ol key={`ol-${blockIdx++}`} className="cc-md-list">
          {items.map((item, li) => (
            <li key={li}>{renderInline(item, `ol-${blockIdx}-${li}`, onOpenFilePath)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph (collect consecutive non-special lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*```/.test(lines[i]) &&
      !/^(#{1,4})\s+/.test(lines[i]) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    blocks.push(
      <p key={`p-${blockIdx++}`} className="cc-md-p">
        {paraLines.map((pl, pi) => (
          <Fragment key={pi}>
            {pi > 0 && <br />}
            {renderInline(pl, `p-${blockIdx}-${pi}`, onOpenFilePath)}
          </Fragment>
        ))}
      </p>,
    );
  }

  return <div className="cc-md">{blocks}</div>;
}
