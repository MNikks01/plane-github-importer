import { describe, expect, it, vi } from 'vitest';
import { RemoteError } from '../src/errors.js';
import { rng } from '../src/sandbox/seed.js';
import { mutateSandbox } from '../src/sandbox/seed.js';
import { invariants, PROJECT, REPO, setup } from './helpers.js';

describe('import', () => {
  it('imports issues, comments, labels, state, links and authors', async () => {
    const t = await setup();
    const seeded = await t.seed();
    const id = await t.start();
    await t.drain();
    const r = await t.report(id);
    expect(r.status).toBe('completed');
    const inv = await invariants(t.db);
    expect(inv).toMatchObject({ workItems: inv.ghIssues, comments: inv.ghComments, links: inv.ghIssues, pending: 0, outOfOrder: 0 });
    expect(inv.ghIssues).toBe(seeded.issues);
    expect(r.counts['issue.created']).toBe(seeded.issues);
    expect(r.counts['comment.created']).toBe(seeded.comments);
    expect(r.skipped.pull_request).toBe(seeded.pullRequests);
    expect(r.skipped.pull_request_comment ?? 0).toBe(seeded.prComments);

    // The existing "Bug" label is adopted, not duplicated; the other four are created.
    const labels = (await t.db.query<{ name: string }>('SELECT name FROM sbx_plane_labels WHERE project_id=$1 ORDER BY name', [PROJECT])).rows.map((x) => x.name);
    expect(labels).toEqual(['Bug', 'documentation', 'enhancement', 'good first issue', 'question']);
    expect(r.counts['label.adopted']).toBe(1);

    // State groups follow open / closed-completed / closed-not_planned.
    const states = (await t.db.query<{ state: string; reason: string | null; plane: string }>(
      `SELECT i.state, i.state_reason AS reason, s.grp AS plane FROM sbx_gh_issues i
       JOIN sbx_plane_work_items w ON w.external_id = i.id::text JOIN sbx_plane_states s ON s.id = w.state WHERE NOT i.is_pr`)).rows;
    for (const s of states) expect(s.plane).toBe(s.state === 'open' ? 'backlog' : s.reason === 'not_planned' ? 'cancelled' : 'completed');

    // Authors: alice and bob map by display name; others are reported, and named in the content.
    const byAlice = await t.db.query("SELECT w.created_by FROM sbx_plane_work_items w JOIN sbx_gh_issues i ON w.external_id=i.id::text WHERE i.user_login='alice'");
    expect(byAlice.rows.every((x) => x.created_by === 'mem-alice')).toBe(true);
    expect(r.unmapped_users).toEqual(expect.arrayContaining(['dmitri', 'esha']));
    expect(r.unmapped_users).not.toContain('alice');
    const c = (await t.db.query<{ comment_html: string }>('SELECT comment_html FROM sbx_plane_comments LIMIT 1')).rows[0]!;
    expect(c.comment_html).toMatch(/^<p><em>@[\w-]+ commented on <a href="https:\/\/github.com\/acme\/widgets\/issues\/\d+#issuecomment-\d+">GitHub<\/a> on \d{4}-\d{2}-\d{2}/);
    // Sandbox bodies contain "<n>" and "&": they must arrive escaped, never as markup.
    const w = (await t.db.query<{ description_html: string }>('SELECT description_html FROM sbx_plane_work_items LIMIT 1')).rows[0]!;
    expect(w.description_html).toContain('&lt;');
    expect(w.description_html).toContain('Imported from <a href="https://github.com/acme/widgets/issues/');
  });

  it('a second run duplicates nothing and costs free 304s on unchanged pages', async () => {
    const t = await setup();
    await t.seed();
    await t.start();
    await t.drain();
    const before = await invariants(t.db);
    const writes = vi.spyOn(t.plane, 'createWorkItem');
    const id2 = await t.start();
    await t.drain();
    const r2 = await t.report(id2);
    expect(r2.status).toBe('completed');
    expect(await invariants(t.db)).toEqual(before);
    expect(writes).not.toHaveBeenCalled();
    expect(r2.skipped.issues_pages_unchanged).toBeGreaterThan(0);
    expect(r2.skipped.comments_pages_unchanged).toBeGreaterThan(0);
  });

  it('a re-run picks up new issues and comments; edits only apply with onExisting=update', async () => {
    const t = await setup();
    await t.seed();
    await t.start();
    await t.drain();
    const m = (await mutateSandbox(t.db, REPO))!;
    const title = async () => (await t.db.query<{ name: string }>(
      'SELECT w.name FROM sbx_plane_work_items w JOIN sbx_gh_issues i ON w.external_id=i.id::text WHERE i.number=$1', [m.editedIssue])).rows[0]!.name;

    const skipRun = await t.start({ onExisting: 'skip' });
    await t.drain();
    expect((await t.report(skipRun)).status).toBe('completed');
    expect(await title()).not.toContain('(edited)');
    let inv = await invariants(t.db);
    expect(inv.workItems).toBe(inv.ghIssues);
    expect(inv.comments).toBe(inv.ghComments);

    const updateRun = await t.start({ onExisting: 'update' });
    await t.drain();
    const r = await t.report(updateRun);
    expect(await title()).toContain('(edited)');
    expect(r.counts['issue.updated']).toBeGreaterThanOrEqual(1);
    inv = await invariants(t.db);
    expect(inv).toMatchObject({ workItems: inv.ghIssues, comments: inv.ghComments, pending: 0, outOfOrder: 0 });
  });

  it('recovers when Plane commits a create but the response is lost (no duplicate)', async () => {
    let lost = 0;
    const t = await setup({
      wrapPlane: (p) => Object.assign(Object.create(p), {
        createWorkItem: async (...a: Parameters<typeof p.createWorkItem>) => {
          const id = await p.createWorkItem(...a);
          if (lost++ === 2) throw new RemoteError('response lost', 'plane', 503, 'createWorkItem');
          return id;
        },
      }),
    });
    await t.seed();
    const id = await t.start();
    await t.drain();
    expect((await t.report(id)).status).toBe('completed');
    const inv = await invariants(t.db);
    expect(inv).toMatchObject({ workItems: inv.ghIssues, comments: inv.ghComments, links: inv.ghIssues, pending: 0 });
  });

  it('adopts a work item that already carries the same external id (409) instead of duplicating it', async () => {
    const t = await setup();
    await t.seed();
    const first = (await t.db.query<{ id: string; title: string }>("SELECT id::text, title FROM sbx_gh_issues WHERE NOT is_pr ORDER BY number LIMIT 1")).rows[0]!;
    await t.db.query("INSERT INTO sbx_plane_work_items (id, project_id, sequence_id, name, external_id, external_source) VALUES ('pre', $1, 999, 'made elsewhere', $2, 'github')", [PROJECT, first.id]);
    const id = await t.start();
    await t.drain();
    const r = await t.report(id);
    expect(r.status).toBe('completed');
    const inv = await invariants(t.db);
    expect(inv.workItems).toBe(inv.ghIssues);
    const mapped = await t.db.query("SELECT plane_id FROM id_map WHERE kind='issue' AND source_id=$1", [first.id]);
    expect(mapped.rows[0]!.plane_id).toBe('pre');
  });

  it('completes under 20% injected failures on both APIs with exact counts', async () => {
    const t = await setup({ ghFaults: { rate: 0.2, random: rng(1) }, planeFaults: { rate: 0.2, lostResponseRate: 0.1, random: rng(2) }, maxAttempts: 100 });
    await t.seed({ issues: 40, commentsPerIssue: 3 });
    const id = await t.start();
    await t.drain(5000);
    expect((await t.report(id)).status).toBe('completed');
    const inv = await invariants(t.db);
    expect(inv).toMatchObject({ workItems: inv.ghIssues, comments: inv.ghComments, links: inv.ghIssues, pending: 0, outOfOrder: 0 });
  });

  it('records items Plane rejects and finishes the rest', async () => {
    const t = await setup();
    await t.seed({ includeReject: true });
    const id = await t.start();
    await t.drain();
    const r = await t.report(id);
    expect(r.status).toBe('completed');
    expect(r.failures).toBe(1);
    const f = await t.db.query('SELECT kind, source_ref, error FROM import_failures WHERE import_id=$1', [id]);
    expect(f.rows[0]).toMatchObject({ kind: 'issue', source_ref: `${REPO}#3` });
    const inv = await invariants(t.db);
    expect(inv.workItems).toBe(inv.ghIssues - 1);
  });

  it('parks the job on a GitHub rate limit without spending attempts', async () => {
    const t = await setup({ ghFaults: { quota: { requests: 4, windowMs: 30 } }, maxAttempts: 2 });
    await t.seed();
    const defer = vi.spyOn(t.queue, 'defer');
    const id = await t.start();
    for (let i = 0; i < 200; i++) {
      await t.drain();
      if ((await t.report(id)).status === 'completed') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect((await t.report(id)).status).toBe('completed');
    expect(defer).toHaveBeenCalled();
    const inv = await invariants(t.db);
    expect(inv).toMatchObject({ workItems: inv.ghIssues, comments: inv.ghComments });
  });

  it('cancels mid-import and resumes without duplicates', async () => {
    let creates = 0;
    const t = await setup({
      wrapPlane: (p, db) => Object.assign(Object.create(p), {
        createWorkItem: async (...a: Parameters<typeof p.createWorkItem>) => {
          if (++creates === 12) await db.query("UPDATE imports SET cancel_requested=true");
          return p.createWorkItem(...a);
        },
      }),
    });
    await t.seed();
    const id = await t.start();
    await t.drain();
    expect((await t.report(id)).status).toBe('cancelled');
    expect((await invariants(t.db)).workItems).toBeLessThan((await invariants(t.db)).ghIssues);
    const { resumeImport } = await import('../src/importer/service.js');
    await resumeImport(t.db, t.queue, id, 'test');
    await t.drain();
    expect((await t.report(id)).status).toBe('completed');
    const inv = await invariants(t.db);
    expect(inv).toMatchObject({ workItems: inv.ghIssues, comments: inv.ghComments, pending: 0 });
  });

  it('fails fast with the reason when Plane rejects the key', async () => {
    const t = await setup({
      wrapPlane: (p) => Object.assign(Object.create(p), { listStates: async () => { throw new RemoteError('GET states -> 401', 'plane', 401, 'listStates'); } }),
    });
    await t.seed();
    const id = await t.start();
    await t.drain();
    const r = await t.report(id);
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/Plane project acme\/proj-1 is not accessible.*401/);
    expect((await t.db.query('SELECT attempts FROM jobs')).rows[0]!.attempts).toBe(1);
  });

  it('dry run reports what would happen and writes nothing to Plane', async () => {
    const t = await setup();
    const seeded = await t.seed();
    const id = await t.start({}, true);
    await t.drain();
    const r = await t.report(id);
    expect(r.status).toBe('completed');
    expect(r.counts['issue.would_create']).toBe(seeded.issues);
    expect(r.counts['comment.would_create']).toBe(seeded.comments);
    expect((await invariants(t.db)).workItems).toBe(0);
    expect((await t.db.query('SELECT count(*)::int AS n FROM id_map')).rows[0]!.n).toBe(0);
  });

  it('releases the job at a safe point on shutdown and another worker resumes it', async () => {
    const t = await setup();
    await t.seed();
    const id = await t.start();
    await t.worker.stop();
    expect(await t.worker.tick()).toBe(true);
    const job = (await t.db.query<{ status: string; attempts: number }>('SELECT status, attempts FROM jobs')).rows[0]!;
    expect(job).toMatchObject({ status: 'queued', attempts: 0 });
    const { Worker } = await import('../src/jobs/worker.js');
    const { buildHandlers } = await import('../src/jobs/handlers.js');
    const { log } = await import('./helpers.js');
    const w2 = new Worker(t.queue, buildHandlers({ db: t.db, gh: t.gh, plane: t.plane, queue: t.queue, log }), log, { concurrency: 1, leaseSeconds: 30 });
    while (await w2.tick());
    expect((await t.report(id)).status).toBe('completed');
  });

  it('allows one real import per project at a time', async () => {
    const t = await setup();
    await t.seed();
    await t.start();
    await expect(t.start()).rejects.toMatchObject({ httpStatus: 409 });
    await expect(t.start({}, true)).resolves.toBeTypeOf('string');
  });
});
