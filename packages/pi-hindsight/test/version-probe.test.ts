import { describe, expect, it } from 'vitest';
import { HindsightClient } from '../src/upstream/client.js';

const currentVersion = () => Response.json({ api_version: '0.10.1' });

function probe(respond: (path: string) => Response) {
  const calls: Array<{ path: string; method?: string; redirect?: RequestRedirect }> = [];
  const client = new HindsightClient({
    apiUrl: 'https://hindsight.invalid/',
    bank: 'test',
    observationScopes: 'shared',
    guard: () => {},
    signal: new AbortController().signal,
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      calls.push({ path, method: init?.method, redirect: init?.redirect });
      return respond(path);
    },
  });
  return { client, calls };
}

const versioned = { path: '/v1/version', method: 'GET', redirect: 'error' };
const legacy = { ...versioned, path: '/version' };

describe('server version probe', () => {
  it('supports a versioned-only ingress', async () => {
    const { client, calls } = probe((path) =>
      path === '/v1/version' ? currentVersion() : new Response(null, { status: 404 }),
    );

    await expect(client.supportsIdempotentRetain()).resolves.toBe(true);
    expect(calls).toEqual([versioned]);
  });

  it('falls back only after a route-not-found response', async () => {
    const { client, calls } = probe((path) =>
      path === '/v1/version'
        ? Response.json({ detail: 'Not Found' }, { status: 404 })
        : currentVersion(),
    );

    await expect(client.supportsIdempotentRetain()).resolves.toBe(true);
    expect(calls).toEqual([versioned, legacy]);
  });

  it('rejects an array version without a legacy probe', async () => {
    const { client, calls } = probe(() => Response.json({ api_version: ['1.3.0'] }));

    await expect(client.supportsIdempotentRetain()).resolves.toBe(false);
    expect(calls).toEqual([versioned]);
  });

  it.each([
    ['an opaque 404', () => new Response('<h1>Not Found</h1>', { status: 404 })],
    ['an auth error', () => new Response(null, { status: 401 })],
    ['a server error', () => new Response(null, { status: 503 })],
    ['a redirect', () => Response.redirect('https://other.invalid/version', 307)],
    ['invalid version JSON', () => new Response('<html>')],
  ])('does not fall back on %s', async (_case, respond) => {
    const { client, calls } = probe((path) =>
      path === '/v1/version' ? respond() : currentVersion(),
    );

    await expect(client.supportsIdempotentRetain()).rejects.toThrow('Hindsight ');
    expect(calls).toEqual([versioned]);
  });
});
