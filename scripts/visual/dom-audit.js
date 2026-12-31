/**
 * Browser-injectable deterministic DOM & Visual Craft auditor (100% selector-agnostic).
 * Evaluates any `[data-fixture-root]` subtree or live page selector (`#root`, modal, panel)
 * across 1280 / 1024 / 375 / 320 viewports and all 6 themes without relying on feature-specific class names.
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
      const op = window.getComputedStyle(cur).opacity;
      if (op !== '' && Number(op) === 0) return true;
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
    const idPart = el.id ? `#${el.id}` : '';
    const cls =
      typeof el.className === 'string' && el.className.trim()
        ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
        : '';
    const text = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 24);
    return `${tag}${idPart}${cls}${text ? `("${text}")` : ''}`;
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

  const rootRect = root.getBoundingClientRect();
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
    const ov = el.closest(
      '[role="menu"], [role="listbox"], [role="dialog"], [role="tooltip"], [data-floating-popover], .cc-studio-select-menu',
    );
    if (ov && ov !== root && root.contains(ov)) {
      return true;
    }
    let cur = el;
    while (cur && cur instanceof HTMLElement && cur !== root) {
      const ccs = window.getComputedStyle(cur);
      if (ccs.position === 'fixed') return true;
      if (ccs.position === 'absolute') {
        const z = Number.parseInt(ccs.zIndex, 10);
        if (Number.isFinite(z) && z >= 10) return true;
      }
      cur = cur.parentElement;
    }
    return false;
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

  function isMultiColumnParent(parent) {
    if (!parent || !root.contains(parent)) return false;
    const pcs = window.getComputedStyle(parent);
    if (pcs.display === 'grid' || pcs.display === 'inline-grid') {
      const tracks = (pcs.gridTemplateColumns || '').trim().split(/\s+/).filter(Boolean);
      return tracks.length >= 2;
    }
    if ((pcs.display === 'flex' || pcs.display === 'inline-flex') && !pcs.flexDirection.startsWith('column')) {
      const visKids = Array.from(parent.children).filter(
        (c) => c instanceof HTMLElement && isVisible(c) && !isFloatingOverlay(c),
      );
      if (visKids.length >= 2) {
        const firstLeft = visKids[0].getBoundingClientRect().left;
        return visKids.some((c) => Math.abs(c.getBoundingClientRect().left - firstLeft) > 24);
      }
    }
    return false;
  }

  function findNearestBoundedColumn(el) {
    let cur = el.parentElement;
    while (cur && cur !== root && root.contains(cur)) {
      if (cur.hasAttribute('data-visual-column') || cur.matches('aside, section, article, [role="tabpanel"], [role="region"]')) {
        const w = cur.getBoundingClientRect().width;
        if (w > 40 && w < rootRect.width - 16) return cur;
      }
      if (isMultiColumnParent(cur.parentElement)) {
        const w = cur.getBoundingClientRect().width;
        if (w > 80 && w < rootRect.width - 16) return cur;
      }
      cur = cur.parentElement;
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

    if (
      el.hasAttribute('data-visual-overflow-boundary') &&
      el.scrollWidth > el.clientWidth + 2 &&
      overflowElements.length < 15
    ) {
      overflowElements.push({
        el: describeEl(el),
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      });
    }

    // Primary CTA count (counts buttons visually styled as high-emphasis primary CTAs)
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
      !el.closest('[style*="overflow-x: auto"], [style*="overflow-x: scroll"], .session-filters')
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

    // Sibling multi-column ink collision & narrow side-rail vertical runaway check (H16)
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

            // Narrow auxiliary rail (160px..320px) stretching > 840px without bounded internal scroll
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

    // Truncated text sample tracking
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

    // Direct text node checks: font size, vertical single-char crush (H21), machine leaks (H13/H19) & WCAG contrast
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
        (!cs.writingMode || cs.writingMode === 'horizontal-tb') &&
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
        (openDetailsAncestor && !inSummaryOfOpenDetails) ||
          el.closest('pre, [data-visual-diagnostic]'),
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

      const isDisabled = Boolean(
        el.closest('[disabled], [aria-disabled="true"], .receded, .is-zero'),
      );
      if (!isDisabled) {
        const fgRaw = parseRgba(cs.color);
        if (fgRaw && fgRaw.a > 0.1) {
          const bg = resolveEffectiveBg(el);
          const fg = fgRaw.a < 1 ? blendColors(fgRaw, bg) : fgRaw;
          const ratio = contrastRatio(fg, bg);
          const minRequired = 3.0;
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

  // =========================================================================
  // Selector-Free Universal Information Density & Hierarchy Heuristics (H9, H17-H22)
  // =========================================================================

  // 1. Stacked Boxed Disclosures (H18): >= 3 full-width filled-background closed <details> inside the same card/panel
  function findNearestCardHost(detailsEl) {
    let cur = detailsEl.parentElement;
    while (cur && cur !== root && root.contains(cur)) {
      const ccs = window.getComputedStyle(cur);
      const bg = parseRgba(ccs.backgroundColor);
      const hasBorder =
        parseFloat(ccs.borderTopWidth) >= 0.8 || parseFloat(ccs.borderBottomWidth) >= 0.8;
      const rect = cur.getBoundingClientRect();
      // Skip thin single-purpose wrapper around a single <details>
      if (
        rect.height > detailsEl.getBoundingClientRect().height + 24 &&
        (hasBorder || (bg && bg.a > 0.04) || cur.matches('section, article, [role="tabpanel"]'))
      ) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return root;
  }

  const closedDetailsByHost = new Map();
  for (const d of root.querySelectorAll('details:not([open])')) {
    if (!(d instanceof HTMLElement) || !isVisible(d)) continue;
    if (d.parentElement?.closest('details:not([open])')) continue;
    const hostCard = findNearestCardHost(d);
    const hostRect = hostCard.getBoundingClientRect();
    // Exclude narrow <= 320px directory rails where items themselves are <details> rows
    if (hostRect.width <= 330) continue;
    const boxTarget =
      d.parentElement &&
      d.parentElement !== hostCard &&
      d.parentElement.getBoundingClientRect().height <= d.getBoundingClientRect().height + 20
        ? d.parentElement
        : d;
    const dRect = boxTarget.getBoundingClientRect();
    if (dRect.width < hostRect.width * 0.55) continue;
    const selfBg = parseRgba(window.getComputedStyle(d).backgroundColor);
    const wrapBg = parseRgba(window.getComputedStyle(boxTarget).backgroundColor);
    if ((selfBg && selfBg.a > 0.05) || (wrapBg && wrapBg.a > 0.05)) {
      const arr = closedDetailsByHost.get(hostCard) || [];
      arr.push(d);
      closedDetailsByHost.set(hostCard, arr);
    }
  }
  for (const [hostCard, list] of closedDetailsByHost.entries()) {
    if (list.length >= 3 && densityViolations.length < 20) {
      densityViolations.push({
        kind: 'stacked_boxed_disclosures',
        el: describeEl(hostCard),
        count: list.length,
      });
    }
  }

  // 2. Universal Repeating Vertical List Detector (works on ANY feature's list/feed/table/cards)
  function primaryRowSignature(el) {
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || '';
    const firstCls =
      typeof el.className === 'string' && el.className.trim()
        ? el.className
            .trim()
            .split(/\s+/)
            .find((c) => !c.startsWith('is-') && c !== 'active' && c !== 'selected') || ''
        : '';
    return `${tag}|${role}|${firstCls}`;
  }

  function isFormEditingRow(row) {
    return Boolean(
      row.querySelector(
        'input:not([type="checkbox"]):not([type="radio"]), textarea, select, [role="combobox"], .cc-studio-select',
      ),
    );
  }

  function hasBoundedVerticalScrollAncestor(el) {
    let cur = el;
    while (cur && cur !== root && root.contains(cur)) {
      const ccs = window.getComputedStyle(cur);
      if ((ccs.overflowY === 'auto' || ccs.overflowY === 'scroll') && ccs.maxHeight !== 'none') {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  for (const container of allNodes) {
    if (!(container instanceof HTMLElement) || !isVisible(container)) continue;
    if (container.matches('[role="tablist"], [role="menubar"], [role="toolbar"], nav')) continue;
    const visKids = Array.from(container.children).filter(
      (c) =>
        c instanceof HTMLElement &&
        c.tagName !== 'SUMMARY' &&
        c.tagName !== 'OPTION' &&
        isVisible(c) &&
        !isFloatingOverlay(c),
    );
    if (visKids.length < 3) continue;

    // Group direct children by signature to find repeating rows
    const bySig = new Map();
    for (const kid of visKids) {
      const sig = primaryRowSignature(kid);
      const arr = bySig.get(sig) || [];
      arr.push(kid);
      bySig.set(sig, arr);
    }

    for (const rows of bySig.values()) {
      if (rows.length < 3) continue;
      const boxes = rows.map((r) => r.getBoundingClientRect());
      // Verify vertical stacking (majority of consecutive items advance downward in Y, not a horizontal pill/grid bar)
      let verticalSteps = 0;
      for (let i = 1; i < boxes.length; i++) {
        if (boxes[i].top >= boxes[i - 1].top + 18 && Math.abs(boxes[i].left - boxes[i - 1].left) < 48) {
          verticalSteps++;
        }
      }
      if (verticalSteps < Math.ceil((boxes.length - 1) * 0.7)) continue;

      const avgWidth = boxes.reduce((acc, b) => acc + b.width, 0) / boxes.length;
      const avgHeight = boxes.reduce((acc, b) => acc + b.height, 0) / boxes.length;
      if (avgWidth < 140) continue;

      const isNarrowRailList =
        !isMobileViewport &&
        avgWidth <= 300 &&
        (rootRect.width <= 340 || avgWidth < rootRect.width * 0.48);
      let rowsWithPrimaryCta = 0;
      const tallCollapsedRows = [];

      for (let idx = 0; idx < rows.length; idx++) {
        const row = rows[idx];
        const rBox = boxes[idx];
        if (row.hasAttribute('data-visual-allow-tall-card')) continue;
        const hasOpenDetails = Boolean(
          row.querySelector('details[open], [aria-expanded="true"], [role="alert"]'),
        );
        const isFormRow = isFormEditingRow(row);

        // (a) Per-row primary CTA repetition (§5.1 / H22)
        if (!isFormRow) {
          const rowPrimaries = Array.from(
            row.querySelectorAll('.cc-btn-primary, button.primary'),
          ).filter((btn) => btn instanceof HTMLElement && isVisible(btn));
          if (rowPrimaries.length > 0) rowsWithPrimaryCta++;
        }

        if (hasOpenDetails || isFormRow) continue;

        // (b) Narrow-rail directory row bloat (H17): <= 300px rail items must stay compact (<= 84px collapsed)
        if (
          isNarrowRailList &&
          rows.length >= 4 &&
          rBox.height > 84 &&
          !row.querySelector('ul, ol, [role="group"], [role="tree"], details') &&
          densityViolations.length < 20
        ) {
          densityViolations.push({
            kind: 'narrow_rail_item_bloat',
            el: describeEl(row),
            heightPx: Math.round(rBox.height),
          });
        }

        // (c) Tag / chip / badge cloud explosion on a single collapsed list row (H19)
        if (!isNarrowRailList && avgWidth >= 260) {
          const visibleChips = Array.from(
            row.querySelectorAll(
              '.cc-badge, [class*="badge"], [class*="chip"]:not(button), code',
            ),
          ).filter(
            (chip) =>
              chip instanceof HTMLElement &&
              isVisible(chip) &&
              !chip.closest('details[open], p, pre'),
          );
          if (visibleChips.length >= 6 && densityViolations.length < 20) {
            densityViolations.push({
              kind: 'list_row_tag_clutter',
              el: describeEl(row),
              visibleChipCount: visibleChips.length,
            });
          }
        }

        // (d) Giant multi-paragraph card wall or exposed <pre> block on collapsed list rows (H22)
        if (!isNarrowRailList && rows.length >= 3) {
          const hasExposedPre = Array.from(row.querySelectorAll('pre')).some(
            (p) => p instanceof HTMLElement && isVisible(p),
          );
          if (hasExposedPre) {
            if (densityViolations.length < 20) {
              densityViolations.push({
                kind: 'list_row_card_wall',
                el: describeEl(row),
                heightPx: Math.round(rBox.height),
                hasExposedPre: true,
              });
            }
          } else if (!isMobileViewport && rBox.height > 170) {
            tallCollapsedRows.push({ row, heightPx: Math.round(rBox.height) });
          }
        }
      }

      if (tallCollapsedRows.length >= 3) {
        for (const item of tallCollapsedRows) {
          if (densityViolations.length >= 20) break;
          densityViolations.push({
            kind: 'list_row_card_wall',
            el: describeEl(item.row),
            heightPx: item.heightPx,
            hasExposedPre: false,
          });
        }
      }

      if (rowsWithPrimaryCta >= 2 && densityViolations.length < 20) {
        densityViolations.push({
          kind: 'repeated_row_primary_cta',
          el: describeEl(container),
          count: rowsWithPrimaryCta,
        });
      }

      // (e) Unpaginated long list (> 20 items > 48px without internal scroll container — H9)
      if (
        rows.length > 20 &&
        avgHeight > 48 &&
        !hasBoundedVerticalScrollAncestor(container) &&
        densityViolations.length < 20
      ) {
        densityViolations.push({
          kind: 'unpaginated_long_list',
          el: describeEl(container),
          itemCount: rows.length,
          avgHeightPx: Math.round(avgHeight),
        });
      }
    }
  }

  if (primaryCtaCount >= 6 && densityViolations.length < 20) {
    densityViolations.push({
      kind: 'excessive_primary_ctas',
      count: primaryCtaCount,
    });
  }

  return {
    viewportWidth,
    isMobileViewport,
    theme: document.documentElement.getAttribute('data-theme'),
    preset: document.documentElement.getAttribute('data-theme-preset'),
    stageHeightPx: Math.round(rootRect.height),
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
