/**
 * Browser-injectable interaction inventory collector ("只增不减" guard).
 * Enumerates every interactive element, accessible name, ARIA state, and keyboard/dialog affordance inside `[data-fixture-root]`.
 */
window.__ccCollectInteractionInventory = function collectInteractionInventory(rootSelector) {
  const root = document.querySelector(rootSelector || '[data-fixture-root]');
  if (!root) {
    return { error: 'Root not found', items: [], summary: {} };
  }

  const selector = [
    'button',
    'a[href]',
    'input',
    'select',
    'textarea',
    '[role="button"]',
    '[role="menuitem"]',
    '[role="menuitemradio"]',
    '[role="menuitemcheckbox"]',
    '[role="option"]',
    '[role="tab"]',
    '[role="radio"]',
    '[role="switch"]',
    '[role="separator"]',
  ].join(', ');

  function computeName(el) {
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim();
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const ref = document.getElementById(labelledBy);
      if (ref && ref.textContent) return ref.textContent.trim().replace(/\s+/g, ' ');
    }
    const tip = el.getAttribute('data-tip') || el.getAttribute('title');
    const txt = (el.textContent || '').trim().replace(/\s+/g, ' ');
    if (txt) return txt.slice(0, 60);
    if (tip) return tip.trim().slice(0, 60);
    const placeholder = el.getAttribute('placeholder');
    if (placeholder) return placeholder.trim().slice(0, 60);
    return '';
  }

  const nodes = Array.from(root.querySelectorAll(selector));
  const items = nodes.map((el) => {
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || tag;
    return {
      role,
      tag,
      name: computeName(el),
      disabled: el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true',
      ariaExpanded: el.getAttribute('aria-expanded'),
      ariaPressed: el.getAttribute('aria-pressed'),
      ariaChecked: el.getAttribute('aria-checked'),
      draggable: el.getAttribute('draggable') === 'true',
    };
  });

  return {
    items,
    summary: {
      totalInteractive: items.length,
      buttons: items.filter((i) => i.tag === 'button' || i.role === 'button').length,
      inputs: items.filter((i) => ['input', 'select', 'textarea'].includes(i.tag)).length,
      menuItems: items.filter((i) => i.role.startsWith('menuitem')).length,
      expandables: items.filter((i) => i.ariaExpanded !== null).length,
      draggables: items.filter((i) => i.draggable).length,
    },
  };
};
