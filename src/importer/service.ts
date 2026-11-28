import { randomUUID } from 'node:crypto';
import type { Db } from '../db/index.js';
import { conflict, notFound } from '../errors.js';
import type { JobQueue } from '../jobs/queue.js';
import type { ImportOptions, ImportRow } from './run.js';

export interface CreateImportInput {
  repo: string; workspaceSlug: string; projectId: string; dryRun: boolean; options: ImportOptions; actor: string; idempotencyKey?: string;
}

const isUnique = (err: unknown) => (err as { code?: string }).code === '23505';

/** Creates the import and its job in one transaction. The same Idempotency-Key returns the same import. */
export async function createImport(db: Db, queue: JobQueue, input: CreateImportInput): Promise<{ import: ImportRow; replayed: boolean }> {
  const key = input.idempotencyKey ?? randomUUID();
  const existing = await db.query<ImportRow>('SELECT * FROM imports WHERE idempotency_key=$1', [key]);
  if (existing.rows[0]) return { import: existing.rows[0], replayed: true };
  const id = randomUUID();
  try {
    await db.tx(async (q) => {
      await q.query(
        `INSERT INTO imports (id, repo, workspace_slug, project_id, dry_run, options, status, actor, idempotency_key)
         VALUES ($1,$2,$3,$4,$5,$6,'queued',$7,$8)`,
        [id, input.repo, input.workspaceSlug, input.projectId, input.dryRun, JSON.stringify(input.options), input.actor, key]);
      await queue.enqueue(q, 'import.run', { importId: id }, `import:${id}:0`);
      await q.query('INSERT INTO audit_log (import_id, action, actor, detail) VALUES ($1,$2,$3,$4)',
        [id, input.dryRun ? 'import.dry_run_requested' : 'import.requested', input.actor, JSON.stringify({ repo: input.repo, target: `${input.workspaceSlug}/${input.projectId}`, options: { ...input.options, userMap: Object.keys(input.options.userMap).length } })]);
    });
  } catch (err) {
    if (!isUnique(err)) throw err;
    const replay = await db.query<ImportRow>('SELECT * FROM imports WHERE idempotency_key=$1', [key]);
    if (replay.rows[0]) return { import: replay.rows[0], replayed: true };
    const active = await db.query<{ id: string }>("SELECT id FROM imports WHERE workspace_slug=$1 AND project_id=$2 AND status IN ('queued','running') AND NOT dry_run",
      [input.workspaceSlug, input.projectId]);
    throw conflict('another import into this project is still running', { activeImportId: active.rows[0]?.id });
  }
  return { import: (await db.query<ImportRow>('SELECT * FROM imports WHERE id=$1', [id])).rows[0]!, replayed: false };
}

export async function getImportReport(db: Db, id: string) {
  const imp = (await db.query<ImportRow & Record<string, unknown>>('SELECT * FROM imports WHERE id=$1', [id])).rows[0];
  if (!imp) return null;
  let counts: Record<string, number>;
  if (imp.dry_run) counts = imp.dry_counts;
  else {
    const { rows } = await db.query<{ kind: string; last_outcome: string; n: number }>(
      "SELECT kind, last_outcome, count(*)::int AS n FROM id_map WHERE last_import_id=$1 AND state='done' GROUP BY kind, last_outcome", [id]);
    counts = Object.fromEntries(rows.map((r) => [`${r.kind}.${r.last_outcome}`, Number(r.n)]));
  }
  const failures = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM import_failures WHERE import_id=$1', [id]);
  const { dry_counts: _d, idempotency_key: _k, ...rest } = imp;
  return { ...rest, counts, failures: Number(failures.rows[0]!.n) };
}

export async function cancelImport(db: Db, id: string, actor: string) {
  const { rows } = await db.query<{ id: string }>("UPDATE imports SET cancel_requested=true, updated_at=now() WHERE id=$1 AND status IN ('queued','running') RETURNING id", [id]);
  if (!rows[0]) {
    if (!(await db.query('SELECT 1 FROM imports WHERE id=$1', [id])).rows.length) throw notFound(`import ${id}`);
    throw conflict('import is not running');
  }
  await db.query('INSERT INTO audit_log (import_id, action, actor) VALUES ($1,$2,$3)', [id, 'import.cancel_requested', actor]);
}

/** Re-queues a failed or cancelled import. It continues from its checkpoint; the id map skips finished items. */
export async function resumeImport(db: Db, queue: JobQueue, id: string, actor: string) {
  try {
    await db.tx(async (q) => {
      const { rows } = await q.query<{ resumes: number }>(
        `UPDATE imports SET status='queued', error=NULL, cancel_requested=false, finished_at=NULL, resumes=resumes+1, updated_at=now()
         WHERE id=$1 AND status IN ('failed','cancelled') RETURNING resumes`, [id]);
      if (!rows[0]) {
        if (!(await q.query('SELECT 1 FROM imports WHERE id=$1', [id])).rows.length) throw notFound(`import ${id}`);
        throw conflict('only failed or cancelled imports can be resumed');
      }
      await queue.enqueue(q, 'import.run', { importId: id }, `import:${id}:${rows[0].resumes}`);
      await q.query('INSERT INTO audit_log (import_id, action, actor) VALUES ($1,$2,$3)', [id, 'import.resumed', actor]);
    });
  } catch (err) {
    if (isUnique(err)) throw conflict('another import into this project is still running');
    throw err;
  }
}
