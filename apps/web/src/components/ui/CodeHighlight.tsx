import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import powershell from 'highlight.js/lib/languages/powershell';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { useMemo } from 'react';

const MAX_HIGHLIGHT_CHARS = 200_000;
const MAX_HIGHLIGHT_LINES = 2000;
export const MAX_SINGLE_LINE_CHARS = 10_000;

let registered = false;

function ensureLanguagesRegistered() {
  if (registered) return;
  registered = true;

  hljs.registerLanguage('typescript', typescript);
  hljs.registerLanguage('javascript', javascript);
  hljs.registerLanguage('json', json);
  hljs.registerLanguage('bash', bash);
  hljs.registerLanguage('python', python);
  hljs.registerLanguage('go', go);
  hljs.registerLanguage('rust', rust);
  hljs.registerLanguage('yaml', yaml);
  hljs.registerLanguage('css', css);
  hljs.registerLanguage('xml', xml);
  hljs.registerLanguage('sql', sql);
  hljs.registerLanguage('markdown', markdown);
  hljs.registerLanguage('diff', diff);
  hljs.registerLanguage('java', java);
  hljs.registerLanguage('powershell', powershell);
  hljs.registerLanguage('dockerfile', dockerfile);
  hljs.registerLanguage('ini', ini);

  hljs.registerAliases(['ts', 'tsx', 'mts', 'cts'], { languageName: 'typescript' });
  hljs.registerAliases(['js', 'jsx', 'mjs', 'cjs'], { languageName: 'javascript' });
  hljs.registerAliases(['jsonc', 'json5'], { languageName: 'json' });
  hljs.registerAliases(['sh', 'zsh', 'shell', 'fish', 'console'], { languageName: 'bash' });
  hljs.registerAliases(['py'], { languageName: 'python' });
  hljs.registerAliases(['golang'], { languageName: 'go' });
  hljs.registerAliases(['rs'], { languageName: 'rust' });
  hljs.registerAliases(['yml'], { languageName: 'yaml' });
  hljs.registerAliases(['scss', 'less'], { languageName: 'css' });
  hljs.registerAliases(['html', 'htm', 'vue', 'svg'], { languageName: 'xml' });
  hljs.registerAliases(['md', 'mdx'], { languageName: 'markdown' });
  hljs.registerAliases(['patch'], { languageName: 'diff' });
  hljs.registerAliases(['ps1', 'pwsh'], { languageName: 'powershell' });
  hljs.registerAliases(['docker'], { languageName: 'dockerfile' });
  hljs.registerAliases(['toml', 'cfg', 'conf', 'env', 'dotenv', 'properties'], {
    languageName: 'ini',
  });
}

export function getHighlightSkipReason(
  code: string,
  lang: string,
): 'oversized' | 'unsupported' | null {
  const cleanLang = (lang || '').trim().toLowerCase();
  if (!cleanLang || !code) return null;
  if (code.length > MAX_HIGHLIGHT_CHARS) return 'oversized';
  let lines = 1;
  let lineLen = 0;
  for (let i = 0; i < code.length; i++) {
    const ch = code.charCodeAt(i);
    if (ch === 10) {
      lines++;
      if (lines > MAX_HIGHLIGHT_LINES) return 'oversized';
      lineLen = 0;
    } else if (ch !== 13) {
      lineLen++;
      if (lineLen > MAX_SINGLE_LINE_CHARS) return 'oversized';
    }
  }
  ensureLanguagesRegistered();
  if (!hljs.getLanguage(cleanLang)) return 'unsupported';
  return null;
}

export function highlightCodeHtml(code: string, lang: string): string | null {
  const cleanLang = (lang || '').trim().toLowerCase();
  if (!cleanLang || !code) return null;
  if (getHighlightSkipReason(code, cleanLang) !== null) return null;

  try {
    return hljs.highlight(code, { language: cleanLang, ignoreIllegals: true }).value;
  } catch {
    return null;
  }
}

export function CodeHighlight({ code, lang }: { code: string; lang: string }) {
  const html = useMemo(() => highlightCodeHtml(code, lang), [code, lang]);
  if (!html) {
    return <code>{code}</code>;
  }
  return <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />;
}
