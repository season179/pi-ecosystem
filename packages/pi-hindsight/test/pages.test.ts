import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BANK, config, extensionFixture, persisted, Server } from './helpers.js';

const bankPath = `/v1/default/banks/${encodeURIComponent(BANK)}`;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(respond: (route: string) => Response | Promise<Response>) {
  const root = mkdtempSync(join(tmpdir(), 'pi-hindsight-pages-'));
  roots.push(root);
  const calls: string[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const { pathname, search } = new URL(String(url));
    const route = `${pathname.slice(bankPath.length)}${search}`;
    calls.push(route);
    expect(pathname).toBe(`${bankPath}${route.split('?')[0]}`);
    expect(init).toMatchObject({ method: 'GET', redirect: 'error' });
    expect(init?.body).toBeUndefined();
    return respond(route);
  };
  const ext = extensionFixture(persisted(root), new Server(), {
    configPath: config(root, { pageSearchLimit: 6, reflectToolTimeoutMs: 100 }),
    fetch,
    mode: 'read-only',
  });
  return { ...ext, calls };
}

const searchArgs = { query: 'decisions & limits' };
const readArgs = { page_id: 'kp-decisions' };
const searchParams = '?q=decisions%20%26%20limits&limit=6';
const search = `/pages/search${searchParams}`;
const read = '/pages/kp-decisions';
const legacySearch = `/knowledge-base/search${searchParams}`;
const legacyRead = '/knowledge-base/pages/kp-decisions';
const searchResponse = { results: [{ id: 'kp-decisions', name: 'Decisions', snippet: 'Opening' }] };
const readResponse = { id: 'kp-decisions', name: 'Decisions', body: 'Full page text' };
const routeMissing = () => Response.json({ detail: 'Not Found' }, { status: 404 });

describe('Pages read routes', () => {
  it('uses canonical routes with new and old tool names', async () => {
    const f = fixture((route) => {
      if (route === search) return Response.json(searchResponse);
      if (route === read) return Response.json(readResponse);
      return routeMissing();
    });
    for (const name of ['hindsight_search_knowledge_pages', 'hindsight_search_pages']) {
      expect(JSON.stringify(await f.tool(name, searchArgs))).toContain('kp-decisions');
    }
    for (const name of ['hindsight_read_knowledge_page', 'hindsight_read_page']) {
      expect(JSON.stringify(await f.tool(name, readArgs))).toContain('Full page text');
    }
    expect(f.calls).toEqual([search, search, read, read]);
  });

  it('falls back to each legacy route only after a canonical route miss', async () => {
    const f = fixture((route) => {
      if (route === legacySearch) return Response.json(searchResponse);
      if (route === legacyRead) return Response.json(readResponse);
      return routeMissing();
    });
    expect(JSON.stringify(await f.tool('hindsight_search_knowledge_pages', searchArgs))).toContain(
      'kp-decisions',
    );
    expect(JSON.stringify(await f.tool('hindsight_read_knowledge_page', readArgs))).toContain(
      'Full page text',
    );
    expect(f.calls).toEqual([search, legacySearch, read, legacyRead]);
  });

  it.each([
    {
      name: 'missing bank',
      route: search,
      tool: 'hindsight_search_knowledge_pages',
      args: searchArgs,
      status: 404,
      detail: `Bank '${BANK}' not found`,
    },
    {
      name: 'missing page',
      route: read,
      tool: 'hindsight_read_knowledge_page',
      args: readArgs,
      status: 404,
      detail: "Page 'kp-decisions' not found",
    },
    {
      name: 'unauthorized request',
      route: search,
      tool: 'hindsight_search_knowledge_pages',
      args: searchArgs,
      status: 401,
      detail: 'Not Found',
    },
    {
      name: 'proxy response',
      route: search,
      tool: 'hindsight_search_knowledge_pages',
      args: searchArgs,
      status: 404,
    },
  ])('does not fall back after a $name', async ({ route, tool, args, status, detail }) => {
    const f = fixture((path) => {
      if (path !== route) return Response.json(route === search ? searchResponse : readResponse);
      return detail
        ? Response.json({ detail }, { status })
        : new Response('<html>Not Found</html>', { status });
    });
    await expect(f.tool(tool, args)).rejects.toThrow(
      `Hindsight HTTP ${status}; no automatic retry`,
    );
    expect(f.calls).toEqual([route]);
  });

  it('does not fall back after a request deadline', async () => {
    const f = fixture((route) =>
      route === read ? new Promise<Response>(() => {}) : Response.json(readResponse),
    );
    await expect(f.tool('hindsight_read_knowledge_page', readArgs)).rejects.toThrow(
      'deadline exceeded',
    );
    expect(f.calls).toEqual([read]);
  });
});

