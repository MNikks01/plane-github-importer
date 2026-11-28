import { createHash } from 'node:crypto';
import type { Db } from '../db/index.js';
import { LeaseLostError, RemoteError, TerminalError } from '../errors.js';
import type { GhComment, GhIssue, GhLabel, GitHubClient, Page } from '../github/types.js';
import { isPullRequestComment, issueNumberOf } from '../github/types.js';
import type { Job, JobQueue } from '../jobs/queue.js';
import { StopRequested, type JobContext } from '../jobs/worker.js';
import type { Logger } from '../obs/logger.js';
import { importsTotal, itemsTotal, pageDuration } from '../obs/metrics.js';
import { withSpan } from '../obs/tracing.js';
import { EXTERNAL_SOURCE as SRC, type PlaneClient, type PlaneState, type WorkItemInput } from '../plane/types.js';
import { commentHtml, issueHtml, labelNames, stateGroupFor } from './render.js';

export interface ImportOptions {
  /** Import closed issues too (GitHub state=all). */
  includeClosed: boolean;
  /** What a re-run does with items already imported: leave them (default) or overwrite them from GitHub. */
  onExisting: 'skip' | 'update';
  /** GitHub login -> Plane member id or email. */
  userMap: Record<string, string>;
  /** Also match a login to a Plane member whose display name equals it. */
  autoMatchUsers: boolean;
  /** Only items updated at or after this time (ISO). */
  since?: string;
}

export type Phase = 'labels' | 'issues' | 'comments' | 'done';
const NEXT: Record<Exclude<Phase, 'done'>, Phase> = { labels: 'issues', issues: 'comments', comments: 'done' };
type Kind = 'label' | 'issue' | 'comment' | 'link';

export interface ImportRow {
  id: string; repo: string; workspace_slug: string; project_id: string; dry_run: boolean; options: ImportOptions;
  status: string; phase: Phase; page: number; skipped: Record<string, number>; dry_counts: Record<string, number>;
  unmapped_users: string[]; cancel_requested: boolean; actor: string; error: string | null;
}

export interface RunDeps { db: Db; gh: GitHubClient; plane: PlaneClient; queue: JobQueue; log: Logger }

class Cancelled extends Error {}

const bump = (o: Record<string, number>, k: string, n = 1) => { o[k] = (o[k] ?? 0) + n; };

export async function finishImport(db: Db, importId: string, status: 'completed' | 'failed' | 'cancelled', error?: string): Promise<boolean> {
  const { rows } = await db.query<{ dry_run: boolean; actor: string }>(
    `UPDATE imports SET status=$2, error=$3, finished_at=now(), updated_at=now(), phase=CASE WHEN $2='completed' THEN 'done' ELSE phase END
     WHERE id=$1 AND status IN ('queued','running') RETURNING dry_run, actor`, [importId, status, error ?? null]);
  if (!rows[0]) return false;
  await db.query('INSERT INTO audit_log (import_id, action, actor, detail) VALUES ($1,$2,$3,$4)', [importId, `import.${status}`, 'system', JSON.stringify(error ? { error } : {})]);
  importsTotal.inc({ status, dry_run: String(rows[0].dry_run) });
  return true;
}

/**
 * Runs (or resumes) one import. Pages are processed in order: labels, issues, then repository-wide
 * comments, all sorted by creation time. After each page the checkpoint (phase, page) commits in one
 * transaction with the page's counters, fenced on the job lease. A crash or retry re-reads at most
 * one page, and the id map makes every item idempotent, so nothing is duplicated.
 */
