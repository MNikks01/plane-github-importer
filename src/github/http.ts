import { RateLimitedError, RemoteError } from '../errors.js';
import { githubRemaining, remoteRequests } from '../obs/metrics.js';
import { withSpan } from '../obs/tracing.js';
import type { GhComment, GhIssue, GhLabel, GitHubClient, ListOptions, Page } from './types.js';

export interface GitHubHttpOptions {
  baseUrl: string;
  token?: string;
  /** Defer instead of spending the last requests of the hourly quota. */
  minRemaining: number;
  /** Waits up to this long are slept through; longer ones defer the job. */
  maxInlineWaitMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Live GitHub REST client (read-only).
 *
 * Rate limits, per docs.github.com "Rate limits for the REST API":
 * - primary: x-ratelimit-remaining / x-ratelimit-reset (epoch seconds). At 0, GitHub answers 403 or 429.
 * - secondary: 403 or 429 with retry-after (seconds). Wait at least that long.
 * - conditional requests: If-None-Match with a stored ETag; a 304 does not count against the quota
 *   when the request is authorized.
 * The client never spends the last `minRemaining` requests: it throws RateLimitedError and the job is parked.
 */
export class HttpGitHubClient implements GitHubClient {
  private blockedUntil = 0;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly opts: GitHubHttpOptions) {
    this.fetchFn = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  private async waitOrDefer(until: number, reason: string): Promise<void> {
    const wait = until - this.now();
    if (wait <= 0) return;
    if (wait > (this.opts.maxInlineWaitMs ?? 10_000)) throw new RateLimitedError('github', until, reason);
    await sleep(wait);
  }

  private async get<T>(op: string, path: string, etag?: string): Promise<{ body: T | null; etag: string | null; hasNext: boolean; status: number }> {
    return withSpan(`github.${op}`, { 'url.path': path.split('?')[0]! }, async () => {
      await this.waitOrDefer(this.blockedUntil, 'quota floor');
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github.full+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'plane-github-importer',
      };
      if (this.opts.token) headers.Authorization = `Bearer ${this.opts.token}`;
      if (etag) headers['If-None-Match'] = etag;
      let res: Response;
      try {
        res = await this.fetchFn(`${this.opts.baseUrl}${path}`, { headers, signal: AbortSignal.timeout(20_000) });
      } catch (err) {
        remoteRequests.inc({ api: 'github', op, result: 'network' });
        throw new RemoteError(`network error: ${(err as Error).message}`, 'github', 0, op);
      }
      remoteRequests.inc({ api: 'github', op, result: String(res.status) });
      const remaining = res.headers.get('x-ratelimit-remaining');
      const reset = Number(res.headers.get('x-ratelimit-reset') ?? 0) * 1000;
      if (remaining !== null) {
        githubRemaining.set(Number(remaining));
        if (Number(remaining) <= this.opts.minRemaining && reset > this.now()) this.blockedUntil = reset;
      }
      if (res.status === 403 || res.status === 429) {
        const retryAfter = res.headers.get('retry-after');
        if (retryAfter) throw new RateLimitedError('github', this.now() + Number(retryAfter) * 1000, 'secondary limit');
        if (remaining === '0') throw new RateLimitedError('github', reset || this.now() + 60_000, 'primary limit');
        // GitHub's advice for a secondary limit without headers: wait at least a minute.
        if (res.status === 429) throw new RateLimitedError('github', this.now() + 60_000, 'secondary limit');
      }
      if (res.status === 304) return { body: null, etag: etag ?? null, hasNext: false, status: 304 };
      if (!res.ok) throw new RemoteError(`GET ${path.split('?')[0]} -> ${res.status}`, 'github', res.status, op, await res.text().catch(() => ''));
      return { body: (await res.json()) as T, etag: res.headers.get('etag'), hasNext: /rel="next"/.test(res.headers.get('link') ?? ''), status: res.status };
    });
  }

  private async list<T>(op: string, path: string, query: Record<string, string>, opts: ListOptions): Promise<Page<T>> {
    const q = new URLSearchParams({ per_page: '100', page: String(opts.page), ...query });
    if (opts.since) q.set('since', opts.since);
    const r = await this.get<T[]>(op, `${path}?${q}`, opts.etag);
    if (r.status === 304) return { items: [], hasNext: false, etag: r.etag, notModified: true };
    return { items: r.body ?? [], hasNext: r.hasNext, etag: r.etag, notModified: false };
  }

  async getRepo(repo: string) {
    const r = await this.get<{ full_name: string; private: boolean; has_issues: boolean }>('getRepo', `/repos/${repo}`);
    return { fullName: r.body!.full_name, private: r.body!.private, hasIssues: r.body!.has_issues };
  }

  listLabels(repo: string, opts: ListOptions): Promise<Page<GhLabel>> {
    return this.list('listLabels', `/repos/${repo}/labels`, {}, opts);
  }

  listIssues(repo: string, opts: ListOptions): Promise<Page<GhIssue>> {
    return this.list('listIssues', `/repos/${repo}/issues`, { state: opts.state ?? 'all', sort: 'created', direction: 'asc' }, opts);
  }

  listComments(repo: string, opts: ListOptions): Promise<Page<GhComment>> {
    return this.list('listComments', `/repos/${repo}/issues/comments`, { sort: 'created', direction: 'asc' }, opts);
  }
}
