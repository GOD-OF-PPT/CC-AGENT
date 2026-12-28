import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MarkdownContent, parseCodeFenceHeader } from './MarkdownContent';

describe('MarkdownContent P1 GFM & code toolbar enhancements', () => {
  it('shows an unfinished shell fence as readable text and enables the terminal only after closing it', () => {
    const body = '```bash\npnpm test';
    const render = (text: string) => renderToStaticMarkup(
      <MarkdownContent text={text} onRunCommandInTerminal={() => {}} />,
    );
    expect(render(body)).toContain('pnpm test');
    expect(render(body)).not.toContain('发送到右侧终端');
    expect(render(body + '\n```')).toContain('发送到右侧终端');
  });

  it('folds only above 48 lines, with 24 visible before expanding', () => {
    const render = (count: number) => renderToStaticMarkup(
      <MarkdownContent text={['```', ...Array.from({ length: count }, (_, i) => `row-${i + 1};`), '```'].join('\n')} />,
    );
    expect(render(48)).toContain('row-48;');
    const folded = render(49);
    expect(folded).toContain('row-24;');
    expect(folded).not.toContain('row-25;');
    expect(folded).toContain('展开 (49 行)');
  });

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
    expect(html).toContain('class="cc-md-marker ordered">1.<');
    expect(html).toContain('1.');
    expect(html).toContain('2.');
    expect(html).toContain('pnpm install');
    expect(html).toContain('终端');

    const bulletHtml = renderToStaticMarkup(<MarkdownContent text={'- 第一项\n  - 子项'} />);
    expect(bulletHtml).toContain('class="cc-md-marker bullet lv-0"');
    expect(bulletHtml).toContain('class="cc-md-marker bullet lv-1"');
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

  it('renders absolute Windows/file:///POSIX Markdown file links as clickable chips while keeping non-file schemes inert', () => {
    const md = `[完整诊断报告](E:/githome/jx3-brain/var/diagnostics/initialize-diagnosis-20261209-105241.txt)，以及 [App.tsx](file:///Users/gordon/githome/CC-AGENT/apps/web/src/App.tsx#L42C3) 和 [邮箱](mailto:dev@example.com) / [锚点](#summary)`;
    const html = renderToStaticMarkup(
      <MarkdownContent text={md} onOpenFilePath={() => {}} />,
    );
    // Prose file label renders as clickable button without mono class
    expect(html).toContain(
      'class="cc-md-file-chip" title="点击在右侧预览：E:/githome/jx3-brain/var/diagnostics/initialize-diagnosis-20261209-105241.txt"',
    );
    expect(html).toContain('<span>完整诊断报告</span>');
    // Code filename label renders as clickable mono button with line hint
    expect(html).toContain(
      'class="cc-md-file-chip mono" title="点击在右侧预览：/Users/gordon/githome/CC-AGENT/apps/web/src/App.tsx#L42C3 (第 42 行)"',
    );
    // Non-file schemes & bare anchors remain non-clickable local-ref code pills
    expect(html).toContain('class="cc-md-inline-code cc-md-local-ref" title="mailto:dev@example.com"');
    expect(html).toContain('class="cc-md-inline-code cc-md-local-ref" title="#summary"');
  });

  it('renders inline image previews for local generated-images backtick refs and local Markdown images', () => {
    const md = `已生成一张人体解剖示意图。\n\n文件位置：\`C:\\Users\\KSG\\.factory\\generated-images\\generated-1797124109921-33a15c4e.png\``;
    const html = renderToStaticMarkup(
      <MarkdownContent
        text={md}
        onOpenFilePath={() => {}}
        onZoomImage={() => {}}
        resolveLocalImageUrl={(fp) => `/api/tasks/t-1/file-raw?path=${encodeURIComponent(fp)}`}
      />,
    );
    expect(html).toContain('class="cc-md-local-img-gallery"');
    expect(html).toContain('/api/tasks/t-1/file-raw?path=');
    expect(html).toContain('generated-1797124109921-33a15c4e.png');
    expect(html).toContain('点击放大预览图片：');

    const mdImg = `![预览图](C:/Users/KSG/.factory/generated-images/body.png)`;
    const imgHtml = renderToStaticMarkup(
      <MarkdownContent
        text={mdImg}
        onZoomImage={() => {}}
        resolveLocalImageUrl={(fp) => `/api/tasks/t-1/file-raw?path=${encodeURIComponent(fp)}`}
      />,
    );
    // Explicit Markdown image renders inline without duplicating a gallery strip
    expect(imgHtml).toContain('class="cc-md-local-img-card"');
    expect(imgHtml).not.toContain('class="cc-md-local-img-gallery"');
  });

  it('ignores dual-viewport slash shorthand image names like album-320/390.png in auto gallery extraction', () => {
    const md = `完成 \`album-320/390.png\` 与 \`blueprints-home-320/390.jpg\` 双视口实测，同时保留真实截图 \`/Users/gordon/.gemini/antigravity/brain/151aac0f/final_step_133.png\``;
    const html = renderToStaticMarkup(
      <MarkdownContent
        text={md}
        onZoomImage={() => {}}
        resolveLocalImageUrl={(fp) => `/api/tasks/t-1/file-raw?path=${encodeURIComponent(fp)}`}
      />,
    );
    expect(html).toContain('final_step_133.png');
    expect(html).not.toContain('album-320%2F390.png');
    expect(html).not.toContain('blueprints-home-320%2F390.jpg');
  });
});
