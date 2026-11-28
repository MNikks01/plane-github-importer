import { describe, expect, it } from 'vitest';
import { RateLimitedError, RemoteError } from '../src/errors.js';
import { HttpGitHubClient } from '../src/github/http.js';
import { HttpPlaneClient } from '../src/plane/http.js';

type Call = { url: string; init: RequestInit };
function fakeFetch(responses: (Response | (() => Response))[]) {
  const calls: Call[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (!r) throw new Error('no more responses');
    return typeof r === 'function' ? r() : r;
  }) as unknown as typeof fetch;
  return { fn, calls };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(status === 304 ? null : JSON.stringify(body), { status, headers });
const NOW = 1_700_000_000_000;

describe('GitHub client', () => {
  const gh = (responses: (Response | (() => Response))[], minRemaining = 10) => {
    const f = fakeFetch(responses);
    return { c: new HttpGitHubClient({ baseUrl: 'https://gh.test', token: 't0k', minRemaining, fetch: f.fn, now: () => NOW, maxInlineWaitMs: 0 }), calls: f.calls };
  };

  it('asks for rendered HTML, sends the ETag, sorts by creation and follows Link', async () => {
    const { c, calls } = gh([json([{ id: 1 }], 200, { etag: '"abc"', link: '<https://gh.test/x?page=2>; rel="next"', 'x-ratelimit-remaining': '4000', 'x-ratelimit-reset': String(NOW / 1000 + 3600) })]);
    const page = await c.listIssues('o/r', { page: 1, etag: '"old"', state: 'all' });
    expect(page).toMatchObject({ hasNext: true, etag: '"abc"', notModified: false });
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(h.Accept).toBe('application/vnd.github.full+json');
    expect(h['If-None-Match']).toBe('"old"');
    expect(h.Authorization).toBe('Bearer t0k');
    expect(calls[0]!.url).toContain('/repos/o/r/issues?per_page=100&page=1&state=all&sort=created&direction=asc');
  });

  it('treats 304 as an unchanged page', async () => {
    const { c } = gh([json(null, 304)]);
    expect(await c.listComments('o/r', { page: 3, etag: '"e"' })).toEqual({ items: [], hasNext: false, etag: '"e"', notModified: true });
  });

  it('defers on a secondary limit (retry-after) and on an exhausted primary limit', async () => {
    const { c } = gh([json({}, 403, { 'retry-after': '90' }), json({}, 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW / 1000 + 600) })]);
    await expect(c.listLabels('o/r', { page: 1 })).rejects.toMatchObject({ name: 'RateLimitedError', resetAt: NOW + 90_000 });
    await expect(c.listLabels('o/r', { page: 1 })).rejects.toMatchObject({ name: 'RateLimitedError', resetAt: NOW + 600_000 });
  });

  it('stops before spending the last requests of the quota', async () => {
    const { c, calls } = gh([json([], 200, { 'x-ratelimit-remaining': '5', 'x-ratelimit-reset': String(NOW / 1000 + 1200) })], 10);
    await c.listLabels('o/r', { page: 1 });
    await expect(c.listLabels('o/r', { page: 2 })).rejects.toBeInstanceOf(RateLimitedError);
    expect(calls).toHaveLength(1);
  });

  it('maps 404 to a non-retryable error and 5xx to a retryable one', async () => {
    const { c } = gh([json({}, 404), json({}, 502)]);
    await expect(c.getRepo('o/r')).rejects.toMatchObject({ status: 404, retryable: false });
    await expect(c.getRepo('o/r')).rejects.toMatchObject({ status: 502, retryable: true });
  });
});

describe('Plane client', () => {
  const plane = (responses: (Response | (() => Response))[]) => {
    const f = fakeFetch(responses);
    return { c: new HttpPlaneClient({ baseUrl: 'https://plane.test', apiKey: 'plane_api_x', rpm: 60_000, fetch: f.fn, now: () => NOW, maxInlineWaitMs: 0 }), calls: f.calls };
  };

  it('authenticates with X-API-Key and follows next_cursor', async () => {
    const { c, calls } = plane([
      json({ results: [{ id: 's1' }], next_cursor: 'c2', next_page_results: true }),
      json({ results: [{ id: 's2' }], next_cursor: null, next_page_results: false }),
    ]);
    expect((await c.listStates('ws', 'p')).map((s) => s.id)).toEqual(['s1', 's2']);
    expect((calls[0]!.init.headers as Record<string, string>)['X-API-Key']).toBe('plane_api_x');
    expect(calls[0]!.url).toBe('https://plane.test/api/v1/workspaces/ws/projects/p/states/?per_page=100');
    expect(calls[1]!.url).toContain('cursor=c2');
  });

  it('accepts a bare array (members) as a single page', async () => {
    const { c } = plane([json([{ id: 'm1', email: null, display_name: 'a' }])]);
    expect(await c.listMembers('ws')).toHaveLength(1);
  });

  it('defers on 429 and once the window is used up', async () => {
    const { c } = plane([json({}, 429, { 'x-ratelimit-reset': String(NOW / 1000 + 30) })]);
    await expect(c.listLabels('ws', 'p')).rejects.toMatchObject({ name: 'RateLimitedError', api: 'plane', resetAt: NOW + 30_000 });
    const p2 = plane([json({ id: 'w1' }, 201, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW / 1000 + 40) })]);
    await p2.c.createWorkItem('ws', 'p', { name: 'n', description_html: '', labels: [], assignees: [], external_id: '1', external_source: 'github' });
    await expect(p2.c.listLabels('ws', 'p')).rejects.toBeInstanceOf(RateLimitedError);
  });

  it('surfaces a 409 body so the importer can adopt the existing item', async () => {
    const { c } = plane([json({ error: 'exists', id: 'w9' }, 409)]);
    const err = await c.createWorkItem('ws', 'p', { name: 'n', description_html: '', labels: [], assignees: [], external_id: '1', external_source: 'github' }).catch((e) => e);
    expect(err).toBeInstanceOf(RemoteError);
    expect(err).toMatchObject({ status: 409, body: { id: 'w9' } });
  });

  it('finds a work item by external id from an object or a filtered page', async () => {
    const a = plane([json({ id: 'w1', external_id: '77' })]);
    expect(await a.c.findWorkItem('ws', 'p', 'github', '77')).toBe('w1');
    const b = plane([json({ results: [{ id: 'w2', external_id: '78', external_source: 'github' }], next_page_results: false })]);
    expect(await b.c.findWorkItem('ws', 'p', 'github', '78')).toBe('w2');
    const none = plane([json({ results: [], next_page_results: false })]);
    expect(await none.c.findWorkItem('ws', 'p', 'github', '79')).toBeNull();
  });
});
