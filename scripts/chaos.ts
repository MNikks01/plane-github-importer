/**
 * Chaos run: one import, two workers, injected failures on both APIs (including writes whose
 * response is lost), and a worker stopped halfway. Then checks that GitHub and Plane agree exactly.
 * Usage: npm run chaos -- <issues=300> <commentsPerIssue=3> <faultRate=0.2>
 */
import { pino } from 'pino';
import { createDb } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';
import { SandboxGitHubClient } from '../src/github/sandbox.js';
import { createImport, getImportReport } from '../src/importer/service.js';
import { buildHandlers } from '../src/jobs/handlers.js';
import { JobQueue } from '../src/jobs/queue.js';
import { Worker } from '../src/jobs/worker.js';
import { SandboxPlaneClient } from '../src/plane/sandbox.js';
import { withReadRetries } from '../src/retry.js';
import { rng, seedSandbox } from '../src/sandbox/seed.js';

const [issues = 300, perIssue = 3, faultRate = 0.2] = process.argv.slice(2).map(Number);
const log = pino({ level: 'silent' });
const db = createDb('memory://');
await migrate(db);
const o = { repo: 'chaos/repo', workspaceSlug: 'chaos', projectId: 'p1' };
const seeded = await seedSandbox(db, { ...o, issues, commentsPerIssue: perIssue, prRate: 0.15, closedRate: 0.4, includeReject: false, seed: 11 });
const retry = { retries: 3, baseMs: 5 };
const gh = withReadRetries(new SandboxGitHubClient(db, { rate: faultRate, random: rng(3) }), retry);
const plane = withReadRetries(new SandboxPlaneClient(db, { rate: faultRate, lostResponseRate: faultRate / 2, random: rng(4) }), retry);
// Short leases so a stopped worker's job is picked up quickly; the budget counts failures without progress.
const queue = new JobQueue(db, { leaseSeconds: 5, maxAttempts: 8, backoffBaseMs: 5, backoffCapMs: 50 });
const mk = () => new Worker(queue, buildHandlers({ db, gh, plane, queue, log }), log, { concurrency: 1, leaseSeconds: 5, pollMs: 5 });

const started = Date.now();
const { import: imp } = await createImport(db, queue, { ...o, dryRun: false, actor: 'chaos', options: { includeClosed: true, onExisting: 'skip', userMap: {}, autoMatchUsers: true } });
const a = mk();
const b = mk();
a.start();
b.start();
let stoppedA = false;
for (;;) {
  await new Promise((r) => setTimeout(r, 50));
  const r = (await getImportReport(db, imp.id))!;
  if (!stoppedA && r.phase === 'comments') { stoppedA = true; await a.stop(); }
  if (['completed', 'failed', 'cancelled'].includes(r.status)) break;
  if (Date.now() - started > 600_000) throw new Error('chaos run timed out');
}
await a.stop();
await b.stop();

const n = async (sql: string) => Number((await db.query<{ n: number }>(sql)).rows[0]!.n);
const report = (await getImportReport(db, imp.id))!;
const job = (await db.query<{ attempts: number }>('SELECT attempts FROM jobs')).rows[0]!;
const result = {
  status: report.status,
  error: (report as { error?: string }).error ?? null,
  seconds: Math.round((Date.now() - started) / 100) / 10,
  github: { issues: seeded.issues, comments: seeded.comments, pullRequestsSkipped: seeded.pullRequests },
  plane: {
    workItems: await n("SELECT count(*)::int AS n FROM sbx_plane_work_items WHERE project_id='p1'"),
    comments: await n('SELECT count(*)::int AS n FROM sbx_plane_comments'),
    links: await n('SELECT count(*)::int AS n FROM sbx_plane_links'),
  },
  pendingMapRows: await n("SELECT count(*)::int AS n FROM id_map WHERE state='pending'"),
  duplicateExternalIds: await n("SELECT count(*)::int AS n FROM (SELECT external_id FROM sbx_plane_comments GROUP BY external_id HAVING count(*) > 1) d"),
  finalJobAttemptCounter: job.attempts,
  workerStoppedMidImport: stoppedA,
};
console.log(JSON.stringify(result, null, 2));
const ok = result.status === 'completed' && result.plane.workItems === seeded.issues && result.plane.comments === seeded.comments
  && result.plane.links === seeded.issues && result.pendingMapRows === 0 && result.duplicateExternalIds === 0;
await db.close();
if (!ok) { console.error('INVARIANT VIOLATED'); process.exit(1); }
console.log('chaos OK');
