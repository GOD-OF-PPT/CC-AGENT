/**
 * Browser-injectable deterministic DOM & Visual Craft auditor.
 * Evaluates only the `[data-fixture-root]` subtree (or custom selector) so fixture chrome never pollutes metrics.
 */
window.__ccRunDomAudit = function runDomAudit(opts) {
  const options = opts || {};
  const rootSelector = options.rootSelector || '[data-fixture-root]';
  const viewportWidth = window.innerWidth;
  const isMobileViewport = viewportWidth <= 480;
  const tokenFontSizes = options.tokenFontSizes || [10, 11.5, 12, 13, 14, 15, 16, 17, 18, 20];
  const strictV0FontSizes = [10, 11.5, 12, 14, 16, 20];

  const root = document.querySelector(rootSelector);
  if (!root) {
    return {
      error: `Audit root not found: ${rootSelector}`,
      viewportWidth,
      isMobileViewport,
    };
  }

  function isInsideClosedDetails(el) {
    let cur = el;
    while (cur && cur !== root) {
      const parent = cur.parentElement;
      if (parent && parent.tagName === 'DETAILS' && !parent.hasAttribute('open')) {
        if (cur.tagName !== 'SUMMARY') return true;
      }
      cur = parent;
    }
    return false;
  }

  function hasZeroOpacityAncestor(el) {
    let cur = el;
    while (cur && cur instanceof HTMLElement && cur !== root.parentElement) {
      if (Number(window.getComputedStyle(cur).opacity) === 0) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function isVisible(el) {
    if (!(el instanceof HTMLElement)) return false;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
    if (el.classList.contains('cc-sr-only')) return false;
    if (isInsideClosedDetails(el)) return false;
    const cs = window.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || hasZeroOpacityAncestor(el)) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0.5 && rect.height > 0.5;
  }

  function describeEl(el) {
    const tag = el.tagName.toLowerCase();
    const cls =
      typeof el.className === 'string' && el.className.trim()
        ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
        : '';
    const text = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 24);
    return `${tag}${cls}${text ? `("${text}")` : ''}`;
  }

  function parseRgba(str) {
    if (!str || str === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
    const m = str.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)/);
    if (!m) return null;
    return {
      r: Number(m[1]),
      g: Number(m[2]),
      b: Number(m[3]),
      a: m[4] === undefined ? 1 : Number(m[4]),
    };
  }

  function blendColors(fg, bg) {
    const a = fg.a + bg.a * (1 - fg.a);
    if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
    return {
      r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
      g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
      b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
      a,
    };
  }

  function resolveEffectiveBg(el) {
    const layers = [];
    let cur = el;
    while (cur && cur instanceof HTMLElement) {
      const cs = window.getComputedStyle(cur);
      let c = parseRgba(cs.backgroundColor);
      if ((!c || c.a === 0) && cs.backgroundImage && cs.backgroundImage !== 'none') {
        const gm = cs.backgroundImage.match(/rgba?\([^)]+\)/);
        if (gm) c = parseRgba(gm[0]);
      }
      if (c && c.a > 0) {
        layers.push(c);
        if (c.a >= 0.999) break;
      }
      cur = cur.parentElement;
    }
    const rootBg = parseRgba(window.getComputedStyle(document.documentElement).backgroundColor);
    if (rootBg && rootBg.a > 0) layers.push(rootBg);
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    let acc = isLight ? { r: 250, g: 249, b: 245, a: 1 } : { r: 21, g: 24, b: 31, a: 1 };
    for (let i = layers.length - 1; i >= 0; i--) {
      acc = blendColors(layers[i], acc);
    }
    return acc;
  }

  function relLuminance(rgb) {
    const chan = [rgb.r, rgb.g, rgb.b].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2];
  }

  function contrastRatio(c1, c2) {
    const l1 = relLuminance(c1);
    const l2 = relLuminance(c2);
    const hi = Math.max(l1, l2);
    const lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
  }

  const allNodes = [root, ...Array.from(root.querySelectorAll('*'))];
  const overflowElements = [];
  const siblingCollisions = [];
  const verticalImbalanceViolations = [];
  const verticalTextCrushViolations = [];
  const densityViolations = [];
  const truncatedSamples = [];
  const smallTouchTargets = [];
  const contrastViolations = [];
  const tooltipXorViolations = [];
  const fontSizeCounts = {};
  const nonV0FontSizes = {};
  let maxBorderNestingDepth = 0;
  let primaryCtaCount = 0;

  function isFloatingOverlay(el) {
    return Boolean(
      el.closest(
        '[role="menu"], [role="listbox"], [role="dialog"], .cc-studio-select-menu, .cc-so-split-menu',
      ),
    );
  }

  function hasClippingAncestorBetween(el, ancestor) {
    let p = el.parentElement;
    while (p && p !== ancestor) {
      const pcs = window.getComputedStyle(p);
      if (
        pcs.overflowX === 'auto' ||
        pcs.overflowX === 'scroll' ||
        pcs.overflowX === 'hidden' ||
        pcs.overflowX === 'clip'
      ) {
        return true;
      }
      p = p.parentElement;
    }
    return false;
  }

  function findNearestBoundedColumn(el) {
    let cur = el.parentElement;
    while (cur && cur !== root && root.contains(cur)) {
      if (
        cur.matches(
          '.cc-so-tree-rail, .cc-so-backlog, .cc-so-panel, .cc-so-proposal-card, .cc-so-delegate-bar, .cc-so-tree-domain, .cc-so-tree-node',
        )
      ) {
        return cur;
      }
      const parent = cur.parentElement;
      if (parent && root.contains(parent)) {
        const pcs = window.getComputedStyle(parent);
        if (pcs.display === 'grid' || pcs.display === 'inline-grid') {
          const tracks = (pcs.gridTemplateColumns || '').trim().split(/\s+/).filter(Boolean);
          if (tracks.length >= 2) return cur;
        }
      }
      cur = parent;
    }
    return null;
  }

  function computeVisualInkBounds(containerEl) {
    const base = containerEl.getBoundingClientRect();
    let left = base.left;
    let right = base.right;
    let top = base.top;
    let bottom = base.bottom;
    const ccs = window.getComputedStyle(containerEl);
    if (
      ccs.overflowX === 'hidden' ||
      ccs.overflowX === 'clip' ||
      ccs.overflowX === 'auto' ||
      ccs.overflowX === 'scroll'
    ) {
      return { left, right, top, bottom };
    }
    const descendants = containerEl.querySelectorAll('*');
    for (const d of descendants) {
      if (!(d instanceof HTMLElement) || !isVisible(d)) continue;
      if (isFloatingOverlay(d)) continue;
      if (hasClippingAncestorBetween(d, containerEl)) continue;
      const r = d.getBoundingClientRect();
      if (r.left < left) left = r.left;
      if (r.right > right) right = r.right;
      if (r.top < top) top = r.top;
      if (r.bottom > bottom) bottom = r.bottom;
    }
    return { left, right, top, bottom };
  }

  const rootRect = root.getBoundingClientRect();
  if (isVisible(root) && root.scrollWidth > Math.max(root.clientWidth, Math.ceil(rootRect.width)) + 2) {
    overflowElements.push({
      el: describeEl(root),
      scrollWidth: root.scrollWidth,
      clientWidth: root.clientWidth,
    });
  }

  for (const el of allNodes) {
    if (!(el instanceof HTMLElement)) continue;
    if (el.hasAttribute('data-tip') && el.hasAttribute('title')) {
      tooltipXorViolations.push(describeEl(el));
    }
    if (!isVisible(el)) continue;

    const cs = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();

    // Adjacent panels can overlap without contributing to page-level horizontal scroll.
    if (el.hasAttribute('data-visual-overflow-boundary') &&
        el.scrollWidth > el.clientWidth + 2 && overflowElements.length < 15) {
      overflowElements.push({
        el: describeEl(el),
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      });
    }

    // Primary CTA count
    if (
      (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button') &&
      (el.classList.contains('cc-btn-primary') ||
        el.classList.contains('primary') ||
        el.classList.contains('cc-sidebar-cta-primary'))
    ) {
      primaryCtaCount++;
    }

    // Horizontal overflow check (root boundary + intra-column / bounded panel boundary)
    if (
      !isFloatingOverlay(el) &&
      !el.closest('[style*="overflow-x: auto"], .session-filters')
    ) {
      if (rect.right > rootRect.right + 2 && !hasClippingAncestorBetween(el, root.parentElement)) {
        if (overflowElements.length < 20) {
          overflowElements.push({
            el: describeEl(el),
            kind: 'root_overflow',
            rightOverflowPx: Math.round(rect.right - rootRect.right),
          });
        }
      } else {
        const boundedCol = findNearestBoundedColumn(el);
        if (boundedCol && isVisible(boundedCol) && !hasClippingAncestorBetween(el, boundedCol)) {
          const bcs = window.getComputedStyle(boundedCol);
          const colClips =
            bcs.overflowX === 'hidden' ||
            bcs.overflowX === 'clip' ||
            bcs.overflowX === 'auto' ||
            bcs.overflowX === 'scroll';
          if (!colClips) {
            const colRect = boundedCol.getBoundingClientRect();
            if (rect.right > colRect.right + 2 && overflowElements.length < 20) {
              overflowElements.push({
                el: describeEl(el),
                kind: 'column_overflow',
                container: describeEl(boundedCol),
                rightOverflowPx: Math.round(rect.right - colRect.right),
              });
            }
          }
        }
      }
    }

    // Sibling multi-column ink collision check on CSS Grid / Flex-row containers
    if (
      (cs.display === 'grid' ||
        cs.display === 'inline-grid' ||
        (cs.display === 'flex' && !cs.flexDirection.startsWith('column'))) &&
      el.children.length >= 2
    ) {
      const visChildren = Array.from(el.children).filter(
        (c) => c instanceof HTMLElement && isVisible(c) && !isFloatingOverlay(c),
      );
      if (visChildren.length >= 2 && visChildren.length <= 12) {
        const childBounds = visChildren.map((c) => ({
          el: c,
          box: c.getBoundingClientRect(),
          ink: computeVisualInkBounds(c),
        }));
        for (let i = 0; i < childBounds.length; i++) {
          for (let j = i + 1; j < childBounds.length; j++) {
            const a = childBounds[i];
            const b = childBounds[j];
            const [leftItem, rightItem] = a.box.left <= b.box.left ? [a, b] : [b, a];
            // Must be side-by-side columns (distinct x origins) sharing vertical row space
            if (rightItem.box.left - leftItem.box.left < 12) continue;
            const vOverlap =
              Math.min(leftItem.box.bottom, rightItem.box.bottom) -
              Math.max(leftItem.box.top, rightItem.box.top);
            if (vOverlap <= 6) continue;
            const hInkOverlap = leftItem.ink.right - rightItem.ink.left;
            if (hInkOverlap > 2 && siblingCollisions.length < 15) {
              siblingCollisions.push({
                container: describeEl(el),
                leftCol: describeEl(leftItem.el),
                rightCol: describeEl(rightItem.el),
                overlapPx: Math.round(hInkOverlap),
              });
            }

            // Vertical rail runaway check (H16): narrow auxiliary rail (<= 320px) stretching > 840px
            // without its own bounded scroll container while sibling primary column is much shorter.
            if (!isMobileViewport && verticalImbalanceViolations.length < 10) {
              const leftW = leftItem.box.width;
              const rightW = rightItem.box.width;
              const isNarrowLeftRail = leftW >= 160 && leftW <= 320 && rightW >= 380;
              const isNarrowRightRail = rightW >= 160 && rightW <= 320 && leftW >= 380;
              if (isNarrowLeftRail || isNarrowRightRail) {
                const railItem = isNarrowLeftRail ? leftItem : rightItem;
                const mainItem = isNarrowLeftRail ? rightItem : leftItem;
                const rcs = window.getComputedStyle(railItem.el);
                const hasBoundedRailScroll =
                  (rcs.overflowY === 'auto' || rcs.overflowY === 'scroll') &&
                  rcs.maxHeight !== 'none';
                if (
                  !hasBoundedRailScroll &&
                  railItem.box.height > Math.max(window.innerHeight * 0.95, 840) &&
                  railItem.box.height > mainItem.box.height + 320
                ) {
                  verticalImbalanceViolations.push({
                    container: describeEl(el),
                    rail: describeEl(railItem.el),
                    railHeightPx: Math.round(railItem.box.height),
                    mainHeightPx: Math.round(mainItem.box.height),
                    viewportHeightPx: window.innerHeight,
                  });
                }
              }
            }
          }
        }
      }
    }

    // Truncated text check
    if (
      cs.textOverflow === 'ellipsis' &&
      el.scrollWidth > el.clientWidth + 2 &&
      truncatedSamples.length < 15
    ) {
      truncatedSamples.push({
        el: describeEl(el),
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      });
    }

    // Mobile touch hitbox check (44px target, 42px subpixel tolerance)
    if (isMobileViewport) {
      const isInteractive =
        el.matches('button, a[href], input, select, textarea, [role="button"], [role="tab"]') &&
        !el.hasAttribute('disabled') &&
        el.getAttribute('aria-disabled') !== 'true';
      if (isInteractive && (rect.height < 42 || rect.width < 42)) {
        if (smallTouchTargets.length < 20) {
          smallTouchTargets.push({
            el: describeEl(el),
            width: Math.round(rect.width * 10) / 10,
            height: Math.round(rect.height * 10) / 10,
          });
        }
      }
    }

    // Border nesting depth
    const hasVisibleBorder = (() => {
      const widths = [
        parseFloat(cs.borderTopWidth),
        parseFloat(cs.borderRightWidth),
        parseFloat(cs.borderBottomWidth),
        parseFloat(cs.borderLeftWidth),
      ];
      if (!widths.every((w) => w >= 0.8)) return false;
      const bc = parseRgba(cs.borderTopColor);
      return !bc || bc.a > 0.04;
    })();
    if (hasVisibleBorder) {
      let depth = 1;
      let p = el.parentElement;
      while (p && root.contains(p)) {
        const pcs = window.getComputedStyle(p);
        const pw = [
          parseFloat(pcs.borderTopWidth),
          parseFloat(pcs.borderRightWidth),
          parseFloat(pcs.borderBottomWidth),
          parseFloat(pcs.borderLeftWidth),
        ];
        const pbc = parseRgba(pcs.borderTopColor);
        if (pw.every((w) => w >= 0.8) && (!pbc || pbc.a > 0.04)) {
          depth++;
        }
        p = p.parentElement;
      }
      if (depth > maxBorderNestingDepth) maxBorderNestingDepth = depth;
    }

    // Direct text node checks: font size, vertical single-char crush, information-density machine leaks & WCAG contrast
    const directText = Array.from(el.childNodes)
      .filter((n) => n.nodeType === Node.TEXT_NODE)
      .map((n) => (n.textContent || '').trim())
      .filter(Boolean)
      .join(' ');
    const hasDirectText = directText.length > 0;
    if (hasDirectText) {
      const compactLen = directText.replace(/\s+/g, '').length;
      const isVerticalCrush =
        compactLen >= 3 &&
        !isFloatingOverlay(el) &&
        cs.writingMode === 'horizontal-tb' &&
        ((rect.width < 34 && rect.height >= 34) ||
          (compactLen >= 4 && rect.width < 46 && rect.height >= Math.max(52, rect.width * 1.65)));
      if (isVerticalCrush && verticalTextCrushViolations.length < 15) {
        verticalTextCrushViolations.push({
          el: describeEl(el),
          width: Math.round(rect.width * 10) / 10,
          height: Math.round(rect.height * 10) / 10,
          textLen: compactLen,
        });
      }

      const openDetailsAncestor = el.closest('details[open]');
      const inSummaryOfOpenDetails =
        openDetailsAncestor &&
        el.closest('summary') &&
        el.closest('summary').parentElement === openDetailsAncestor;
      const inDiagnosticDrawer = Boolean(
        (openDetailsAncestor && !inSummaryOfOpenDetails) || el.closest('pre, .cc-so-inline-diag'),
      );
      if (!inDiagnosticDrawer && densityViolations.length < 20) {
        const machineRe =
          /command_error:|\b(?:NEEDS_OPTIMIZATION|INFRA_ERROR|HEALTHY_NOOP|REWORK_LIMIT|NO_CHANGES)\b|\bTOUCHED_\d+_FILES\b|\b[a-z_]+:MEGA_\d+\b|\ballowedFiles\b|cc-ckpt-\d+/;
        const hit = directText.match(machineRe);
        if (hit) {
          densityViolations.push({
            kind: 'machine_token_leak',
            el: describeEl(el),
            token: hit[0],
          });
        }
      }

      const fs = Math.round(parseFloat(cs.fontSize) * 10) / 10;
      const key = String(fs);
      fontSizeCounts[key] = (fontSizeCounts[key] || 0) + 1;
      if (!strictV0FontSizes.some((allowed) => Math.abs(allowed - fs) < 0.15)) {
        nonV0FontSizes[key] = (nonV0FontSizes[key] || 0) + 1;
      }

      const isDisabled =
        Boolean(el.closest('[disabled], [aria-disabled="true"], .receded, .is-zero'));
      if (!isDisabled) {
        const fgRaw = parseRgba(cs.color);
        if (fgRaw && fgRaw.a > 0.1) {
          const bg = resolveEffectiveBg(el);
          const fg = fgRaw.a < 1 ? blendColors(fgRaw, bg) : fgRaw;
          const ratio = contrastRatio(fg, bg);
          const minRequired = fs >= 18 || (fs >= 15 && Number(cs.fontWeight) >= 600) ? 3.0 : 3.0;
          if (ratio < minRequired && contrastViolations.length < 15) {
            contrastViolations.push({
              el: describeEl(el),
              ratio: Math.round(ratio * 100) / 100,
              fontSize: fs,
            });
          }
        }
      }
    }
  }

  // Structural density checks (H18-H19): stacked boxed disclosures & history row tag-cloud explosion
  const panelCards = root.querySelectorAll(
    '.cc-so-panel, [data-testid="optimization-six-role-pipeline"]',
  );
  for (const card of panelCards) {
    if (!(card instanceof HTMLElement) || !isVisible(card)) continue;
    if (card.classList.contains('cc-so-tree-panel')) continue;
    const cardWidth = card.getBoundingClientRect().width;
    if (cardWidth < 320) continue;
    const closedBoxedDetails = Array.from(card.querySelectorAll('details:not([open])')).filter(
      (d) => {
        if (!(d instanceof HTMLElement) || !isVisible(d)) return false;
        if (d.parentElement?.closest('details:not([open])')) return false;
        const boxTarget =
          d.parentElement &&
          d.parentElement !== card &&
          d.parentElement.getBoundingClientRect().height <= d.getBoundingClientRect().height + 20
            ? d.parentElement
            : d;
        const dRect = boxTarget.getBoundingClientRect();
        if (dRect.width < cardWidth * 0.55) return false;
        const selfBg = parseRgba(window.getComputedStyle(d).backgroundColor);
        const wrapBg = parseRgba(window.getComputedStyle(boxTarget).backgroundColor);
        return Boolean((selfBg && selfBg.a > 0.05) || (wrapBg && wrapBg.a > 0.05));
      },
    );
    if (closedBoxedDetails.length >= 3 && densityViolations.length < 20) {
      densityViolations.push({
        kind: 'stacked_boxed_disclosures',
        el: describeEl(card),
        count: closedBoxedDetails.length,
      });
    }
  }

  const historyRows = root.querySelectorAll('[data-testid^="opt-run-row-"]');
  for (const row of historyRows) {
    if (!(row instanceof HTMLElement) || !isVisible(row)) continue;
    const visibleChips = Array.from(
      row.querySelectorAll('.cc-badge, .cc-so-code-chip'),
    ).filter((chip) => chip instanceof HTMLElement && isVisible(chip) && !chip.closest('details[open]'));
    if (visibleChips.length >= 6 && densityViolations.length < 20) {
      densityViolations.push({
        kind: 'history_row_clutter',
        el: describeEl(row),
        visibleChipCount: visibleChips.length,
      });
    }
  }

  const repeatedRowPrimaryCtas = Array.from(
    root.querySelectorAll(
      '[data-testid^="project-learning-card-"] .cc-btn-primary, [data-testid^="foundation-learning-card-"] .cc-btn-primary, [data-testid^="opt-run-row-"] .cc-btn-primary',
    ),
  ).filter((btn) => btn instanceof HTMLElement && isVisible(btn));
  if ((repeatedRowPrimaryCtas.length >= 2 || primaryCtaCount >= 6) && densityViolations.length < 20) {
    densityViolations.push({
      kind: 'excessive_primary_ctas',
      count: Math.max(primaryCtaCount, repeatedRowPrimaryCtas.length),
    });
  }

  const learningRows = root.querySelectorAll(
    '[data-testid^="project-learning-card-"], [data-testid^="foundation-learning-card-"]',
  );
  for (const row of learningRows) {
    if (!(row instanceof HTMLElement) || !isVisible(row)) continue;
    if (row.querySelector('details[open]')) continue;
    const hasExposedPre = Array.from(row.querySelectorAll('pre')).some(
      (p) => p instanceof HTMLElement && isVisible(p),
    );
    const rowH = row.getBoundingClientRect().height;
    if ((hasExposedPre || (!isMobileViewport && rowH > 150)) && densityViolations.length < 20) {
      densityViolations.push({
        kind: 'learning_card_wall',
        el: describeEl(row),
        heightPx: Math.round(rowH),
        hasExposedPre,
      });
    }
  }

  return {
    viewportWidth,
    isMobileViewport,
    theme: document.documentElement.getAttribute('data-theme'),
    preset: document.documentElement.getAttribute('data-theme-preset'),
    horizontalOverflowCount: overflowElements.length + siblingCollisions.length,
    overflowElements,
    siblingCollisionCount: siblingCollisions.length,
    siblingCollisions,
    verticalImbalanceCount: verticalImbalanceViolations.length,
    verticalImbalanceViolations,
    verticalTextCrushCount: verticalTextCrushViolations.length,
    verticalTextCrushViolations,
    densityViolationsCount: densityViolations.length,
    densityViolations,
    truncatedTextCount: truncatedSamples.length,
    truncatedSamples,
    smallTouchTargetsCount: smallTouchTargets.length,
    smallTouchTargets,
    contrastViolationsCount: contrastViolations.length,
    contrastViolations,
    tooltipXorViolationsCount: tooltipXorViolations.length,
    tooltipXorViolations,
    distinctFontSizeCount: Object.keys(fontSizeCounts).length,
    fontSizeCounts,
    nonV0FontSizes,
    tokenFontSizeScaleMatched: Object.keys(fontSizeCounts).every((k) =>
      tokenFontSizes.some((a) => Math.abs(a - Number(k)) < 0.15),
    ),
    maxBorderNestingDepth,
    primaryCtaCount,
  };
};
