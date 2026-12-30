// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const ORIGIN = 'https://app.cc-agent.test';
const CURRENT_CACHE = 'cc-agent-shell-v43';

type FetchHandler = (input: any, init?: RequestInit) => Promise<Response>;

function createWorker(handler: FetchHandler) {
  const listeners = new Map<string, Array<(event: any) => void>>();
  const cachesByName = new Map<string, Map<string, Response>>();
  const pending: Promise<unknown>[] = [];
  let skipWaitingCalls = 0;
  let claimCalls = 0;

  const normalize = (input: any): string => {
    const raw =
      typeof input === 'string'
        ? input
        : typeof input?.url === 'string'
          ? input.url
          : String(input);
    return new URL(raw, ORIGIN).href;
  };

  const getCache = (name: string): Map<string, Response> => {
    let store = cachesByName.get(name);
    if (!store) {
      store = new Map();
      cachesByName.set(name, store);
    }
    return store;
  };

  const cacheApi = {
    async open(name: string) {
      const store = getCache(name);
      return {
        async match(input: any) {
          const hit = store.get(normalize(input));
          return hit ? hit.clone() : undefined;
        },
        async put(input: any, response: Response) {
          store.set(normalize(input), response.clone());
        },
        async addAll(inputs: string[]) {
          for (const item of inputs) {
            const response = await handler(new URL(item, ORIGIN).href);
            if (!response.ok) throw new Error(`precache failed: ${item}`);
            store.set(normalize(item), response.clone());
          }
        },
      };
    },
    async match(input: any, options?: { cacheName?: string }) {
      const stores = options?.cacheName
        ? [cachesByName.get(options.cacheName)].filter(Boolean)
        : Array.from(cachesByName.values());
      for (const store of stores) {
        const hit = store!.get(normalize(input));
        if (hit) return hit.clone();
      }
      return undefined;
    },
    async keys() {
      return Array.from(cachesByName.keys());
    },
    async delete(name: string) {
      return cachesByName.delete(name);
    },
  };

  const self = {
    location: { origin: ORIGIN },
    addEventListener(type: string, fn: (event: any) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    skipWaiting: async () => {
      skipWaitingCalls += 1;
    },
    clients: {
      claim: async () => {
        claimCalls += 1;
      },
    },
  };

  const source = fs.readFileSync(path.resolve(__dirname, '../../public/sw.js'), 'utf8');
  vm.runInNewContext(
    source,
    { self, caches: cacheApi, fetch: handler, Response, Request, Headers, URL, console },
    { filename: 'public/sw.js' },
  );

  async function dispatchLifecycle(type: 'install' | 'activate') {
    for (const fn of listeners.get(type) ?? []) {
      fn({ waitUntil: (promise: Promise<unknown>) => pending.push(promise) });
    }
    await Promise.all(pending.splice(0));
  }

  async function dispatchFetch(
    requestPath: string,
    options: { mode?: string; destination?: string; headers?: HeadersInit } = {},
  ) {
    const request = {
      url: new URL(requestPath, ORIGIN).href,
      method: 'GET',
      mode: options.mode ?? 'cors',
      destination: options.destination ?? 'script',
      headers: new Headers(options.headers),
    };
    let responded: Promise<Response> | undefined;
    for (const fn of listeners.get('fetch') ?? []) {
      fn({
        request,
        respondWith: (promise: Promise<Response>) => {
          responded = promise;
        },
        waitUntil: (promise: Promise<unknown>) => pending.push(promise),
      });
    }
    if (!responded) throw new Error(`No fetch handler responded for ${requestPath}`);
    const response = await responded;
    await Promise.all(pending.splice(0));
    return response;
  }

  return {
    cachesByName,
    dispatchFetch,
    dispatchLifecycle,
    getCache,
    counts: () => ({ skipWaitingCalls, claimCalls }),
  };
}

describe('Service Worker shell cache boundaries', () => {
  it('never serves cached HTML for failed non-navigation asset requests', async () => {
    const worker = createWorker(async () => {
      throw new TypeError('offline');
    });
    worker
      .getCache(CURRENT_CACHE)
      .set(
        new URL('/', ORIGIN).href,
        new Response('<!doctype html><html><body>shell</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      );

    const nav = await worker.dispatchFetch('/', { mode: 'navigate', destination: 'document' });
    expect(nav.status).toBe(200);
    expect(nav.headers.get('content-type')).toContain('text/html');
    expect(await nav.text()).toContain('<!doctype html>');

    const script = await worker.dispatchFetch('/assets/index-abc123.js', { destination: 'script' });
    expect(script.type).toBe('error');
    expect(script.headers.get('content-type')).toBeNull();

    const stylesheet = await worker.dispatchFetch('/assets/index-def456.css', { destination: 'style' });
    expect(stylesheet.type).toBe('error');
  });

  it('caches version-matched assets for offline boot and rejects HTML masquerading as a script', async () => {
    let online = true;
    const worker = createWorker(async (input) => {
      if (!online) throw new TypeError('offline');
      const url = new URL(typeof input === 'string' ? input : input.url, ORIGIN);
      if (url.pathname === '/assets/app.js') {
        return new Response('console.log("ok")', {
          status: 200,
          headers: { 'content-type': 'application/javascript; charset=utf-8' },
        });
      }
      if (url.pathname === '/assets/portal.js') {
        return new Response('<!doctype html><html>login</html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('not found', { status: 404 });
    });

    const onlineAsset = await worker.dispatchFetch('/assets/app.js', { destination: 'script' });
    expect(await onlineAsset.text()).toContain('console.log');
    const shellCache = worker.getCache(CURRENT_CACHE);
    expect(shellCache.get(new URL('/assets/app.js', ORIGIN).href)?.headers.get('content-type')).toContain(
      'application/javascript',
    );

    online = false;
    const offlineAsset = await worker.dispatchFetch('/assets/app.js', { destination: 'script' });
    expect(await offlineAsset.text()).toContain('console.log');
    expect(offlineAsset.headers.get('content-type')).toContain('application/javascript');

    online = true;
    const htmlForScript = await worker.dispatchFetch('/assets/portal.js', { destination: 'script' });
    expect(htmlForScript.type).toBe('error');
    expect(shellCache.has(new URL('/assets/portal.js', ORIGIN).href)).toBe(false);
  });

  it('precaches Vite entry assets with the HTML shell during install so offline boot stays typed', async () => {
    let online = true;
    const worker = createWorker(async (input) => {
      if (!online) throw new TypeError('offline');
      const url = new URL(typeof input === 'string' ? input : input.url, ORIGIN);
      if (url.pathname === '/') {
        return new Response(
          '<!doctype html><html><head><link rel="stylesheet" href="/assets/index-style.css"></head>' +
            '<body><script type="module" src="/assets/index-main.js"></script></body></html>',
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (url.pathname === '/assets/index-main.js') {
        return new Response('export const boot = 1;', {
          status: 200,
          headers: { 'content-type': 'text/javascript' },
        });
      }
      if (url.pathname === '/assets/index-style.css') {
        return new Response('body{}', { status: 200, headers: { 'content-type': 'text/css' } });
      }
      return new Response('missing', { status: 404 });
    });

    await worker.dispatchLifecycle('install');
    const cache = worker.getCache(CURRENT_CACHE);
    expect(cache.get(new URL('/', ORIGIN).href)?.headers.get('content-type')).toContain('text/html');
    expect(cache.get(new URL('/assets/index-main.js', ORIGIN).href)?.headers.get('content-type')).toContain(
      'text/javascript',
    );
    expect(cache.get(new URL('/assets/index-style.css', ORIGIN).href)?.headers.get('content-type')).toContain(
      'text/css',
    );
    expect(worker.counts().skipWaitingCalls).toBe(1);

    online = false;
    const offlineHome = await worker.dispatchFetch('/', {
      mode: 'navigate',
      destination: 'document',
    });
    expect(offlineHome.headers.get('content-type')).toContain('text/html');
    expect(await offlineHome.text()).toContain('<!doctype html>');
    const offlineScript = await worker.dispatchFetch('/assets/index-main.js', {
      destination: 'script',
    });
    expect(offlineScript.headers.get('content-type')).toContain('text/javascript');
    expect(await offlineScript.text()).toContain('export const boot');
  });

  it('activate removes only older versioned shell caches and claims clients', async () => {
    const worker = createWorker(async () => new Response('ok', { status: 200 }));
    await worker.getCache('cc-agent-shell-v42').set('old', new Response('old'));
    await worker.getCache(CURRENT_CACHE).set('current', new Response('current'));
    await worker.getCache('other-app-cache').set('keep', new Response('keep'));

    await worker.dispatchLifecycle('activate');

    expect(Array.from(worker.cachesByName.keys()).sort()).toEqual(['cc-agent-shell-v43', 'other-app-cache']);
    expect(worker.counts().claimCalls).toBe(1);
  });
});
