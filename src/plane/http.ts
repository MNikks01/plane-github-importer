import { RateLimitedError, RemoteError } from '../errors.js';
import { remoteRequests } from '../obs/metrics.js';
import { withSpan } from '../obs/tracing.js';
import type { CommentInput, PlaneClient, PlaneLabel, PlaneMember, PlaneState, WorkItemInput } from './types.js';

export interface PlaneHttpOptions { baseUrl: string; apiKey: string; rpm: number; maxInlineWaitMs?: number; fetch?: typeof fetch; now?: () => number }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Spaces requests evenly so a burst never trips Plane's per-minute limit. */
class Pacer {
  private next = 0;
  constructor(private readonly intervalMs: number, private readonly now: () => number) {}
  async take(): Promise<void> {
    const t = this.now();
    const at = Math.max(t, this.next);
    this.next = at + this.intervalMs;
    if (at > t) await sleep(at - t);
  }
}

/**
 * Live Plane REST client.
 *
 * From the public docs (developers.plane.so, read 2026-11-28): base /api/v1, X-API-Key header,
 * 60 requests/minute per key with X-RateLimit-Remaining and X-RateLimit-Reset (epoch seconds),
 * cursor pagination (per_page<=100, cursor, next_cursor, next_page_results, results), work items at
 * /projects/{id}/work-items/ with external_id, external_source and created_by, and comments at
 * /work-items/{id}/comments/ with comment_html, external_id and external_source.
 *
 * Not confirmed against Plane Cloud (taken from the docs' v2 pages and Plane's source, so treat as
 * assumptions until tested with a real key): a 409 carrying the existing id on a duplicate external
 * id, the ?external_id=&external_source= lookup, and the /links/ path. The importer does not depend
 * on any of them for correctness: its own id map prevents duplicates, and these only shorten crash
 * recovery (findWorkItem falls back to scanning the project).
 */
export class HttpPlaneClient implements PlaneClient {
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly pacer: Pacer;
  private blockedUntil = 0;

  constructor(private readonly opts: PlaneHttpOptions) {
    this.fetchFn = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
    this.pacer = new Pacer(60_000 / opts.rpm, this.now);
  }

