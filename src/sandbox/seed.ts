import type { Db } from '../db/index.js';

export interface SeedOptions {
  repo: string;
  workspaceSlug: string;
  projectId: string;
  issues: number;
  /** Average comments per issue (0..n, uniform). */
  commentsPerIssue: number;
  /** Share of numbers that are pull requests (the issues API returns both). */
  prRate: number;
  closedRate: number;
  /** Add one issue Plane will reject (422), to exercise per-item failure reporting. */
  includeReject: boolean;
  seed: number;
}

/** mulberry32: small deterministic PRNG so seeded runs are reproducible. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LOGINS = ['alice', 'bob', 'carol', 'dmitri', 'esha', 'farid', 'ghost-user'];
const LABELS: [string, string][] = [['bug', 'd73a4a'], ['enhancement', 'a2eeef'], ['documentation', '0075ca'], ['question', 'd876e3'], ['good first issue', '7057ff']];
const WORDS = ['import', 'sync', 'comment', 'label', 'crash', 'timeout', 'webhook', 'cycle', 'module', 'export', 'search', 'filter', 'board', 'api'];

/** Replaces the sandbox repo and Plane project with fresh synthetic data. */
export async function seedSandbox(db: Db, o: SeedOptions) {
  const r = rng(o.seed);
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
  const base = Date.parse('2024-01-01T00:00:00Z');
  const counts = { issues: 0, pullRequests: 0, comments: 0, prComments: 0, closed: 0 };

  await db.tx(async (q) => {
    for (const t of ['sbx_gh_labels', 'sbx_gh_issues', 'sbx_gh_comments']) await q.query(`DELETE FROM ${t} WHERE repo=$1`, [o.repo]);
    await q.query('DELETE FROM sbx_plane_comments WHERE work_item_id IN (SELECT id FROM sbx_plane_work_items WHERE project_id=$1)', [o.projectId]);
    await q.query('DELETE FROM sbx_plane_links WHERE work_item_id IN (SELECT id FROM sbx_plane_work_items WHERE project_id=$1)', [o.projectId]);
    for (const t of ['sbx_plane_work_items', 'sbx_plane_labels', 'sbx_plane_states']) await q.query(`DELETE FROM ${t} WHERE project_id=$1`, [o.projectId]);
    await q.query('DELETE FROM sbx_plane_members WHERE workspace_slug=$1', [o.workspaceSlug]);
    await q.query("DELETE FROM id_map WHERE target=$1", [`${o.workspaceSlug}/${o.projectId}`]);
    await q.query("DELETE FROM page_etags WHERE target=$1", [`${o.workspaceSlug}/${o.projectId}`]);

    // Plane project: the five default state groups, two members, and a "bug" label that already exists.
    const states = [['Backlog', 'backlog', true], ['Todo', 'unstarted', false], ['In Progress', 'started', false], ['Done', 'completed', false], ['Cancelled', 'cancelled', false]] as const;
    for (const [i, [name, grp, def]] of states.entries()) await q.query('INSERT INTO sbx_plane_states (id, project_id, name, grp, is_default) VALUES ($1,$2,$3,$4,$5)', [`${o.projectId}-st${i}`, o.projectId, name, grp, def]);
    await q.query("INSERT INTO sbx_plane_members (workspace_slug, id, email, display_name) VALUES ($1,'mem-alice','alice@example.com','alice'), ($1,'mem-bob','bob@example.com','bob'), ($1,'mem-carol','c.rivera@example.com','Carol R')", [o.workspaceSlug]);
    await q.query("INSERT INTO sbx_plane_labels (id, project_id, name, color) VALUES ($1, $2, 'Bug', '#ff0000')", [`${o.projectId}-lbl-bug`, o.projectId]);

    const repoKey = [...o.repo].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % 100_000;
    for (const [i, [name, color]] of LABELS.entries()) await q.query('INSERT INTO sbx_gh_labels (id, repo, name, color) VALUES ($1,$2,$3,$4)', [repoKey * 100 + i + 1, o.repo, name, color]);

    let commentId = repoKey * 1_000_000;
    for (let n = 1; n <= o.issues; n++) {
      const rejectHere = o.includeReject && n === 3;
      const isPr = r() < o.prRate && !rejectHere;
      const created = base + n * 3_600_000;
      const closed = r() < o.closedRate;
      const title = rejectHere ? 'Broken title [reject]' : `${pick(WORDS)} ${pick(WORDS)} ${isPr ? 'fix' : 'issue'} #${n}`;
      const labels = LABELS.filter(() => r() < 0.3).map(([name]) => name);
      const assignees = r() < 0.5 ? [pick(LOGINS)] : [];
      const nComments = Math.floor(r() * (o.commentsPerIssue * 2 + 1));
      const lastActivity = created + (nComments + 1) * 600_000;
      await q.query(
        `INSERT INTO sbx_gh_issues (id, repo, number, title, body, state, state_reason, user_login, assignees, labels, is_pr, created_at, updated_at, closed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [repoKey * 100_000 + n, o.repo, n, title, `Steps to reproduce <${n}> & expected result.\n\nSeen on build ${n % 7}.`,
          closed ? 'closed' : 'open', closed ? (r() < 0.25 ? 'not_planned' : 'completed') : null, pick(LOGINS), assignees, labels, isPr,
          new Date(created), new Date(lastActivity), closed ? new Date(lastActivity) : null]);
      if (isPr) counts.pullRequests++; else counts.issues++;
      if (closed && !isPr) counts.closed++;
      for (let c = 0; c < nComments; c++) {
        const at = new Date(created + (c + 1) * 600_000);
        await q.query('INSERT INTO sbx_gh_comments (id, repo, issue_number, user_login, body, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)',
          [++commentId, o.repo, n, pick(LOGINS), `Comment ${c + 1} on #${n}: ${pick(WORDS)} looks ${pick(['fine', 'broken', 'slow'])}.`, at]);
        if (isPr) counts.prComments++; else counts.comments++;
      }
    }
  });
  return counts;
}

/** Simulates activity after an import: edits one issue, adds a comment to it and opens a new issue. */
export async function mutateSandbox(db: Db, repo: string) {
  const issue = (await db.query<{ number: number; id: string }>('SELECT number, id FROM sbx_gh_issues WHERE repo=$1 AND NOT is_pr ORDER BY number LIMIT 1', [repo])).rows[0];
  if (!issue) return null;
  const now = new Date();
  await db.query("UPDATE sbx_gh_issues SET title = title || ' (edited)', updated_at=$3 WHERE repo=$1 AND number=$2", [repo, issue.number, now]);
  const maxC = (await db.query<{ m: string }>('SELECT coalesce(max(id), 0)::text AS m FROM sbx_gh_comments')).rows[0]!.m;
  await db.query("INSERT INTO sbx_gh_comments (id, repo, issue_number, user_login, body, created_at, updated_at) VALUES ($1,$2,$3,'bob','A new comment after the import.',$4,$4)",
    [BigInt(maxC) + 1n, repo, issue.number, now]);
  const last = (await db.query<{ number: number; id: string }>('SELECT max(number)::int AS number, max(id)::text AS id FROM sbx_gh_issues WHERE repo=$1', [repo])).rows[0]!;
  await db.query(
    `INSERT INTO sbx_gh_issues (id, repo, number, title, body, state, user_login, created_at, updated_at) VALUES ($1,$2,$3,'A brand new issue','Opened after the import.','open','carol',$4,$4)`,
    [BigInt(last.id) + 1n, repo, Number(last.number) + 1, now]);
  return { editedIssue: issue.number, newIssue: Number(last.number) + 1 };
}
