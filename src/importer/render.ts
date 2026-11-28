import type { GhComment, GhIssue } from '../github/types.js';

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]!);

const day = (iso: string) => iso.slice(0, 10);
const who = (u: { login: string } | null) => (u ? `@${escapeHtml(u.login)}` : 'a deleted user');

/**
 * Body HTML comes from GitHub (`body_html`, rendered and sanitized by GitHub). Everything this
 * importer adds is escaped. Plane cannot back-date items or set a comment's author through the
 * API, so the original author and date are written into the content.
 */
export function issueHtml(issue: GhIssue, repo: string): string {
  const body = issue.body_html?.trim() || '<p><em>No description.</em></p>';
  const footer = `<p><em>Imported from <a href="${escapeHtml(issue.html_url)}">${escapeHtml(repo)}#${issue.number}</a>. `
    + `Opened by ${who(issue.user)} on ${day(issue.created_at)}${issue.closed_at ? `, closed on ${day(issue.closed_at)}` : ''}.</em></p>`;
  return `${body}${footer}`;
}

export function commentHtml(c: GhComment): string {
  const head = `<p><em>${who(c.user)} commented on <a href="${escapeHtml(c.html_url)}">GitHub</a> on ${day(c.created_at)}${c.updated_at !== c.created_at ? ' (edited)' : ''}:</em></p>`;
  return `${head}${c.body_html?.trim() || '<p></p>'}`;
}

export const labelNames = (issue: GhIssue): string[] => issue.labels.map((l) => (typeof l === 'string' ? l : l.name));

/** GitHub open/closed + state_reason -> a Plane state group. */
export function stateGroupFor(issue: GhIssue): 'open' | 'completed' | 'cancelled' {
  if (issue.state === 'open') return 'open';
  return issue.state_reason === 'not_planned' || issue.state_reason === 'duplicate' ? 'cancelled' : 'completed';
}
