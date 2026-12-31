import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FUZZ_LONG_CJK_TITLE,
  FUZZ_MARKDOWN_DOCUMENT,
  FUZZ_RAW_CLI_DIAGNOSTIC,
  fuzzList,
} from './fuzz';

declare global {
  interface Window {
    __ccRunDomAudit?: (opts?: { rootSelector?: string }) => {
      horizontalOverflowCount: number;
      siblingCollisionCount: number;
      verticalImbalanceCount: number;
      verticalTextCrushCount: number;
      verticalTextCrushViolations: Array<{ el: string; width: number; height: number }>;
      densityViolationsCount: number;
      densityViolations: Array<{ kind: string; el?: string; count?: number; token?: string }>;
    };
  }
}

const DOM_AUDIT_PATH = path.resolve(__dirname, '../../../../../scripts/visual/dom-audit.js');
const DOM_AUDIT_SRC = fs.readFileSync(DOM_AUDIT_PATH, 'utf8');

function mockRect(
  el: Element,
  rect: { left?: number; top?: number; width: number; height: number },
) {
  const left = rect.left ?? 0;
  const top = rect.top ?? 0;
  const r: DOMRect = {
    x: left,
    y: top,
    left,
    top,
    width: rect.width,
    height: rect.height,
    right: left + rect.width,
    bottom: top + rect.height,
    toJSON: () => ({}),
  };
  el.getBoundingClientRect = () => r;
}