  private async request<T>(op: string, method: string, path: string, body?: unknown): Promise<T> {
    return withSpan(`plane.${op}`, { 'http.request.method': method, 'url.path': path.split('?')[0]! }, async () => {
      const wait = this.blockedUntil - this.now();
      if (wait > 0) {
        if (wait > (this.opts.maxInlineWaitMs ?? 10_000)) throw new RateLimitedError('plane', this.blockedUntil, 'window exhausted');
        await sleep(wait);
      }
      await this.pacer.take();
      let res: Response;
      try {
        res = await this.fetchFn(`${this.opts.baseUrl}/api/v1${path}`, {
          method,
          headers: { 'X-API-Key': this.opts.apiKey, Accept: 'application/json', 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(20_000),
        });
      } catch (err) {
        remoteRequests.inc({ api: 'plane', op, result: 'network' });
        throw new RemoteError(`network error: ${(err as Error).message}`, 'plane', 0, op);
      }
      remoteRequests.inc({ api: 'plane', op, result: String(res.status) });
      const reset = Number(res.headers.get('x-ratelimit-reset') ?? 0) * 1000;
      if (res.headers.get('x-ratelimit-remaining') === '0' && reset > this.now()) this.blockedUntil = reset;
      if (res.status === 429) throw new RateLimitedError('plane', reset > this.now() ? reset : this.now() + 60_000, '429');
      const text = await res.text();
      const parsed = text ? safeJson(text) : null;
      if (!res.ok) throw new RemoteError(`${method} ${path.split('?')[0]} -> ${res.status}`, 'plane', res.status, op, parsed ?? text.slice(0, 500));
      return parsed as T;
    });
  }

  /** Follows next_cursor. Some endpoints (members) return a bare array instead of a page. */
  private async all<T>(op: string, path: string): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 1000; i++) {
      const sep = path.includes('?') ? '&' : '?';
      const body = await this.request<T[] | { results: T[]; next_cursor?: string; next_page_results?: boolean }>(op, 'GET', `${path}${sep}per_page=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      if (Array.isArray(body)) return body;
      out.push(...(body?.results ?? []));
      if (!body?.next_page_results || !body.next_cursor) return out;
      cursor = body.next_cursor;
    }
    return out;
  }

  private p(ws: string, project?: string) {
    const base = `/workspaces/${encodeURIComponent(ws)}`;
    return project ? `${base}/projects/${encodeURIComponent(project)}` : base;
  }

  listStates(ws: string, project: string) { return this.all<PlaneState>('listStates', `${this.p(ws, project)}/states/`); }
  listLabels(ws: string, project: string) { return this.all<PlaneLabel>('listLabels', `${this.p(ws, project)}/labels/`); }
  listMembers(ws: string) { return this.all<PlaneMember>('listMembers', `${this.p(ws)}/members/`); }

  async createLabel(ws: string, project: string, input: { name: string; color: string; external_id: string; external_source: string }) {
    return (await this.request<{ id: string }>('createLabel', 'POST', `${this.p(ws, project)}/labels/`, input)).id;
  }

  async findWorkItem(ws: string, project: string, source: string, externalId: string): Promise<string | null> {
    const q = new URLSearchParams({ external_id: externalId, external_source: source });
    try {
      const body = await this.request<{ id?: string; external_id?: string; results?: { id: string; external_id?: string; external_source?: string }[] }>(
        'findWorkItem', 'GET', `${this.p(ws, project)}/work-items/?${q}`);
      if (body?.id && body.external_id === externalId) return body.id;
      const hit = body?.results?.find((w) => w.external_id === externalId && w.external_source === source);
      if (hit) return hit.id;
      if (body?.results && !hit && body.results.length < 100) return null;
    } catch (err) {
      if (!(err instanceof RemoteError && err.status === 404)) throw err;
      return null;
    }
    // The filter was ignored: scan the project. Only reached while recovering from a crash.
    const items = await this.all<{ id: string; external_id?: string; external_source?: string }>('scanWorkItems', `${this.p(ws, project)}/work-items/?fields=id,external_id,external_source`);
    return items.find((w) => w.external_id === externalId && w.external_source === source)?.id ?? null;
  }

  async createWorkItem(ws: string, project: string, input: WorkItemInput) {
    return (await this.request<{ id: string }>('createWorkItem', 'POST', `${this.p(ws, project)}/work-items/`, input)).id;
  }

  async updateWorkItem(ws: string, project: string, id: string, patch: Partial<WorkItemInput>) {
    await this.request('updateWorkItem', 'PATCH', `${this.p(ws, project)}/work-items/${encodeURIComponent(id)}/`, patch);
  }

  async findComment(ws: string, project: string, workItemId: string, source: string, externalId: string) {
    const items = await this.all<{ id: string; external_id?: string; external_source?: string }>('listComments', `${this.p(ws, project)}/work-items/${encodeURIComponent(workItemId)}/comments/`);
    return items.find((c) => c.external_id === externalId && c.external_source === source)?.id ?? null;
  }

  async createComment(ws: string, project: string, workItemId: string, input: CommentInput) {
    return (await this.request<{ id: string }>('createComment', 'POST', `${this.p(ws, project)}/work-items/${encodeURIComponent(workItemId)}/comments/`, input)).id;
  }

  async updateComment(ws: string, project: string, workItemId: string, commentId: string, patch: Partial<CommentInput>) {
    await this.request('updateComment', 'PATCH', `${this.p(ws, project)}/work-items/${encodeURIComponent(workItemId)}/comments/${encodeURIComponent(commentId)}/`, patch);
  }

  async findLink(ws: string, project: string, workItemId: string, url: string) {
    const items = await this.all<{ id: string; url: string }>('listLinks', `${this.p(ws, project)}/work-items/${encodeURIComponent(workItemId)}/links/`);
    return items.find((l) => l.url === url)?.id ?? null;
  }

  async createLink(ws: string, project: string, workItemId: string, input: { url: string; title: string }) {
    return (await this.request<{ id: string }>('createLink', 'POST', `${this.p(ws, project)}/work-items/${encodeURIComponent(workItemId)}/links/`, input)).id;
  }
}

function safeJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}
