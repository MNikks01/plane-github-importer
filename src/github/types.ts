/** The slices of GitHub REST v3 objects the importer reads (Accept: application/vnd.github.full+json). */
export interface GhLabel { id: number; name: string; color: string; description: string | null }

export interface GhIssue {
  id: number;
  number: number;
  title: string;
  /** GitHub-rendered, GitHub-sanitized HTML of the Markdown body. */
  body_html?: string | null;
  state: 'open' | 'closed';
  state_reason?: 'completed' | 'not_planned' | 'reopened' | 'duplicate' | null;
  user: { login: string } | null;
  assignees?: { login: string }[];
  labels: ({ name: string } | string)[];
  html_url: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  /** Present on pull requests, which the issues endpoint also returns. */
  pull_request?: unknown;
}

export interface GhComment {
  id: number;
  /** .../issues/12#issuecomment-1 for issues, .../pull/12#issuecomment-1 for pull requests. */
  html_url: string;
  issue_url: string;
  body_html?: string | null;
  user: { login: string } | null;
  created_at: string;
  updated_at: string;
}

export interface Page<T> {
  items: T[];
  hasNext: boolean;
  etag: string | null;
  /** The page matched the stored ETag (HTTP 304); `items` is empty and the request was free. */
  notModified: boolean;
}

export interface ListOptions {
  page: number;
  etag?: string;
  /** ISO time; only items updated at or after it (issues and comments). */
  since?: string;
  /** Issues only. */
  state?: 'all' | 'open';
}

/** Read-only GitHub access. Sorted by creation time, ascending, so page N is stable while the repo grows. */
export interface GitHubClient {
  getRepo(repo: string): Promise<{ fullName: string; private: boolean; hasIssues: boolean }>;
  listLabels(repo: string, opts: ListOptions): Promise<Page<GhLabel>>;
  listIssues(repo: string, opts: ListOptions): Promise<Page<GhIssue>>;
  /** Repository-wide issue comments (one request per 100 comments, not one per issue). */
  listComments(repo: string, opts: ListOptions): Promise<Page<GhComment>>;
}

export const issueNumberOf = (c: GhComment): number => Number(c.issue_url.slice(c.issue_url.lastIndexOf('/') + 1));
export const isPullRequestComment = (c: GhComment): boolean => /\/pull\/\d+#/.test(c.html_url);