export async function runImport(deps: RunDeps, importId: string, job: Job, jobCtx: JobContext): Promise<void> {
  const { db, gh, plane, queue, log } = deps;
  const imp = (await db.query<ImportRow>('SELECT * FROM imports WHERE id=$1', [importId])).rows[0];
  if (!imp) throw new TerminalError(`import ${importId} not found`);
  if (!['queued', 'running'].includes(imp.status)) return;
  if (imp.cancel_requested) { await finishImport(db, importId, 'cancelled'); return; }
  await db.query("UPDATE imports SET status='running', started_at=coalesce(started_at, now()), updated_at=now() WHERE id=$1", [importId]);

  const { repo, workspace_slug: ws, project_id: project, dry_run: dry, options: opts } = imp;
  const target = `${ws}/${project}`;
  const ilog = log.child({ import_id: importId, repo, target, dry_run: dry });

  // ---- Prepare: validate access and load Plane lookups (a few requests per attempt).
  const asTerminal = (what: string) => (err: unknown): never => {
    if (err instanceof RemoteError && (err.fatal || err.status === 404)) throw new TerminalError(`${what}: ${err.message}`, err.api === 'github' ? 'github_access' : 'plane_access');
    throw err;
  };
  await gh.getRepo(repo).catch(asTerminal(`GitHub repository ${repo} is not accessible`));
  const [states, planeLabels, members] = await Promise.all([
    plane.listStates(ws, project), plane.listLabels(ws, project), plane.listMembers(ws),
  ]).catch(asTerminal(`Plane project ${target} is not accessible`));

  const stateFor = pickStates(states);
  const labelIds = new Map(planeLabels.map((l) => [l.name.toLowerCase(), l.id]));
  const users = new Map<string, string>();
  if (opts.autoMatchUsers) for (const m of members) users.set(m.display_name.toLowerCase(), m.id);
  for (const [login, ref] of Object.entries(opts.userMap ?? {})) {
    const m = members.find((x) => x.id === ref || x.email?.toLowerCase() === ref.toLowerCase());
    if (m) users.set(login.toLowerCase(), m.id);
  }

  const skipped = { ...imp.skipped };
  const dryCounts = { ...imp.dry_counts };
  const unmapped = new Set(imp.unmapped_users);
  let phase = imp.phase;
  let page = imp.page;

  // ---- Per-page state, reset for each page.
  let pageSkipped: Record<string, number> = {};
  let pageDry: Record<string, number> = {};
  let pageFailures = 0;
  const pageUnmapped = new Set<string>();

  const userId = (login: string | undefined) => {
    if (!login) return undefined;
    const id = users.get(login.toLowerCase());
    if (!id && !unmapped.has(login)) pageUnmapped.add(login);
    return id;
  };

  // Durable progress (a new write recorded) refreshes the attempt budget once per attempt, so
  // max_attempts bounds attempts that achieved nothing, even on pages of 100 items.
  let progressed = false;
  const markProgress = async () => {
    if (progressed) return;
    progressed = true;
    await queue.resetAttempts(db, job.id, jobCtx.workerId);
  };

  const getMap = async (kind: Kind, sourceId: string) => (await db.query<{ state: string; plane_id: string | null; source_updated_at: Date | null; last_import_id: string; last_outcome: string }>(
    'SELECT state, plane_id, source_updated_at, last_import_id, last_outcome FROM id_map WHERE target=$1 AND kind=$2 AND source_id=$3', [target, kind, sourceId])).rows[0];

  /** The idempotent core: map hit -> skip or update; pending -> look up in Plane first; miss -> record intent, create, record result. */
  async function ensure(spec: {
    kind: Kind; sourceId: string; ref?: string; sourceUpdatedAt?: string;
    find: () => Promise<string | null>; create: () => Promise<string>; update?: (planeId: string) => Promise<void>; adoptExisting?: boolean;
  }): Promise<string | null> {
    const row = await getMap(spec.kind, spec.sourceId);
    if (row?.state === 'done') {
      const changed = !!spec.sourceUpdatedAt && (!row.source_updated_at || new Date(row.source_updated_at).getTime() !== Date.parse(spec.sourceUpdatedAt));
      const willUpdate = !!spec.update && opts.onExisting === 'update' && changed;
      if (dry) { bump(pageDry, `${spec.kind}.${willUpdate ? 'would_update' : 'unchanged'}`); return row.plane_id; }
      if (willUpdate) { await spec.update!(row.plane_id!); await markProgress(); }
      const outcome = willUpdate ? 'updated' : 'unchanged';
      // Within one import a retried page must not turn "created" into "unchanged".
      await db.query(
        `UPDATE id_map SET last_outcome = CASE WHEN last_import_id=$4 AND last_outcome IN ('created','adopted','updated') THEN last_outcome ELSE $5 END,
           last_import_id=$4, source_updated_at = CASE WHEN $6 THEN $7::timestamptz ELSE source_updated_at END, updated_at=now()
         WHERE target=$1 AND kind=$2 AND source_id=$3`,
        [target, spec.kind, spec.sourceId, importId, outcome, willUpdate, spec.sourceUpdatedAt ?? null]);
      itemsTotal.inc({ kind: spec.kind, outcome });
      return row.plane_id;
    }
    if (dry) { bump(pageDry, `${spec.kind}.would_create`); return null; }

    let planeId: string | null = null;
    let outcome = 'created';
    if (row?.state === 'pending') {
      // A previous attempt sent the create but never recorded the answer: it may exist already.
      planeId = await spec.find();
    } else if (spec.adoptExisting) {
      planeId = await spec.find();
      if (planeId) outcome = 'adopted';
    }
    if (!planeId) {
      await db.query(
        `INSERT INTO id_map (target, kind, source_id, source_ref, state, created_import_id, last_import_id, last_outcome)
         VALUES ($1,$2,$3,$4,'pending',$5,$5,'pending') ON CONFLICT (target, kind, source_id) DO NOTHING`,
        [target, spec.kind, spec.sourceId, spec.ref ?? null, importId]);
      try {
        planeId = await spec.create();
      } catch (err) {
        if (!(err instanceof RemoteError && err.status === 409)) throw err;
        // Plane already has an object with this external id: adopt it instead of creating a twin.
        planeId = (err.body as { id?: string } | undefined)?.id ?? await spec.find();
        if (!planeId) throw err;
      }
    }
    await db.query(
      `INSERT INTO id_map (target, kind, source_id, source_ref, plane_id, source_updated_at, state, created_import_id, last_import_id, last_outcome)
       VALUES ($1,$2,$3,$4,$5,$6,'done',$7,$7,$8)
       ON CONFLICT (target, kind, source_id) DO UPDATE SET plane_id=$5, source_updated_at=$6, state='done', last_import_id=$7, last_outcome=$8, updated_at=now()`,
      [target, spec.kind, spec.sourceId, spec.ref ?? null, planeId, spec.sourceUpdatedAt ?? null, importId, outcome]);
    itemsTotal.inc({ kind: spec.kind, outcome });
    await markProgress();
    return planeId;
  }

  /** Plane rejected one item (4xx other than auth): record it and carry on. Everything else propagates. */
  async function itemFailed(err: unknown, kind: Kind, sourceId: string, ref?: string) {
    if (!(err instanceof RemoteError) || err.retryable || err.fatal) throw err;
    pageFailures++;
    itemsTotal.inc({ kind, outcome: 'failed' });
    await db.query(
      `INSERT INTO import_failures (import_id, kind, source_id, source_ref, error) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (import_id, kind, source_id) DO UPDATE SET error=$5, at=now()`,
      [importId, kind, sourceId, ref ?? null, `${err.message} ${JSON.stringify(err.body ?? '').slice(0, 500)}`]);
  }

  async function onLabel(l: GhLabel) {
    const key = l.name.toLowerCase();
    try {
      const id = await ensure({
        kind: 'label', sourceId: String(l.id), ref: l.name, adoptExisting: true,
        find: async () => labelIds.get(key) ?? (await plane.listLabels(ws, project)).find((x) => x.name.toLowerCase() === key)?.id ?? null,
        create: () => plane.createLabel(ws, project, { name: l.name, color: `#${l.color}`, external_id: String(l.id), external_source: SRC }),
      });
      if (id) labelIds.set(key, id);
    } catch (err) { await itemFailed(err, 'label', String(l.id), l.name); }
  }

  async function onIssue(i: GhIssue) {
    if (i.pull_request) { bump(pageSkipped, 'pull_request'); return; }
    const ext = String(i.id);
    const ref = `${repo}#${i.number}`;
    const fields = {
      name: i.title.slice(0, 255),
      description_html: issueHtml(i, repo),
      state: stateFor(stateGroupFor(i)),
      labels: labelNames(i).map((n) => labelIds.get(n.toLowerCase())).filter((x): x is string => !!x),
      assignees: (i.assignees ?? []).map((a) => userId(a.login)).filter((x): x is string => !!x),
    };
    try {
      const planeId = await ensure({
        kind: 'issue', sourceId: ext, ref, sourceUpdatedAt: i.updated_at,
        find: () => plane.findWorkItem(ws, project, SRC, ext),
        create: () => plane.createWorkItem(ws, project, { ...fields, created_by: userId(i.user?.login), external_id: ext, external_source: SRC } satisfies WorkItemInput),
        update: (id) => plane.updateWorkItem(ws, project, id, fields),
      });
      if (planeId && !dry) {
        await ensure({
          kind: 'link', sourceId: ext, ref,
          find: () => plane.findLink(ws, project, planeId, i.html_url),
          create: () => plane.createLink(ws, project, planeId, { url: i.html_url, title: `GitHub ${ref}` }),
        });
      }
    } catch (err) { await itemFailed(err, 'issue', ext, ref); }
  }

  async function onComment(c: GhComment) {
    if (isPullRequestComment(c)) { bump(pageSkipped, 'pull_request_comment'); return; }
    const ref = `${repo}#${issueNumberOf(c)}`;
    const parent = (await db.query<{ plane_id: string }>("SELECT plane_id FROM id_map WHERE target=$1 AND kind='issue' AND source_ref=$2 AND state='done'", [target, ref])).rows[0]?.plane_id;
    if (!parent && !dry) { bump(pageSkipped, 'comment_parent_not_imported'); return; }
    const ext = String(c.id);
    const html = commentHtml(c);
    try {
      await ensure({
        kind: 'comment', sourceId: ext, ref, sourceUpdatedAt: c.updated_at,
        find: () => plane.findComment(ws, project, parent!, SRC, ext),
        create: () => plane.createComment(ws, project, parent!, { comment_html: html, external_id: ext, external_source: SRC }),
        update: (id) => plane.updateComment(ws, project, parent!, id, { comment_html: html }),
      });
    } catch (err) { await itemFailed(err, 'comment', ext, ref); }
  }

  // A page counts as synced only for the options it was processed with: a run with onExisting=skip
  // must not let a later onExisting=update run skip that page as "unchanged".
  const optsKey = createHash('sha1').update(JSON.stringify([opts.includeClosed, opts.since ?? null, opts.onExisting, opts.autoMatchUsers, Object.entries(opts.userMap ?? {}).sort()])).digest('hex').slice(0, 12);
  const endpoint = (p: Phase) => `${p}#${optsKey}`;
  const storedEtag = async (p: Phase, n: number) => (dry ? undefined : (await db.query<{ etag: string }>(
    'SELECT etag FROM page_etags WHERE target=$1 AND repo=$2 AND endpoint=$3 AND page=$4', [target, repo, endpoint(p), n])).rows[0]?.etag);

  const safePoint = async () => {
    if (jobCtx.stopping()) throw new StopRequested();
    const r = await db.query<{ cancel_requested: boolean }>('SELECT cancel_requested FROM imports WHERE id=$1', [importId]);
    if (r.rows[0]?.cancel_requested) throw new Cancelled();
    await jobCtx.checkLease();
  };

  try {
    while (phase !== 'done') {
      const started = Date.now();
      const listOpts = { page, etag: await storedEtag(phase, page), since: opts.since, state: opts.includeClosed ? 'all' as const : 'open' as const };
      const res: Page<GhLabel | GhIssue | GhComment> = await withSpan(`import.page`, { phase, page }, async () => {
        const r = phase === 'labels' ? await gh.listLabels(repo, listOpts) : phase === 'issues' ? await gh.listIssues(repo, listOpts) : await gh.listComments(repo, listOpts);
        let n = 0;
        for (const item of r.items) {
          if (n++ % 20 === 0) await safePoint();
          if (phase === 'labels') await onLabel(item as GhLabel);
          else if (phase === 'issues') await onIssue(item as GhIssue);
          else await onComment(item as GhComment);
        }
        return r;
      });
      // A 304 carries no Link header, so try the next page; an empty page ends the phase.
      const more = res.notModified || res.hasNext;
      const next = more ? { phase, page: page + 1 } : { phase: NEXT[phase], page: 1 };
      for (const [k, v] of Object.entries(pageSkipped)) bump(skipped, k, v);
      for (const [k, v] of Object.entries(pageDry)) bump(dryCounts, k, v);
      for (const u of pageUnmapped) unmapped.add(u);
      if (res.notModified) bump(skipped, `${phase}_pages_unchanged`);

      await db.tx(async (q) => {
        // Fence: only the lease holder may move the checkpoint.
        const own = await q.query('SELECT 1 FROM jobs WHERE id=$1 AND locked_by=$2 AND status=$3 FOR UPDATE', [job.id, jobCtx.workerId, 'running']);
        if (!own.rows.length) throw new LeaseLostError(job.id);
        await q.query('UPDATE imports SET phase=$2, page=$3, skipped=$4, dry_counts=$5, unmapped_users=$6, updated_at=now() WHERE id=$1',
          [importId, next.phase, next.page, JSON.stringify(skipped), JSON.stringify(dryCounts), JSON.stringify([...unmapped].sort())]);
        if (!dry && !res.notModified && res.etag && pageFailures === 0 && res.items.length) {
          await q.query(
            `INSERT INTO page_etags (target, repo, endpoint, page, etag) VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (target, repo, endpoint, page) DO UPDATE SET etag=$5, updated_at=now()`, [target, repo, endpoint(phase), page, res.etag]);
        }
        await queue.resetAttempts(q, job.id, jobCtx.workerId);
      });
      pageDuration.observe({ phase }, (Date.now() - started) / 1000);
      ilog.debug({ phase, page, items: res.items.length, not_modified: res.notModified }, 'page done');
      phase = next.phase;
      page = next.page;
      pageSkipped = {};
      pageDry = {};
      pageFailures = 0;
      pageUnmapped.clear();
    }
  } catch (err) {
    if (err instanceof Cancelled) { await finishImport(db, importId, 'cancelled'); ilog.info('import cancelled'); return; }
    throw err;
  }
  await finishImport(db, importId, 'completed');
  ilog.info('import completed');
}

/** Chooses a Plane state per GitHub outcome. Falls back to the project default when a group is missing. */
export function pickStates(states: PlaneState[]): (g: 'open' | 'completed' | 'cancelled') => string | undefined {
  const first = (group: string) => states.find((s) => s.group === group)?.id;
  const def = states.find((s) => s.default)?.id ?? first('backlog') ?? first('unstarted');
  const done = first('completed') ?? def;
  const map = { open: def, completed: done, cancelled: first('cancelled') ?? done };
  return (g) => map[g];
}
