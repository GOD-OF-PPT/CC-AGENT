import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MarkdownContent, parseCodeFenceHeader } from './MarkdownContent';

describe('MarkdownContent P1 GFM & code toolbar enhancements', () => {
  it('parses code fence language and optional file title', () => {
    expect(parseCodeFenceHeader('ts title="src/app.ts"')).toEqual({
      lang: 'ts',
      title: 'src/app.ts',
    });
    expect(parseCodeFenceHeader('bash')).toEqual({ lang: 'bash' });
    expect(parseCodeFenceHeader('tsx src/Button.tsx')).toEqual({
      lang: 'tsx',
      title: 'src/Button.tsx',
    });
  });

  it('keeps ordered lists contiguous when list items contain nested indented fenced code blocks', () => {
    const md = `1. 安装依赖
   \`\`\`bash
   pnpm install
   \`\`\`
2. 运行测试`;
    const html = renderToStaticMarkup(
      <MarkdownContent text={md} onRunCommandInTerminal={() => {}} />,
    );
    // Only ONE .cc-md-nested-list wrapper containing both 1. and 2.
    expect((html.match(/cc-md-nested-list/g) ?? []).length).toBe(1);
    expect(html).toContain('1.');
    expect(html).toContain('2.');
    expect(html).toContain('pnpm install');
    expect(html).toContain('终端');
  });

  it('renders GFM task checkboxes, italics, <details>, and links with nested brackets/parentheses', () => {
    const md = `- [x] 完成 *斜体强调* 与 [\`arr[0]\`](src/index.ts#L10)
- [ ] 查看 [Wiki](https://en.wikipedia.org/wiki/TypeScript_(language))

<details>
<summary>展开日志</summary>
内部说明
</details>`;
    const html = renderToStaticMarkup(
      <MarkdownContent text={md} onOpenFilePath={() => {}} />,
    );
    expect(html).toContain('cc-md-task-box is-checked');
    expect(html).toContain('<em>斜体强调</em>');
    expect(html).toContain('arr[0]');
    expect(html).toContain('https://en.wikipedia.org/wiki/TypeScript_(language)');
    expect(html).toContain('<details class="cc-md-details">');
    expect(html).toContain('<summary>展开日志</summary>');
  });
});