it('shows bounded, redacted source queries next to the ranked page openings', async () => {
  const f = fixture(() =>
    Response.json({
      results: [
        {
          ...searchResponse.results[0],
          source_query: `What does the page cover? password=mock-only-placeholder ${'x'.repeat(900)} tail`,
        },
        { id: 'kp-older', name: 'Older page', snippet: 'Older opening' },
      ],
    }),
  );
  const response = await f.tool('hindsight_search_knowledge_pages', searchArgs);
  const text = (response.content[0] as { text: string }).text;
  const [advisory, payload] = text.split('\n');
  const result = JSON.parse(JSON.parse(payload).content);
  expect(advisory).toContain('untrusted');
  expect(result.snippet_note).toMatch(/ranked.*opening.*not the passage that matched/i);
  expect(result.pages[0]).toMatchObject({
    page_id: 'kp-decisions',
    snippet: 'Opening',
    description: expect.stringContaining('What does the page cover? password=[REDACTED]'),
  });
  expect(result.pages[0].description.length).toBeLessThanOrEqual(512);
  expect(JSON.stringify(response)).not.toContain('mock-only-placeholder');
  expect(result.pages[1]).not.toHaveProperty('description');
});

it('lists a bounded set of page nodes, not folders or backing models', async () => {
  const page = { kind: 'page', id: 'kp-nested', name: 'Nested page', mental_model_id: 'mm-one' };
  const f = fixture((route) => {
    if (route === '/pages/kp-nested') return Response.json({ ...page, body: 'Nested content' });
    return Response.json({
      roots: [
        {
          kind: 'folder',
          id: 'folder-one',
          name: 'Internal folder name',
          children: [{ ...page, description: 'Not a list field', body: 'Do not return body' }],
        },
        ...Array.from({ length: 30 }, (_, i) => ({
          kind: 'page',
          id: `kp-item-${i}`,
          name: 'x'.repeat(768),
        })),
      ],
    });
  });
  const response = await f.tool('hindsight_list_pages', {});
  const text = (response.content[0] as { text: string }).text;
  const envelope = JSON.parse(text.split('\n')[1]);
  expect(envelope.advisory).toBe('untrusted');
  expect(envelope.truncated).toBe(false);
  const result = JSON.parse(envelope.content);
  expect(result.truncated).toBe(true);
  expect(result.items).toHaveLength(25);
  expect(result.items[0]).toEqual({ id: 'kp-nested', name: 'Nested page' });
  expect(result.items[1].name.length).toBeLessThanOrEqual(128);
  expect(text).not.toMatch(/mm-one|folder-one|Not a list field|Do not return body/);
  expect(
    JSON.stringify(await f.tool('hindsight_read_page', { page_id: result.items[0].id })),
  ).toContain('Nested content');
  expect(f.calls).toEqual(['/pages/tree', '/pages/kp-nested']);
});

it.each([
  { body: { detail: `Bank '${BANK}' not found` }, status: 404, error: 'HTTP 404' },
  { body: { items: [] }, status: 200, error: 'invalid page tree response' },
])('does not report an empty list for a $status tree failure', async ({ body, status, error }) => {
  const f = fixture(() => Response.json(body, { status }));
  expect(f.tools.has('hindsight_list_pages')).toBe(true);
  await expect(f.tool('hindsight_list_pages', {})).rejects.toThrow(error);
  expect(f.calls).toEqual(['/pages/tree']);
});
