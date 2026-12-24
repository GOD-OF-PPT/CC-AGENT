# Mobile Safari Touch, Popover Clamping & 6-Theme Craft

Distilled from historical CC-AGENT mobile PWA, modal geometry, Service Worker, and low-memory build optimizations (`1bab3b0`, `f8dad0c`, `e6880c4`, `8dd1bfe`, `1df5797`, `9ec7bc1`, `cac21db`, `0250a11`, `8e1da0b`, `6d6c14d`, `af4971a`).

## 1. Mobile Safari Hover, Sheet Scroll & Swipe Isolation

- Scope non-essential hover effects inside `@media (hover: hover)` so iOS Safari users never hit double-tap hover traps (`1bab3b0`).
- Isolate touch scrolling inside bottom sheets and drawers (`ModelPicker`, `ApprovalSheet`, mobile thread drawer) so background message timelines never rubber-band or scroll underneath (`f8dad0c`, `e6880c4`).
- Track touch-swipe horizontal deltas (`dx`) synchronously via a mutable `ref` rather than asynchronous React state closures to avoid laggy or dropped gestures (`8dd1bfe`, `1df5797`).

## 2. Popover Clamping & Optical Modal Scrollbars

- Clamp anchored popovers (`hostMenu`, `themePreset`, slash/mention menus) inside viewport bounds at `320px` and `375px` widths so neither left nor right edges clip off-screen (`9ec7bc1`, `cac21db`).
- Never apply `scrollbar-gutter: stable` to `overflow: hidden` modal outer shells (`.v3-modal-card`), which creates a blank right-edge strip; keep slim `6px` overlay scrollbars exclusively on inner `.v3-modal-scroll-body` containers (`0250a11`, `8e1da0b`).

## 3. 6-Theme WCAG AA Contrast, SW Cache & Low-Memory Builds

- Audit text, badge, input, and border tokens across all 6 built-in themes (**Song Zen**, **Dunhuang**, **Monochrome Precision** × Light & Dark) to maintain WCAG AA contrast (`6d6c14d`).
- Bump the `/sw.js?v=...` query parameter whenever updating Service Worker caching strategies so Cloudflare edge caches and installed PWAs pick up the new worker immediately.
- Keep `mermaid` dynamically/lazy loaded and production sourcemaps disabled so Web builds remain comfortably below `<512MB` RAM (`af4971a`).
