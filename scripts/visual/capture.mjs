#!/usr/bin/env node
/**
 * CC-AGENT Zero-Dependency Visual Craft Capture, State-Frame, Filmstrip & DOM Audit Runner
 *
 * - Builds `apps/web/fixtures.html` into `apps/web/dist-fixtures` (unless `--reuse-build`)
 * - Serves `dist-fixtures` over an in-process ephemeral HTTP server (zero port conflicts)
 * - Drives a SINGLE headless Chromium instance directly via Chrome DevTools Protocol over Node 22 native WebSocket
 *   (zero npm dependency bloat, zero lockfile churn, low-RAM `< 512MB`)
 * - Captures state matrix (`states × viewports × themes`), interaction state frames, and deterministic motion filmstrips
 * - Runs `dom-audit.js` and `interaction-inventory.js` ("只增不减" guard)
 * - Emits `report.json` and an offline-viewable `index.html` comparison gallery (with optional `--compare-before <dir>`)
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');
const WEB_DIR = path.join(ROOT, 'apps/web');
const DIST_FIXTURES_DIR = path.join(WEB_DIR, 'dist-fixtures');
const DOM_AUDIT_SCRIPT = fs.readFileSync(path.join(__dirname, 'dom-audit.js'), 'utf8');
const INTERACTION_SCRIPT = fs.readFileSync(path.join(__dirname, 'interaction-inventory.js'), 'utf8');

const ALL_THEMES = [
  { theme: 'dark', preset: 'song_zen' },
  { theme: 'light', preset: 'song_zen' },
  { theme: 'dark', preset: 'classic' },
  { theme: 'light', preset: 'classic' },
  { theme: 'dark', preset: 'monochrome' },
  { theme: 'light', preset: 'monochrome' },
];

const VIEWPORT_SPECS = {
  desktop: { width: 1280, height: 800, isMobile: false, hasTouch: false },
  '1024': { width: 1024, height: 800, isMobile: false, hasTouch: false },
  '375': { width: 375, height: 812, isMobile: true, hasTouch: true },
  '320': { width: 320, height: 568, isMobile: true, hasTouch: true },
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon',
};

function parseArgs(argv) {
  const args = {
    fixture: null,
    url: null,
    rootSelector: null,
    states: null,
    viewports: ['desktop', '1024', '375', '320'],
    themes: [
      { theme: 'dark', preset: 'song_zen' },
      { theme: 'light', preset: 'song_zen' },
    ],
    out: null,
    compareBefore: null,
    reuseBuild: false,
    skipInteractions: false,
    filmstrip: true,
    reducedMotion: false,
    allowViolations: false,
    allowPartialStates: false,
  };

  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--fixture' && argv[i + 1]) args.fixture = argv[++i];
    else if (a.startsWith('--fixture=')) args.fixture = a.slice('--fixture='.length);
    else if (a === '--url' && argv[i + 1]) args.url = argv[++i];
    else if (a.startsWith('--url=')) args.url = a.slice('--url='.length);
    else if (a === '--root-selector' && argv[i + 1]) args.rootSelector = argv[++i];
    else if (a.startsWith('--root-selector=')) args.rootSelector = a.slice('--root-selector='.length);
    else if (a === '--states' && argv[i + 1]) args.states = argv[++i].split(',').filter(Boolean);
    else if (a.startsWith('--states=')) args.states = a.slice('--states='.length).split(',').filter(Boolean);
    else if (a === '--viewports' && argv[i + 1]) args.viewports = argv[++i].split(',').filter(Boolean);
    else if (a.startsWith('--viewports=')) args.viewports = a.slice('--viewports='.length).split(',').filter(Boolean);
    else if (a === '--themes' && argv[i + 1]) args.themes = parseThemesArg(argv[++i]);
    else if (a.startsWith('--themes=')) args.themes = parseThemesArg(a.slice('--themes='.length));
    else if (a === '--out' && argv[i + 1]) args.out = path.resolve(ROOT, argv[++i]);
    else if (a.startsWith('--out=')) args.out = path.resolve(ROOT, a.slice('--out='.length));
    else if (a === '--compare-before' && argv[i + 1]) {
      args.compareBefore = path.resolve(ROOT, argv[++i]);
    } else if (a.startsWith('--compare-before=')) {
      args.compareBefore = path.resolve(ROOT, a.slice('--compare-before='.length));
    } else if (a === '--reuse-build') args.reuseBuild = true;
    else if (a === '--skip-interactions') args.skipInteractions = true;
    else if (a === '--no-filmstrip') args.filmstrip = false;
    else if (a === '--reduced-motion') args.reducedMotion = true;
    else if (a === '--baseline' || a === '--allow-violations' || a === '--report-only') {
      args.allowViolations = true;
    } else if (a === '--allow-partial-states') {
      args.allowPartialStates = true;
    }
  }

  if (!args.fixture && !args.url) {
    console.error(
      'Usage: capture.mjs (--fixture <fixture-id|all> | --url <http://...>) [--root-selector <sel>] [--states a,b] [--viewports desktop,1024,375,320] [--themes all|dark:song_zen] [--out <dir>] [--compare-before <dir>] [--baseline] [--reuse-build]',
    );
    process.exit(1);
  }

  if (args.states && args.compareBefore && !args.allowPartialStates && !args.allowViolations) {
    console.error(
      '[visual:capture] BLOCKED: Final verification (--compare-before) cannot filter --states because sibling tabs/views in the same fixture must be regression-tested together. Omit --states (or pass --allow-partial-states for intermediate debugging).',
    );
    process.exit(1);
  }

  if (!args.out) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const label = args.fixture || 'live-url';
    args.out = path.join(ROOT, '.agents/task/visual', `${stamp}-${label}`);
  }
  return args;
}

function parseThemesArg(val) {
  if (val === 'all') return ALL_THEMES;
  return val
    .split(',')
    .filter(Boolean)
    .map((pair) => {
      const [theme, preset] = pair.split(':');
      return { theme: theme || 'dark', preset: preset || 'song_zen' };
    });
}

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    const p = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    if (fs.existsSync(p)) return p;
  }

  const home = os.homedir();
  const cacheRoots = [];
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) cacheRoots.push(process.env.PLAYWRIGHT_BROWSERS_PATH);
  if (process.platform === 'darwin') cacheRoots.push(path.join(home, 'Library/Caches/ms-playwright'));
  else if (process.platform === 'win32') {
    cacheRoots.push(path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData/Local'), 'ms-playwright'));
  } else {
    cacheRoots.push(path.join(home, '.cache/ms-playwright'));
  }

  for (const cacheRoot of cacheRoots) {
    if (!fs.existsSync(cacheRoot)) continue;
    const entries = fs
      .readdirSync(cacheRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^chromium(?:_headless_shell)?-\d+$/.test(e.name))
      .sort((a, b) => Number(b.name.split('-').pop() || 0) - Number(a.name.split('-').pop() || 0));

    for (const ent of entries) {
      const dir = path.join(cacheRoot, ent.name);
      const candidates = [
        path.join(dir, 'chrome-headless-shell-mac-arm64/chrome-headless-shell'),
        path.join(dir, 'chrome-headless-shell-mac-x64/chrome-headless-shell'),
        path.join(dir, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        path.join(dir, 'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        path.join(dir, 'chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium'),
        path.join(dir, 'chrome-mac/Chromium.app/Contents/MacOS/Chromium'),
        path.join(dir, 'chrome-headless-shell-linux64/chrome-headless-shell'),
        path.join(dir, 'chrome-linux/chrome'),
        path.join(dir, 'chrome-headless-shell-win64/chrome-headless-shell.exe'),
        path.join(dir, 'chrome-win64/chrome.exe'),
        path.join(dir, 'chrome-win/chrome.exe'),
      ];
      for (const c of candidates) {
        if (fs.existsSync(c)) return c;
      }
    }
  }

  const winRoots = [
    process.env.PROGRAMFILES,
    process.env['PROGRAMFILES(X86)'],
    process.env.LOCALAPPDATA,
  ].filter(Boolean);
  const winCandidates = [];
  for (const wr of winRoots) {
    winCandidates.push(
      path.join(wr, 'Google/Chrome/Application/chrome.exe'),
      path.join(wr, 'Chromium/Application/chrome.exe'),
      path.join(wr, 'Microsoft/Edge/Application/msedge.exe'),
    );
  }

  const systemCandidates = [
    ...winCandidates,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ];
  for (const sc of systemCandidates) {
    if (fs.existsSync(sc)) return sc;
  }
  return null;
}

function startStaticFixturesServer(distDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      let reqPath = decodeURIComponent(parsed.pathname);
      if (reqPath === '/' || reqPath === '/index.html') reqPath = '/fixtures.html';
      const safeRel = path
        .normalize(reqPath)
        .replace(/^([/\\])+/, '')
        .replace(/^(\.\.([/\\]|$))+/, '');
      const resolvedDist = path.resolve(distDir);
      let fullPath = path.resolve(resolvedDist, safeRel);
      const relCheck = path.relative(resolvedDist, fullPath);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
        const pubFallback = path.join(WEB_DIR, 'public', safePath);
        if (fs.existsSync(pubFallback) && fs.statSync(pubFallback).isFile()) {
          fullPath = pubFallback;
        } else {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
      }
      const ext = path.extname(fullPath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(fullPath).pipe(res);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

class CdpBrowser {
  constructor(proc, ws, userDataDir) {
    this.proc = proc;
    this.ws = ws;
    this.userDataDir = userDataDir;
    this.nextId = 1;
    this.pending = new Map();
    this.eventWaiters = [];

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
          else entry.resolve(msg.result);
        }
        return;
      }
      if (msg.method) {
        const remaining = [];
        for (const w of this.eventWaiters) {
          if (w.method === msg.method && (!w.sessionId || w.sessionId === msg.sessionId)) {
            w.resolve(msg.params);
          } else {
            remaining.push(w);
          }
        }
        this.eventWaiters = remaining;
      }
    });
  }

  static async launch(executablePath) {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-visual-cdp-'));
    const isHeadlessShell = path.basename(executablePath).includes('headless-shell');
    const flags = [
      isHeadlessShell ? '--headless' : '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-scrollbars',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ];

    const proc = spawn(executablePath, flags, { stdio: ['ignore', 'ignore', 'pipe'] });
    const wsUrl = await new Promise((resolve, reject) => {
      let stderrBuf = '';
      const timeout = setTimeout(() => reject(new Error(`Timed out waiting for CDP endpoint: ${stderrBuf}`)), 12_000);
      proc.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString();
        const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timeout);
          resolve(m[1]);
        }
      });
      proc.on('exit', (code) => {
        clearTimeout(timeout);
        reject(new Error(`Chromium exited prematurely (code ${code}): ${stderrBuf}`));
      });
    });

    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    return new CdpBrowser(proc, ws, userDataDir);
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify(payload));
    });
  }

  waitForEvent(method, sessionId, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.eventWaiters = this.eventWaiters.filter((w) => w.timer !== timer);
        reject(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);
      this.eventWaiters.push({
        method,
        sessionId,
        timer,
        resolve: (params) => {
          clearTimeout(timer);
          resolve(params);
        },
      });
    });
  }

  async newPage(vp, reducedMotion = false) {
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    await this.send('Page.enable', {}, sessionId);
    await this.send('Runtime.enable', {}, sessionId);
    await this.send('DOM.enable', {}, sessionId);
    await this.send('CSS.enable', {}, sessionId);
    await this.send(
      'Emulation.setDeviceMetricsOverride',
      {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: 1,
        mobile: vp.isMobile,
      },
      sessionId,
    );
    await this.send('Emulation.setTouchEmulationEnabled', { enabled: vp.hasTouch }, sessionId);
    await this.send(
      'Emulation.setEmulatedMedia',
      {
        features: [
          { name: 'prefers-reduced-motion', value: reducedMotion ? 'reduce' : 'no-preference' },
        ],
      },
      sessionId,
    );
    return new CdpPage(this, targetId, sessionId, vp);
  }

  async close() {
    try {
      this.ws.close();
    } catch {}
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      this.proc.once('exit', done);
      try {
        this.proc.kill('SIGTERM');
      } catch {
        done();
      }
      setTimeout(done, 800);
    });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.rmSync(this.userDataDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 120));
      }
    }
  }
}

class CdpPage {
  constructor(browser, targetId, sessionId, vp) {
    this.browser = browser;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.vp = vp;
  }

  send(method, params = {}) {
    return this.browser.send(method, params, this.sessionId);
  }

  async goto(url) {
    const loadPromise = this.browser.waitForEvent('Page.loadEventFired', this.sessionId, 12_000);
    await this.send('Page.navigate', { url });
    await loadPromise;
  }

  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Runtime.evaluate exception: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ''}`,
      );
    }
    return res.result?.value;
  }

  async waitForReady(selector = '[data-fixture-ready="1"]', timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.evaluate(
        `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
      );
      if (ok) {
        await this.evaluate('document.fonts ? document.fonts.ready.then(() => true) : true');
        await new Promise((r) => setTimeout(r, 40));
        return;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Timed out waiting for selector ${selector}`);
  }

  async screenshotStage(filePath, selector = '#fixture-stage') {
    const rect = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        x: Math.max(0, r.left + window.scrollX),
        y: Math.max(0, r.top + window.scrollY),
        width: Math.min(${this.vp.width}, Math.max(1, Math.ceil(r.width))),
        height: Math.min(2400, Math.max(1, Math.ceil(Math.min(Math.max(r.height, ${this.vp.height}), 2400)))),
      };
    })()`);

    const params = rect
      ? {
          format: 'png',
          clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 },
          captureBeyondViewport: true,
        }
      : { format: 'png' };
    const { data } = await this.send('Page.captureScreenshot', params);
    fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
  }

  async screenshotViewport(filePath) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
  }

  async getElementBox(selector) {
    return this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'nearest' });
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0
        ? { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height }
        : null;
    })()`);
  }

  async forcePseudoClasses(selector, pseudoClasses) {
    const { root } = await this.send('DOM.getDocument', { depth: -1 });
    const { nodeId } = await this.send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector,
    });
    if (nodeId) {
      await this.send('CSS.forcePseudoState', {
        nodeId,
        forcedPseudoClasses: pseudoClasses,
      });
    }
  }

  async close() {
    await this.browser.send('Target.closeTarget', { targetId: this.targetId });
  }
}

export function diffInteractionInventory(beforeInv, afterInv, beforeAudit = null) {
  if (!beforeInv || !afterInv) return null;
  const toKeys = (inv) => {
    const set = new Set();
    for (const item of inv.items || []) {
      set.add(`${item.role}::${item.name}`);
    }
    return set;
  };
  const bSet = toKeys(beforeInv);
  const aSet = toKeys(afterInv);
  const rawRemoved = [...bSet].filter((k) => !aSet.has(k));
  const added = [...aSet].filter((k) => !bSet.has(k));

  // H9 pagination awareness: when Before rendered a > 20 item repeating list (H9 threshold in dom-audit.js)
  // and After fixes it with an explicit pagination reveal control ("显示更多" / "展开其余" / "加载更多" / "Show more"),
  // repeating per-row controls whose accessible name embeds each row's entity title (e.g. "复制 <row> Base URL")
  // are covered by pagination ONLY IF the exact same (role, prefix, suffix) repeating action pattern
  // appeared > 20 times in Before (or beforeAudit flagged unpaginated_long_list with >= 10 matches)
  // AND still appears >= 5 times (and fewer than Before) on visible rows in After.
  const beforeFlaggedUnpaginated = Boolean(
    beforeAudit &&
      Array.isArray(beforeAudit.densityViolations) &&
      beforeAudit.densityViolations.some((v) => v && v.kind === 'unpaginated_long_list'),
  );
  const hasPaginationReveal = (afterInv.items || []).some(
    (item) =>
      (item.tag === 'button' || item.role === 'button') &&
      /显示更多|展开其余|加载更多|查看更多|Show more/i.test(item.name || ''),
  );

  const paginatedCovered = [];
  let removed = rawRemoved;

  if (hasPaginationReveal && rawRemoved.length > 0) {
    const splitRoleName = (key) => {
      const idx = key.indexOf('::');
      return idx >= 0 ? [key.slice(0, idx), key.slice(idx + 2)] : ['', key];
    };
    const commonPrefixLen = (a, b) => {
      const len = Math.min(a.length, b.length);
      let i = 0;
      while (i < len && a[i] === b[i]) i++;
      return i;
    };
    const commonSuffixLen = (a, b, maxPrefix) => {
      const len = Math.min(a.length - maxPrefix, b.length - maxPrefix);
      let i = 0;
      while (i < len && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
      return i;
    };

    const afterByRole = new Map();
    for (const k of aSet) {
      const [role, name] = splitRoleName(k);
      if (!name) continue;
      const arr = afterByRole.get(role) || [];
      arr.push(name);
      afterByRole.set(role, arr);
    }
    const beforeByRole = new Map();
    for (const k of bSet) {
      const [role, name] = splitRoleName(k);
      if (!name) continue;
      const arr = beforeByRole.get(role) || [];
      arr.push(name);
      beforeByRole.set(role, arr);
    }

    const minBeforeForPattern = beforeFlaggedUnpaginated ? 10 : 21;
    const isCoveredByPaginatedRowPattern = (key) => {
      const [role, name] = splitRoleName(key);
      const afterNames = afterByRole.get(role) || [];
      const beforeNames = beforeByRole.get(role) || [];
      if (afterNames.length < 5 || beforeNames.length < minBeforeForPattern) return false;
      for (const candidate of afterNames) {
        const pLen = commonPrefixLen(name, candidate);
        const sLen = commonSuffixLen(name, candidate, pLen);
        if (pLen < 2 || sLen < 2) continue;
        const prefix = name.slice(0, pLen);
        const suffix = name.slice(name.length - sLen);
        const matchesTemplate = (n) =>
          n.length > prefix.length + suffix.length &&
          n.startsWith(prefix) &&
          n.endsWith(suffix);
        const afterCount = afterNames.filter(matchesTemplate).length;
        const beforeCount = beforeNames.filter(matchesTemplate).length;
        if (afterCount >= 5 && beforeCount >= minBeforeForPattern && afterCount < beforeCount) {
          return true;
        }
      }
      return false;
    };

    removed = [];
    for (const key of rawRemoved) {
      if (isCoveredByPaginatedRowPattern(key)) {
        paginatedCovered.push(key);
      } else {
        removed.push(key);
      }
    }
  }

  // Disclosure-to-Tab promotion awareness: when a collapsible disclosure <button aria-expanded>
  // is promoted into a top-level role="tab" button during a tabbed IA upgrade, it is NOT removed
  // ONLY IF Before had ariaExpanded !== null AND After added a new role="tab" button sharing a
  // distinctive >= 8-char contiguous title phrase with the original disclosure button.
  const promotedToTab = [];
  if (removed.length > 0) {
    const beforeDisclosures = new Map();
    for (const item of beforeInv.items || []) {
      if (item.role === 'button' && item.ariaExpanded !== null && item.ariaExpanded !== undefined) {
        beforeDisclosures.set(`${item.role}::${item.name}`, item.name || '');
      }
    }
    const addedTabs = (afterInv.items || []).filter(
      (item) => item.role === 'tab' && !bSet.has(`${item.role}::${item.name}`) && (item.name || '').length >= 8,
    );
    const hasCommonSubstring = (a, b, minLen) => {
      const ca = a.replace(/\s+/g, '');
      const cb = b.replace(/\s+/g, '');
      if (ca.length < minLen || cb.length < minLen) return false;
      for (let i = 0; i <= ca.length - minLen; i++) {
        if (cb.includes(ca.slice(i, i + minLen))) return true;
      }
      return false;
    };
    if (beforeDisclosures.size > 0 && addedTabs.length > 0) {
      const remaining = [];
      for (const key of removed) {
        const beforeName = beforeDisclosures.get(key);
        if (beforeName && addedTabs.some((t) => hasCommonSubstring(beforeName, t.name || '', 8))) {
          promotedToTab.push(key);
        } else {
          remaining.push(key);
        }
      }
      removed = remaining;
    }
  }

  return {
    nonDecreasingOk: removed.length === 0,
    removed,
    paginatedCovered,
    promotedToTab,
    added,
    beforeTotal: (beforeInv.items || []).length,
    afterTotal: (afterInv.items || []).length,
  };
}

async function performInteraction(page, inter) {
  const box = await page.getElementBox(inter.selector);
  if (!box) return false;

  if (inter.action === 'hover') {
    await page.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: box.x,
      y: box.y,
    });
    await page.forcePseudoClasses(inter.selector, ['hover']);
  } else if (inter.action === 'focus') {
    await page.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(inter.selector)});
      if (el instanceof HTMLElement) el.focus();
    })()`);
    await page.forcePseudoClasses(inter.selector, ['focus', 'focus-visible']);
  } else if (inter.action === 'click') {
    await page.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: box.x,
      y: box.y,
      button: 'left',
      clickCount: 1,
    });
    await page.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: box.x,
      y: box.y,
      button: 'left',
      clickCount: 1,
    });
  } else if (inter.action === 'contextMenu') {
    await page.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(inter.selector)});
      if (!el) return;
      el.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: ${Math.round(box.x)},
        clientY: ${Math.round(box.y)},
        button: 2,
      }));
    })()`);
  } else if (inter.action === 'keydown' && inter.key) {
    await page.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(inter.selector)});
      if (el instanceof HTMLElement) {
        el.focus();
        el.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(inter.key)}, bubbles: true, cancelable: true }));
      }
    })()`);
  } else if (inter.action === 'longPress') {
    const holdMs = inter.holdMs || 520;
    await page.evaluate(`(async () => {
      const el = document.querySelector(${JSON.stringify(inter.selector)});
      if (!el) return;
      const touch = new Touch({ identifier: 1, target: el, clientX: ${Math.round(box.x)}, clientY: ${Math.round(box.y)} });
      el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [touch], targetTouches: [touch], changedTouches: [touch] }));
      await new Promise((r) => setTimeout(r, ${holdMs}));
    })()`);
  }
  return true;
}

function runPnpmFixturesBuild() {
  console.log('[visual:capture] Building fixtures bundle...');
  if (process.platform === 'win32') {
    execFileSync(
      process.env.ComSpec || 'cmd.exe',
      ['/d', '/s', '/c', 'pnpm --filter @cc-agent/web run fixtures:build'],
      { cwd: ROOT, stdio: 'inherit' },
    );
  } else {
    execFileSync('pnpm', ['--filter', '@cc-agent/web', 'run', 'fixtures:build'], {
      cwd: ROOT,
      stdio: 'inherit',
    });
  }
}

function summarizeAndEnforceAuditGate(report, args) {
  const totals = {
    captures: report.captures.length,
    overflow: 0,
    siblingCollision: 0,
    verticalImbalance: 0,
    verticalTextCrush: 0,
    density: 0,
    contrast: 0,
    smallTouch: 0,
    tooltipXor: 0,
    interactionLoss: 0,
  };
  const violationLines = [];

  for (const cap of report.captures) {
    const a = cap.audit || {};
    const ctx = `[${cap.fixtureId}/${cap.stateId} @ ${cap.viewport} ${cap.preset}-${cap.theme}]`;
    totals.overflow += a.horizontalOverflowCount || 0;
    totals.siblingCollision += a.siblingCollisionCount || 0;
    totals.verticalImbalance += a.verticalImbalanceCount || 0;
    totals.verticalTextCrush += a.verticalTextCrushCount || 0;
    totals.density += a.densityViolationsCount || 0;
    totals.contrast += a.contrastViolationsCount || 0;
    totals.smallTouch += a.smallTouchTargetsCount || 0;
    totals.tooltipXor += a.tooltipXorViolationsCount || 0;

    if (violationLines.length < 16) {
      for (const item of a.overflowElements || []) {
        violationLines.push(`${ctx} overflow (${item.kind || 'scroll'}): ${item.el}`);
      }
      for (const item of a.siblingCollisions || []) {
        violationLines.push(`${ctx} sibling_collision (${item.overlapPx}px): ${item.leftCol} <-> ${item.rightCol}`);
      }
      for (const item of a.verticalImbalanceViolations || []) {
        violationLines.push(`${ctx} vertical_rail_runaway (H16): ${item.rail} ${item.railHeightPx}px vs main ${item.mainHeightPx}px`);
      }
      for (const item of a.verticalTextCrushViolations || []) {
        violationLines.push(`${ctx} vertical_text_crush (H21): ${item.el} (${item.width}x${item.height}px)`);
      }
      for (const item of a.densityViolations || []) {
        violationLines.push(`${ctx} density_${item.kind}: ${item.el || ''} ${item.token || item.count || item.visibleChipCount || item.heightPx || ''}`.trim());
      }
      for (const item of a.smallTouchTargets || []) {
        violationLines.push(`${ctx} small_touch_target (<44px): ${item.el} (${item.width}x${item.height}px)`);
      }
      for (const item of a.contrastViolations || []) {
        violationLines.push(`${ctx} contrast (${item.ratio}:1): ${item.el}`);
      }
      for (const item of a.tooltipXorViolations || []) {
        violationLines.push(`${ctx} tooltip_xor: ${item}`);
      }
    }
  }

  for (const comp of report.comparisons || []) {
    if (comp.inventoryDiff && !comp.inventoryDiff.nonDecreasingOk) {
      totals.interactionLoss += comp.inventoryDiff.removed.length;
      if (violationLines.length < 16) {
        violationLines.push(
          `[${comp.fixtureId}/${comp.stateId} @ ${comp.viewport}] non_decreasing_violation (只增不减): removed ${comp.inventoryDiff.removed.join(', ')}`,
        );
      }
    }
  }

  const totalFailures =
    totals.overflow +
    totals.verticalImbalance +
    totals.verticalTextCrush +
    totals.density +
    totals.contrast +
    totals.smallTouch +
    totals.tooltipXor +
    totals.interactionLoss;

  report.gateSummary = { ...totals, totalFailures, passed: totalFailures === 0 };

  console.log(
    `[visual:capture] Gate Summary (${totals.captures} captures): overflow=${totals.overflow} (col=${totals.siblingCollision}) | vertRail=${totals.verticalImbalance} | vertCrush=${totals.verticalTextCrush} | density=${totals.density} | contrast=${totals.contrast} | touch<44=${totals.smallTouch} | xor=${totals.tooltipXor} | removedActions=${totals.interactionLoss}`,
  );

  if (totalFailures > 0) {
    const header = args.allowViolations
      ? `[visual:capture] Baseline recorded ${totalFailures} pre-existing violation(s) (--baseline mode, exit 0):`
      : `[visual:capture] AUDIT GATE FAILED with ${totalFailures} violation(s):`;
    console.error(header);
    for (const line of violationLines.slice(0, 14)) {
      console.error(`  - ${line}`);
    }
    if (!args.allowViolations) {
      process.exitCode = 1;
    }
  } else {
    console.log('[visual:capture] ✓ ALL VISUAL & DENSITY GATES PASSED');
  }
}

async function main() {
  const args = parseArgs(process.argv);

  if (args.states && !args.allowViolations) {
    console.warn(
      '[visual:capture] WARNING: Running with partial --states filter. Final S5 sign-off MUST omit --states to verify all sibling tabs and stress states together.',
    );
  }

  if (!args.url && (!args.reuseBuild || !fs.existsSync(path.join(DIST_FIXTURES_DIR, 'fixtures.html')))) {
    runPnpmFixturesBuild();
  }

  const executablePath = resolveChromiumExecutable();
  if (!executablePath) {
    throw new Error('No Chromium, Chrome, or Edge binary found on system or Playwright cache.');
  }

  fs.mkdirSync(args.out, { recursive: true });
  const imgDir = path.join(args.out, 'images');
  fs.mkdirSync(imgDir, { recursive: true });

  const serverInfo = args.url ? null : await startStaticFixturesServer(DIST_FIXTURES_DIR);
  const browser = await CdpBrowser.launch(executablePath);

  const report = {
    createdAt: new Date().toISOString(),
    fixtureFilter: args.fixture || args.url,
    partialStatesFilterUsed: Boolean(args.states),
    executablePath,
    captures: [],
    interactions: [],
    filmstrips: [],
    comparisons: [],
  };

  try {
    if (args.url) {
      const rootSel = args.rootSelector || '#root';
      for (const vpKey of args.viewports) {
        const vp = VIEWPORT_SPECS[vpKey];
        if (!vp) throw new Error(`Unknown viewport: ${vpKey}`);
        const page = await browser.newPage(vp, args.reducedMotion);
        for (const th of args.themes) {
          await page.goto(args.url);
          await page.waitForReady(rootSel);
          await page.evaluate(
            `document.documentElement.setAttribute('data-theme', ${JSON.stringify(th.theme)}); document.documentElement.setAttribute('data-theme-preset', ${JSON.stringify(th.preset)});`,
          );
          await new Promise((r) => setTimeout(r, 60));
          await page.evaluate(DOM_AUDIT_SCRIPT);
          await page.evaluate(INTERACTION_SCRIPT);
          const audit = await page.evaluate(
            `window.__ccRunDomAudit({ rootSelector: ${JSON.stringify(rootSel)} })`,
          );
          const inventory = await page.evaluate(
            `window.__ccCollectInteractionInventory(${JSON.stringify(rootSel)})`,
          );
          const fileName = `live-url__page__${vpKey}__${th.preset}-${th.theme}.png`;
          const relImg = `images/${fileName}`;
          await page.screenshotStage(path.join(args.out, relImg), rootSel);
          report.captures.push({
            fixtureId: 'live-url',
            stateId: 'page',
            stateTitle: args.url,
            viewport: vpKey,
            theme: th.theme,
            preset: th.preset,
            image: relImg,
            audit,
            inventory,
          });
        }
        await page.close();
      }
    } else {
      const { baseUrl } = serverInfo;
      const probePage = await browser.newPage(VIEWPORT_SPECS.desktop, args.reducedMotion);
      await probePage.goto(`${baseUrl}/fixtures.html`);
      await probePage.waitForReady('#root');
      const catalog = await probePage.evaluate('window.__CC_FIXTURE_CATALOG__ || null');
      await probePage.close();

      const targetFixtures = readFixturesFromCatalogOrThrow(catalog, args.fixture);
      for (const fx of targetFixtures) {
        const hasStress = (fx.states || []).some(
          (s) => s.stress || /stress|dense/i.test(s.id) || s.category === 'stress',
        );
        if (!hasStress && (fx.states || []).length >= 3 && fx.kind !== 'pattern-wall') {
          console.warn(
            `[visual:capture] WARNING: Fixture "${fx.fixtureId}" has no high-entropy stress state (import apps/web/src/dev/fixtures/fuzz.ts to prevent toy-data blindness!).`,
          );
        }
      }

      for (const vpKey of args.viewports) {
        const vp = VIEWPORT_SPECS[vpKey];
        if (!vp) throw new Error(`Unknown viewport: ${vpKey}`);
        const page = await browser.newPage(vp, args.reducedMotion);

        for (const fx of targetFixtures) {
          const states = args.states
            ? fx.states.filter((s) => args.states.includes(s.id))
            : fx.states;

          for (const st of states) {
            if (st.viewport === 'desktop' && vp.isMobile) continue;
            if (st.viewport === 'mobile' && !vp.isMobile) continue;

            for (const th of args.themes) {
              const url = `${baseUrl}/fixtures.html?fixture=${encodeURIComponent(fx.fixtureId)}&state=${encodeURIComponent(st.id)}&theme=${th.theme}&preset=${th.preset}&bare=1`;
              await page.goto(url);
              await page.waitForReady('[data-fixture-ready="1"]');
              await page.evaluate(DOM_AUDIT_SCRIPT);
              await page.evaluate(INTERACTION_SCRIPT);

              const rootSel = fx.auditRootSelector || '[data-fixture-root]';
              const audit = await page.evaluate(
                `window.__ccRunDomAudit({ rootSelector: ${JSON.stringify(rootSel)} })`,
              );
              const inventory = await page.evaluate(
                `window.__ccCollectInteractionInventory(${JSON.stringify(rootSel)})`,
              );

              const fileName = `${fx.fixtureId}__${st.id}__${vpKey}__${th.preset}-${th.theme}.png`;
              const relImg = `images/${fileName}`;
              await page.screenshotStage(path.join(args.out, relImg));

              report.captures.push({
                fixtureId: fx.fixtureId,
                stateId: st.id,
                stateTitle: st.title,
                viewport: vpKey,
                theme: th.theme,
                preset: th.preset,
                image: relImg,
                audit,
                inventory,
              });
            }
          }

          if (!args.skipInteractions && Array.isArray(fx.interactions)) {
            const defaultTh = args.themes[0] || { theme: 'dark', preset: 'song_zen' };
            for (const inter of fx.interactions) {
              const reqVp = inter.viewport || 'desktop';
              if (reqVp !== vpKey) continue;

              const url = `${baseUrl}/fixtures.html?fixture=${encodeURIComponent(fx.fixtureId)}&state=${encodeURIComponent(inter.stateId)}&theme=${defaultTh.theme}&preset=${defaultTh.preset}&bare=1`;
              await page.goto(url);
              await page.waitForReady('[data-fixture-ready="1"]');

              const ok = await performInteraction(page, inter);
              if (!ok) continue;

              if (args.filmstrip && inter.filmstrip) {
                const steps = inter.filmstrip.steps || 5;
                const dur = inter.filmstrip.durationMs || 200;
                const frames = [];
                for (let s = 0; s < steps; s++) {
                  const t = Math.round((dur * s) / Math.max(1, steps - 1));
                  await page.evaluate(`(() => {
                    for (const anim of document.getAnimations()) {
                      anim.pause();
                      anim.currentTime = ${t};
                    }
                  })()`);
                  const fName = `film__${fx.fixtureId}__${inter.id}__${vpKey}__t${t}ms.png`;
                  await page.screenshotViewport(path.join(imgDir, fName));
                  frames.push({ timeMs: t, image: `images/${fName}` });
                }
                report.filmstrips.push({
                  fixtureId: fx.fixtureId,
                  interactionId: inter.id,
                  title: inter.title,
                  viewport: vpKey,
                  frames,
                });
              } else {
                await new Promise((r) => setTimeout(r, 120));
              }

              const frameFile = `inter__${fx.fixtureId}__${inter.id}__${vpKey}__${defaultTh.preset}-${defaultTh.theme}.png`;
              await page.screenshotViewport(path.join(imgDir, frameFile));
              report.interactions.push({
                fixtureId: fx.fixtureId,
                interactionId: inter.id,
                title: inter.title,
                stateId: inter.stateId,
                viewport: vpKey,
                image: `images/${frameFile}`,
              });
            }
          }
        }

        await page.close();
      }
    }

    if (args.compareBefore && fs.existsSync(path.join(args.compareBefore, 'report.json'))) {
      const beforeReport = JSON.parse(
        fs.readFileSync(path.join(args.compareBefore, 'report.json'), 'utf8'),
      );
      const beforeDirCopy = path.join(args.out, 'before_images');
      fs.mkdirSync(beforeDirCopy, { recursive: true });

      for (const cur of report.captures) {
        const prev = (beforeReport.captures || []).find(
          (b) =>
            b.fixtureId === cur.fixtureId &&
            b.stateId === cur.stateId &&
            b.viewport === cur.viewport &&
            b.theme === cur.theme &&
            b.preset === cur.preset,
        );
        if (!prev) continue;
        const prevSrc = path.join(args.compareBefore, prev.image);
        let relBefore = null;
        if (fs.existsSync(prevSrc)) {
          const base = path.basename(prev.image);
          fs.copyFileSync(prevSrc, path.join(beforeDirCopy, base));
          relBefore = `before_images/${base}`;
        }
        report.comparisons.push({
          fixtureId: cur.fixtureId,
          stateId: cur.stateId,
          stateTitle: cur.stateTitle,
          viewport: cur.viewport,
          theme: cur.theme,
          preset: cur.preset,
          beforeImage: relBefore,
          afterImage: cur.image,
          beforeAudit: prev.audit,
          afterAudit: cur.audit,
          inventoryDiff: diffInteractionInventory(prev.inventory, cur.inventory, prev.audit),
        });
      }
    }

    summarizeAndEnforceAuditGate(report, args);
    fs.writeFileSync(path.join(args.out, 'report.json'), JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(args.out, 'index.html'), renderReportHtml(report));
    console.log(
      `[visual:capture] Done: ${report.captures.length} state captures, ${report.interactions.length} state frames, ${report.filmstrips.length} filmstrips -> ${args.out}/index.html`,
    );
  } finally {
    await browser.close();
    if (serverInfo?.server) serverInfo.server.close();
  }
}

function readFixturesFromCatalogOrThrow(catalog, filter) {
  if (!Array.isArray(catalog) || catalog.length === 0) {
    throw new Error('No fixtures registered in window.__CC_FIXTURE_CATALOG__');
  }
  if (filter === 'all') return catalog;
  const requested = filter.split(',').filter(Boolean);
  const matched = catalog.filter((f) => requested.includes(f.fixtureId));
  if (matched.length === 0) {
    throw new Error(
      `Fixture "${filter}" not found. Registered: ${catalog.map((c) => c.fixtureId).join(', ')}`,
    );
  }
  return matched;
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderReportHtml(report) {
  const compRows = report.comparisons
    .map((c) => {
      const invOk = c.inventoryDiff ? c.inventoryDiff.nonDecreasingOk : true;
      return `<section class="card">
        <header>
          <strong>${escapeHtml(c.stateTitle)} (${escapeHtml(c.stateId)})</strong>
          <span>${escapeHtml(c.viewport)} · ${escapeHtml(c.preset)}-${escapeHtml(c.theme)}</span>
          <span class="pill ${invOk ? 'ok' : 'bad'}">${invOk ? '只增不减 ✓' : `丢失交互: ${escapeHtml(c.inventoryDiff.removed.join(', '))}`}</span>
        </header>
        <div class="pair">
          <div><div class="cap">Before (溢出 ${c.beforeAudit?.horizontalOverflowCount ?? 0} · 对比度违规 ${c.beforeAudit?.contrastViolationsCount ?? 0})</div>${c.beforeImage ? `<img src="${escapeHtml(c.beforeImage)}" loading="lazy" />` : ''}</div>
          <div><div class="cap">After (溢出 ${c.afterAudit?.horizontalOverflowCount ?? 0} · 对比度违规 ${c.afterAudit?.contrastViolationsCount ?? 0})</div><img src="${escapeHtml(c.afterImage)}" loading="lazy" /></div>
        </div>
      </section>`;
    })
    .join('\n');

  const capRows = report.captures
    .map(
      (c) => `<section class="card">
        <header>
          <strong>${escapeHtml(c.fixtureId)} / ${escapeHtml(c.stateTitle)}</strong>
          <span>${escapeHtml(c.viewport)} · ${escapeHtml(c.preset)}-${escapeHtml(c.theme)}</span>
          <span class="pill ${(c.audit?.horizontalOverflowCount || 0) === 0 && (c.audit?.verticalImbalanceCount || 0) === 0 && (c.audit?.verticalTextCrushCount || 0) === 0 && (c.audit?.densityViolationsCount || 0) === 0 ? 'ok' : 'bad'}">溢出/碰撞 ${c.audit?.horizontalOverflowCount ?? 0}${c.audit?.siblingCollisionCount ? ` (跨列碰撞 ${c.audit.siblingCollisionCount})` : ''} · 竖排挤压 ${c.audit?.verticalTextCrushCount ?? 0} · 纵向失衡 ${c.audit?.verticalImbalanceCount ?? 0} · 密度违规 ${c.audit?.densityViolationsCount ?? 0} · 热区&lt;44: ${c.audit?.smallTouchTargetsCount ?? 0} · 对比度违规: ${c.audit?.contrastViolationsCount ?? 0} · 边框层深: ${c.audit?.maxBorderNestingDepth ?? 0}</span>
        </header>
        <img src="${escapeHtml(c.image)}" loading="lazy" />
      </section>`,
    )
    .join('\n');

  const interRows = report.interactions
    .map(
      (i) => `<section class="card">
        <header><strong>交互状态帧 · ${escapeHtml(i.title)}</strong><span>${escapeHtml(i.viewport)}</span></header>
        <img src="${escapeHtml(i.image)}" loading="lazy" />
      </section>`,
    )
    .join('\n');

  const filmRows = report.filmstrips
    .map(
      (f) => `<section class="card">
        <header><strong>动效胶片 · ${escapeHtml(f.title)}</strong><span>${escapeHtml(f.viewport)}</span></header>
        <div class="strip">${f.frames.map((fr) => `<figure><figcaption>${fr.timeMs}ms</figcaption><img src="${escapeHtml(fr.image)}" loading="lazy" /></figure>`).join('')}</div>
      </section>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<title>CC-AGENT Visual Craft Report</title>
<style>
  body { margin: 0; padding: 20px; font: 13px/1.5 -apple-system, BlinkMacSystemFont, sans-serif; background: #15181f; color: #f6f5f2; }
  h1, h2 { margin: 16px 0 8px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(360px, 1fr)); gap: 12px; }
  .card { background: #1b1f28; border: 1px solid rgba(255,255,255,0.1); border-radius: 8px; padding: 10px; }
  .card header { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px; margin-bottom: 8px; font-size: 12px; color: #a8a49c; }
  .card header strong { color: #f6f5f2; }
  .card img { max-width: 100%; height: auto; border-radius: 6px; border: 1px solid rgba(255,255,255,0.08); }
  .pair { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .cap { font-size: 11.5px; color: #a8a49c; margin-bottom: 4px; }
  .strip { display: grid; grid-auto-flow: column; gap: 8px; overflow-x: auto; }
  .strip figure { margin: 0; min-width: 220px; }
  .strip figcaption { font-size: 11.5px; color: #a8a49c; margin-bottom: 4px; }
  .pill { padding: 1px 6px; border-radius: 12px; font-size: 11.5px; }
  .pill.ok { background: rgba(46, 160, 67, 0.2); color: #7ee787; }
  .pill.bad { background: rgba(248, 81, 73, 0.2); color: #ff7b72; }
</style>
</head>
<body>
  <h1>CC-AGENT Visual Craft 报告 (${escapeHtml(report.createdAt)})</h1>
  ${compRows ? `<h2>Before / After 对比 (${report.comparisons.length})</h2><div>${compRows}</div>` : ''}
  ${filmRows ? `<h2>动效胶片 (${report.filmstrips.length})</h2><div>${filmRows}</div>` : ''}
  ${interRows ? `<h2>交互状态帧 (${report.interactions.length})</h2><div class="grid">${interRows}</div>` : ''}
  <h2>状态截图矩阵 (${report.captures.length})</h2>
  <div class="grid">${capRows}</div>
</body>
</html>`;
}

const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  main().catch((err) => {
    console.error('[visual:capture] FAILED:', err);
    process.exit(1);
  });
}