describe('Selector-Free Universal Visual Craft DOM Auditor & High-Entropy Fuzz Kit', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
    // Ensure dom-audit.js contains ZERO hardcoded feature-specific .cc-so-* selectors
    expect(DOM_AUDIT_SRC).not.toMatch(/\.cc-so-|opt-run-row-|project-learning-card-/);
    new Function(DOM_AUDIT_SRC)();
    host = document.createElement('div');
    host.setAttribute('data-fixture-root', 'generic-module');
    document.body.appendChild(host);
    mockRect(host, { left: 0, top: 0, width: 1200, height: 800 });
  });

  afterEach(() => {
    host.remove();
  });

  it('fuzzList generates 24 high-entropy items carrying long CJK titles, raw CLI diagnostics, and Markdown bodies', () => {
    const sample = fuzzList((meta) => ({
      id: `item_${meta.index}`,
      title: meta.isHighEntropy ? FUZZ_LONG_CJK_TITLE : `常规标题 ${meta.index}`,
      error: meta.hasDiagnosticError ? FUZZ_RAW_CLI_DIAGNOSTIC : null,
      doc: FUZZ_MARKDOWN_DOCUMENT,
    }));
    expect(sample).toHaveLength(24);
    expect(sample[0]!.title.length).toBeGreaterThan(35);
    expect(sample[0]!.error).toContain('command_error:');
    expect(sample[0]!.doc).toContain('```ts');
  });

  it('catches single-char vertical text crush (H21) and machine token leaks (H13/H19) on arbitrary non-.cc-so-* components', () => {
    host.innerHTML = `
      <div class="channels-header">
        <strong class="crushed-heading">跨主机渠道配额池校验</strong>
        <span class="status-note">状态异常: INFRA_ERROR (command_error:pnpm test)</span>
      </div>
    `;
    const header = host.querySelector('.channels-header')!;
    const crushed = host.querySelector('.crushed-heading')!;
    const leak = host.querySelector('.status-note')!;
    mockRect(header, { width: 900, height: 60 });
    // Simulated 16px grid column crush (even with -webkit-line-clamp: 2 clamping height to 42px!)
    mockRect(crushed, { width: 16, height: 42 });
    mockRect(leak, { left: 40, width: 420, height: 20 });

    const res = window.__ccRunDomAudit!({ rootSelector: '[data-fixture-root]' });
    expect(res.verticalTextCrushCount).toBe(1);
    expect(res.verticalTextCrushViolations[0]!.width).toBe(16);
    expect(res.densityViolations.some((v) => v.kind === 'machine_token_leak')).toBe(true);
  });

  it('catches stacked boxed <details> disclosures (H18) and narrow side-rail vertical runaway (H16) generically', () => {
    host.innerHTML = `
      <div class="workflow-two-col" style="display: grid; grid-template-columns: 260px 1fr;">
        <aside class="workflow-left-nav">目录树</aside>
        <section class="workflow-main-card" style="background-color: rgba(240, 240, 240, 0.9); border: 1px solid rgba(0,0,0,0.2);">
          <details class="box-d1" style="background-color: rgba(220, 220, 220, 0.5);"><summary>折叠一</summary><div>A</div></details>
          <details class="box-d2" style="background-color: rgba(220, 220, 220, 0.5);"><summary>折叠二</summary><div>B</div></details>
          <details class="box-d3" style="background-color: rgba(220, 220, 220, 0.5);"><summary>折叠三</summary><div>C</div></details>
        </section>
      </div>
    `;
    const grid = host.querySelector('.workflow-two-col')!;
    const rail = host.querySelector('.workflow-left-nav')!;
    const main = host.querySelector('.workflow-main-card')!;
    mockRect(grid, { width: 1160, height: 1800 });
    mockRect(rail, { left: 0, top: 0, width: 260, height: 1800 });
    mockRect(main, { left: 280, top: 0, width: 860, height: 320 });
    host.querySelectorAll('details').forEach((d, idx) => {
      mockRect(d, { left: 292, top: 20 + idx * 44, width: 820, height: 36 });
      const sum = d.querySelector('summary')!;
      mockRect(sum, { left: 292, top: 20 + idx * 44, width: 820, height: 36 });
    });

    const res = window.__ccRunDomAudit!({ rootSelector: '[data-fixture-root]' });
    expect(res.verticalImbalanceCount).toBe(1);
    expect(res.densityViolations.some((v) => v.kind === 'stacked_boxed_disclosures')).toBe(true);
  });

  it('catches repeating list tag clouds, <pre> card walls, and per-row primary CTAs on arbitrary lists while exempting Settings form rows', () => {
    host.innerHTML = `
      <div class="billing-history-list">
        ${[0, 1, 2, 3]
          .map(
            (i) => `
          <div class="billing-item">
            <span class="tag-badge">标签1</span>
            <span class="tag-badge">标签2</span>
            <span class="tag-badge">标签3</span>
            <span class="tag-badge">标签4</span>
            <span class="tag-badge">标签5</span>
            <span class="tag-badge">标签6</span>
            <button class="cc-btn cc-btn-primary">立即应用</button>
            <pre class="raw-payload"># Raw Markdown</pre>
          </div>`,
          )
          .join('')}
      </div>
      <div class="settings-form-stack">
        ${[0, 1, 2, 3]
          .map(
            (i) => `
          <div class="settings-field-card">
            <label>字段 ${i}</label>
            <input type="text" value="配置值" />
          </div>`,
          )
          .join('')}
      </div>
    `;
    const list = host.querySelector('.billing-history-list')!;
    mockRect(list, { left: 0, top: 0, width: 960, height: 920 });
    host.querySelectorAll('.billing-item').forEach((row, i) => {
      mockRect(row, { left: 0, top: i * 220, width: 960, height: 210 });
      row.querySelectorAll('.tag-badge').forEach((b, bi) => {
        mockRect(b, { left: bi * 60, top: i * 220 + 8, width: 52, height: 22 });
      });
      mockRect(row.querySelector('button')!, { left: 820, top: i * 220 + 8, width: 88, height: 32 });
      mockRect(row.querySelector('pre')!, { left: 12, top: i * 220 + 48, width: 900, height: 120 });
    });

    const formStack = host.querySelector('.settings-form-stack')!;
    mockRect(formStack, { left: 0, top: 940, width: 960, height: 840 });
    host.querySelectorAll('.settings-field-card').forEach((row, i) => {
      // 200px tall form cards with <input type="text"> must NOT trigger list_row_card_wall!
      mockRect(row, { left: 0, top: 940 + i * 210, width: 960, height: 200 });
      mockRect(row.querySelector('input')!, { left: 12, top: 980 + i * 210, width: 400, height: 36 });
    });

    const res = window.__ccRunDomAudit!({ rootSelector: '[data-fixture-root]' });
    const kinds = new Set(res.densityViolations.map((v) => v.kind));
    expect(kinds.has('list_row_tag_clutter')).toBe(true);
    expect(kinds.has('list_row_card_wall')).toBe(true);
    expect(kinds.has('repeated_row_primary_cta')).toBe(true);
    // Confirm none of the violations blamed .settings-field-card
    expect(
      res.densityViolations.some((v) => (v.el || '').includes('settings-field-card')),
    ).toBe(false);
  });

  it('distinguishes bloated desktop narrow-rail leaf items from ARIA-expanded sections and 320px mobile full-width lists', () => {
    host.innerHTML = `
      <div class="rail-leaf-list">
        ${[0, 1, 2, 3].map((i) => `<div class="rail-leaf-card">目录项 ${i}</div>`).join('')}
      </div>
      <div class="rail-section-list">
        ${[0, 1, 2, 3]
          .map(
            (i) => `
          <div class="rail-accordion-section">
            <button type="button" aria-expanded="true">分组 ${i}</button>
            <div class="child-row">子条目</div>
          </div>`,
          )
          .join('')}
      </div>
    `;
    mockRect(host.querySelector('.rail-leaf-list')!, { left: 0, top: 0, width: 250, height: 520 });
    host.querySelectorAll('.rail-leaf-card').forEach((row, i) => {
      mockRect(row, { left: 0, top: i * 130, width: 250, height: 120 });
    });
    mockRect(host.querySelector('.rail-section-list')!, { left: 300, top: 0, width: 250, height: 600 });
    host.querySelectorAll('.rail-accordion-section').forEach((sec, i) => {
      mockRect(sec, { left: 300, top: i * 150, width: 250, height: 140 });
      mockRect(sec.querySelector('button')!, { left: 300, top: i * 150, width: 250, height: 32 });
      mockRect(sec.querySelector('.child-row')!, { left: 300, top: i * 150 + 36, width: 250, height: 52 });
    });

    const desktopRes = window.__ccRunDomAudit!({ rootSelector: '[data-fixture-root]' });
    const bloatEls = desktopRes.densityViolations
      .filter((v) => v.kind === 'narrow_rail_item_bloat')
      .map((v) => v.el || '');
    expect(bloatEls.length).toBe(4);
    expect(bloatEls.every((e) => e.includes('rail-leaf-card'))).toBe(true);

    // On a 320px mobile viewport, a 288px full-width list is the primary column, NOT a narrow side rail
    Object.defineProperty(window, 'innerWidth', { value: 320, configurable: true });
    mockRect(host, { left: 0, top: 0, width: 320, height: 800 });
    host.querySelectorAll('.rail-leaf-card').forEach((row, i) => {
      mockRect(row, { left: 16, top: i * 130, width: 288, height: 120 });
    });
    const mobileRes = window.__ccRunDomAudit!({ rootSelector: '[data-fixture-root]' });
    expect(mobileRes.densityViolations.some((v) => v.kind === 'narrow_rail_item_bloat')).toBe(false);
  });

  it('capture.mjs blocks partial --states filtering when --compare-before is active (Sibling-Tab Regression Lock)', () => {
    const captureScript = path.resolve(__dirname, '../../../../../scripts/visual/capture.mjs');
    const proc = spawnSync(
      process.execPath,
      [captureScript, '--fixture', 'session-sidebar', '--states', 'loading', '--compare-before', '/tmp/nonexistent'],
      { encoding: 'utf8' },
    );
    expect(proc.status).not.toBe(0);
    expect(proc.stderr).toContain('cannot filter --states');
  });

  it('diffInteractionInventory distinguishes H9-paginated repeating row labels from genuinely deleted actions', async () => {
    const captureScriptUrl = pathToFileURL(
      path.resolve(__dirname, '../../../../../scripts/visual/capture.mjs'),
    ).href;
    const captureMod = (await import(/* @vite-ignore */ captureScriptUrl)) as {
      diffInteractionInventory: (
        beforeInv: { items: Array<{ role: string; tag: string; name: string; ariaExpanded?: string | null }> },
        afterInv: { items: Array<{ role: string; tag: string; name: string; ariaExpanded?: string | null }> },
        beforeAudit?: { densityViolations?: Array<{ kind: string }> } | null,
      ) => {
        nonDecreasingOk: boolean;
        removed: string[];
        paginatedCovered: string[];
        promotedToTab: string[];
      };
    };

    const mkItems = (count: number, includeCopy = true, includeCreate = true, includeMore = false) => {
      const items: Array<{ role: string; tag: string; name: string }> = [];
      if (includeCreate) items.push({ role: 'button', tag: 'button', name: '+ 添加渠道' });
      for (let i = 1; i <= count; i++) {
        if (includeCopy) items.push({ role: 'button', tag: 'button', name: `复制 渠道 ${i} Base URL` });
        items.push({ role: 'button', tag: 'button', name: '编辑' });
      }
      if (includeMore) items.push({ role: 'button', tag: 'button', name: '显示更多（剩余 14 条）' });
      return { items };
    };

    const beforeInv = mkItems(24, true, true, false);
    const unpaginatedAudit = { densityViolations: [{ kind: 'unpaginated_long_list' }] };

    // 1. Valid H9 pagination (24 -> 10 + 显示更多) preserves row action pattern -> passes
    const paginatedAfter = mkItems(10, true, true, true);
    const okRes = captureMod.diffInteractionInventory(beforeInv, paginatedAfter, unpaginatedAudit);
    expect(okRes.nonDecreasingOk).toBe(true);
    expect(okRes.removed).toHaveLength(0);
    expect(okRes.paginatedCovered).toHaveLength(14);

    // 2. Deleting the row Copy button completely MUST still fail
    const deletedRowAction = mkItems(10, false, true, true);
    const failRowRes = captureMod.diffInteractionInventory(beforeInv, deletedRowAction, unpaginatedAudit);
    expect(failRowRes.nonDecreasingOk).toBe(false);
    expect(failRowRes.removed).toHaveLength(24);

    // 3. Deleting a unique page button ("+ 添加渠道") MUST still fail even when paginated
    const deletedUnique = mkItems(10, true, false, true);
    const failUniqueRes = captureMod.diffInteractionInventory(beforeInv, deletedUnique, unpaginatedAudit);
    expect(failUniqueRes.nonDecreasingOk).toBe(false);
    expect(failUniqueRes.removed).toEqual(['button::+ 添加渠道']);

    // 4. Without a pagination reveal button (or on a short <= 20 list without unpaginated_long_list), dropping items MUST still fail
    const shortBefore = mkItems(12, true, true, false);
    const shortAfter = mkItems(6, true, true, true);
    const failShort = captureMod.diffInteractionInventory(shortBefore, shortAfter, { densityViolations: [] });
    expect(failShort.nonDecreasingOk).toBe(false);
    expect(failShort.removed).toHaveLength(6);

    const noRevealAfter = mkItems(10, true, true, false);
    const failNoReveal = captureMod.diffInteractionInventory(beforeInv, noRevealAfter, unpaginatedAudit);
    expect(failNoReveal.nonDecreasingOk).toBe(false);
    expect(failNoReveal.removed).toHaveLength(14);

    // 5. Promoting a collapsible disclosure button (ariaExpanded != null) into a new role="tab" sharing >= 8 chars passes,
    //    while deleting an ordinary button or dropping a disclosure without a matching tab MUST still fail.
    const beforeWithDisclosure = {
      items: [
        { role: 'button', tag: 'button', name: '高级：项目 Worktree 配置与 Setup 哈希门禁', ariaExpanded: 'false' },
        { role: 'button', tag: 'button', name: '停止连接', ariaExpanded: null },
      ],
    };
    const promotedAfter = {
      items: [
        { role: 'tab', tag: 'button', name: 'Worktree 门禁 · 高级：项目 Worktree 配置与 Setup 哈希门禁', ariaExpanded: 'false' },
        { role: 'button', tag: 'button', name: '停止连接', ariaExpanded: null },
      ],
    };
    const promotedRes = captureMod.diffInteractionInventory(beforeWithDisclosure, promotedAfter);
    expect(promotedRes.nonDecreasingOk).toBe(true);
    expect(promotedRes.promotedToTab).toHaveLength(1);

    const droppedActionAfter = {
      items: [
        { role: 'tab', tag: 'button', name: 'Worktree 门禁 · 高级：项目 Worktree 配置与 Setup 哈希门禁', ariaExpanded: 'false' },
      ],
    };
    const failDropBtn = captureMod.diffInteractionInventory(beforeWithDisclosure, droppedActionAfter);
    expect(failDropBtn.nonDecreasingOk).toBe(false);
    expect(failDropBtn.removed).toEqual(['button::停止连接']);
  });
});
