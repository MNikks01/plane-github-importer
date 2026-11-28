import { pino } from 'pino';
import { createDb, type Db } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';
import { SandboxGitHubClient, type GitHubFaults } from '../src/github/sandbox.js';
import type { GitHubClient } from '../src/github/types.js';
import type { ImportOptions } from '../src/importer/run.js';
import { createImport, getImportReport } from '../src/importer/service.js';
import { buildHandlers } from '../src/jobs/handlers.js';
import { JobQueue } from '../src/jobs/queue.js';
import { Worker } from '../src/jobs/worker.js';
import { SandboxPlaneClient, type PlaneFaults } from '../src/plane/sandbox.js';
import type { PlaneClient } from '../src/plane/types.js';
import { seedSandbox, type SeedOptions } from '../src/sandbox/seed.js';
import { withReadRetries } from '../src/retry.js';

export const log = pino({ level: 'silent' });
export const REPO = 'acme/widgets';
export const WS = 'acme';
export const PROJECT = 'proj-1';

export interface SetupOptions {
  ghFaults?: GitHubFaults; planeFaults?: PlaneFaults; perPage?: number; maxAttempts?: number;
  /** Wrap the Plane client, e.g. to inject a one-off failure. */
  wrapPlane?: (p: PlaneClient, db: Db) => PlaneClient;
  wrapGitHub?: (g: GitHubClient) => GitHubClient;
}

export async function setup(o: SetupOptions = {}) {
  const db = createDb('memory://');
  await migrate(db);
  const retry = { retries: 3, baseMs: 1 };
  const gh = withReadRetries((o.wrapGitHub ?? ((g) => g))(new SandboxGitHubClient(db, o.ghFaults, o.perPage ?? 10)), retry);
  const plane = withReadRetries((o.wrapPlane ?? ((p) => p))(new SandboxPlaneClient(db, o.planeFaults), db), retry);
  const queue = new JobQueue(db, { leaseSeconds: 30, maxAttempts: o.maxAttempts ?? 5, backoffBaseMs: 1, backoffCapMs: 1 });
  const worker = new Worker(queue, buildHandlers({ db, gh, plane, queue, log }), log, { concurrency: 1, leaseSeconds: 30 });

  /** Run queued jobs until none are ready. Retries and deferrals are made due at once. */
  const drain = async (max = 2000) => {
    for (let i = 0; i < max; i++) {
      await db.query("UPDATE jobs SET run_at=now() WHERE status='queued'");
      if (!(await worker.tick())) return i;
    }
    throw new Error('queue did not drain');
  };
  const seed = (s: Partial<SeedOptions> = {}) => seedSandbox(db, {
    repo: REPO, workspaceSlug: WS, projectId: PROJECT, issues: 25, commentsPerIssue: 2, prRate: 0.2, closedRate: 0.4, includeReject: false, seed: 7, ...s,
  });
  const start = async (options: Partial<ImportOptions> = {}, dryRun = false) => (await createImport(db, queue, {
    repo: REPO, workspaceSlug: WS, projectId: PROJECT, dryRun, actor: 'test',
    options: { includeClosed: true, onExisting: 'skip', userMap: {}, autoMatchUsers: true, ...options },
  })).import.id;
  const report = async (id: string) => (await getImportReport(db, id))!;
  return { db, gh, plane, queue, worker, drain, seed, start, report };
}

/** What GitHub holds (non-PR) vs what Plane holds, plus duplicate and ordering checks. */
export async function invariants(db: Db) {
  const n = async (sql: string) => Number((await db.query<{ n: number }>(sql)).rows[0]!.n);
  const ghIssues = await n(`SELECT count(*)::int AS n FROM sbx_gh_issues WHERE repo='${REPO}' AND NOT is_pr`);
  const ghComments = await n(`SELECT count(*)::int AS n FROM sbx_gh_comments c JOIN sbx_gh_issues i ON i.repo=c.repo AND i.number=c.issue_number WHERE c.repo='${REPO}' AND NOT i.is_pr`);
  const workItems = await n(`SELECT count(*)::int AS n FROM sbx_plane_work_items WHERE project_id='${PROJECT}'`);
  const comments = await n(`SELECT count(*)::int AS n FROM sbx_plane_comments c JOIN sbx_plane_work_items w ON w.id=c.work_item_id WHERE w.project_id='${PROJECT}'`);
  const links = await n(`SELECT count(*)::int AS n FROM sbx_plane_links k JOIN sbx_plane_work_items w ON w.id=k.work_item_id WHERE w.project_id='${PROJECT}'`);
  const pending = await n("SELECT count(*)::int AS n FROM id_map WHERE state='pending'");
  // Plane comment insertion order must match GitHub creation order on every work item.
  const outOfOrder = await n(`
    SELECT count(*)::int AS n FROM (
      SELECT c.work_item_id, g.created_at, g.id, lag(g.created_at) OVER (PARTITION BY c.work_item_id ORDER BY c.seq) AS prev
      FROM sbx_plane_comments c JOIN sbx_gh_comments g ON g.id::text = c.external_id) x
    WHERE prev > created_at`);
  return { ghIssues, ghComments, workItems, comments, links, pending, outOfOrder };
}
