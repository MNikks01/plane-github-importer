import { createHash } from 'node:crypto';
import type { Db } from '../db/index.js';
import { RateLimitedError, RemoteError } from '../errors.js';
import { remoteRequests } from '../obs/metrics.js';
import { escapeHtml } from '../importer/render.js';
import type { GhComment, GhIssue, GhLabel, GitHubClient, ListOptions, Page } from './types.js';

export interface GitHubFaults {
  /** Probability that a request fails with a 502. */
  rate?: number;
  /** Simulated quota: after this many requests in a window, throw a rate limit until the window ends. */
  quota?: { requests: number; windowMs: number };
  random?: () => number;
}

const toHtml = (body: string | null) => (body ? body.split(/\n{2,}/).map((p) => `<p>${escapeHtml(p)}</p>`).join('') : null);

/** A fake GitHub repository in Postgres, with the same paging, ETag and failure behaviour as the API. */
export class SandboxGitHubClient implements GitHubClient {
  private used = 0;
  private windowStart = Date.now();

  constructor(private readonly db: Db, private readonly faults: GitHubFaults = {}, private readonly perPage = 100) {}

  private gate(op: string): void {
    const q = this.faults.quota;
    if (q) {
      if (Date.now() - this.windowStart >= q.windowMs) { this.windowStart = Date.now(); this.used = 0; }
      if (++this.used > q.requests) throw new RateLimitedError('github', this.windowStart + q.windowMs, 'sandbox quota');
    }
    if ((this.faults.random ?? Math.random)() < (this.faults.rate ?? 0)) {
      remoteRequests.inc({ api: 'github', op, result: '502' });
      throw new RemoteError(`sandbox: injected 502 on ${op}`, 'github', 502, op);
    }
    remoteRequests.inc({ api: 'github', op, result: '200' });
  }

  private page<T>(rows: T[], opts: ListOptions): Page<T> {
    const hasNext = rows.length > this.perPage;
    const items = rows.slice(0, this.perPage);
    const etag = `"${createHash('sha1').update(JSON.stringify(items)).digest('hex')}"`;
    if (opts.etag === etag) return { items: [], hasNext: false, etag, notModified: true };
    return { items, hasNext, etag, notModified: false };
  }

  async getRepo(repo: string) {
    this.gate('getRepo');
    const { rows } = await this.db.query('SELECT 1 FROM sbx_gh_issues WHERE repo=$1 UNION ALL SELECT 1 FROM sbx_gh_labels WHERE repo=$1 LIMIT 1', [repo]);
    if (!rows.length) throw new RemoteError(`GET /repos/${repo} -> 404`, 'github', 404, 'getRepo');
    return { fullName: repo, private: false, hasIssues: true };
  }

  async listLabels(repo: string, opts: ListOptions): Promise<Page<GhLabel>> {
    this.gate('listLabels');
    const { rows } = await this.db.query<GhLabel>('SELECT id::int AS id, name, color, description FROM sbx_gh_labels WHERE repo=$1 ORDER BY id LIMIT $2 OFFSET $3',
      [repo, this.perPage + 1, (opts.page - 1) * this.perPage]);
    return this.page(rows, opts);
  }

  async listIssues(repo: string, opts: ListOptions): Promise<Page<GhIssue>> {
    this.gate('listIssues');
    const { rows } = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM sbx_gh_issues WHERE repo=$1 AND ($2 = 'all' OR state = 'open') AND ($3::timestamptz IS NULL OR updated_at >= $3)
       ORDER BY created_at, number LIMIT $4 OFFSET $5`,
      [repo, opts.state ?? 'all', opts.since ?? null, this.perPage + 1, (opts.page - 1) * this.perPage]);
    const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
    return this.page(rows.map((r): GhIssue => ({
      id: Number(r.id), number: Number(r.number), title: String(r.title), body_html: toHtml(r.body as string | null),
      state: r.state as 'open' | 'closed', state_reason: (r.state_reason as GhIssue['state_reason']) ?? null,
      user: { login: String(r.user_login) }, assignees: (r.assignees as string[]).map((login) => ({ login })), labels: (r.labels as string[]).map((name) => ({ name })),
      html_url: `https://github.com/${repo}/${r.is_pr ? 'pull' : 'issues'}/${r.number}`,
      created_at: iso(r.created_at)!, updated_at: iso(r.updated_at)!, closed_at: iso(r.closed_at),
      ...(r.is_pr ? { pull_request: { url: `https://api.github.com/repos/${repo}/pulls/${r.number}` } } : {}),
    })), opts);
  }

  async listComments(repo: string, opts: ListOptions): Promise<Page<GhComment>> {
    this.gate('listComments');
    const { rows } = await this.db.query<Record<string, unknown>>(
      `SELECT c.*, i.is_pr FROM sbx_gh_comments c JOIN sbx_gh_issues i ON i.repo=c.repo AND i.number=c.issue_number
       WHERE c.repo=$1 AND ($2::timestamptz IS NULL OR c.updated_at >= $2) ORDER BY c.created_at, c.id LIMIT $3 OFFSET $4`,
      [repo, opts.since ?? null, this.perPage + 1, (opts.page - 1) * this.perPage]);
    return this.page(rows.map((r): GhComment => ({
      id: Number(r.id),
      html_url: `https://github.com/${repo}/${r.is_pr ? 'pull' : 'issues'}/${r.issue_number}#issuecomment-${r.id}`,
      issue_url: `https://api.github.com/repos/${repo}/issues/${r.issue_number}`,
      body_html: toHtml(r.body as string), user: { login: String(r.user_login) },
      created_at: new Date(r.created_at as string).toISOString(), updated_at: new Date(r.updated_at as string).toISOString(),
    })), opts);
  }
}
