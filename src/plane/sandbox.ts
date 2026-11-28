import { randomUUID } from 'node:crypto';
import type { Db } from '../db/index.js';
import { RemoteError } from '../errors.js';
import { remoteRequests } from '../obs/metrics.js';
import type { CommentInput, PlaneClient, WorkItemInput } from './types.js';

export interface PlaneFaults {
  /** Probability that a call fails with a 503 before doing anything. */
  rate?: number;
  /** Probability that a write succeeds but its response is lost (503 after the commit). */
  lostResponseRate?: number;
  random?: () => number;
}

/** A fake Plane workspace in Postgres. Enforces external-id uniqueness like Plane and rejects "[reject]" titles with a 422. */
export class SandboxPlaneClient implements PlaneClient {
  constructor(private readonly db: Db, private readonly faults: PlaneFaults = {}) {}

  private roll(p: number | undefined) { return (this.faults.random ?? Math.random)() < (p ?? 0); }

  private before(op: string) {
    if (this.roll(this.faults.rate)) {
      remoteRequests.inc({ api: 'plane', op, result: '503' });
      throw new RemoteError(`sandbox: injected 503 on ${op}`, 'plane', 503, op);
    }
  }

  private async read<T>(op: string, fn: () => Promise<T>): Promise<T> {
    this.before(op);
    const out = await fn();
    remoteRequests.inc({ api: 'plane', op, result: '200' });
    return out;
  }

  private async write<T>(op: string, fn: () => Promise<T>): Promise<T> {
    this.before(op);
    let out: T;
    try {
      out = await fn();
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new RemoteError(`${op}: duplicate`, 'plane', 409, op, { detail: 'already exists' });
      throw err;
    }
    if (this.roll(this.faults.lostResponseRate)) {
      remoteRequests.inc({ api: 'plane', op, result: 'lost' });
      throw new RemoteError(`sandbox: ${op} committed but the response was lost`, 'plane', 503, op);
    }
    remoteRequests.inc({ api: 'plane', op, result: '200' });
    return out;
  }

  listStates(_ws: string, project: string) {
    return this.read('listStates', async () => (await this.db.query<{ id: string; name: string; group: string; default: boolean }>(
      'SELECT id, name, grp AS group, is_default AS default FROM sbx_plane_states WHERE project_id=$1 ORDER BY id', [project])).rows);
  }

  listLabels(_ws: string, project: string) {
    return this.read('listLabels', async () => (await this.db.query<{ id: string; name: string }>('SELECT id, name FROM sbx_plane_labels WHERE project_id=$1', [project])).rows);
  }

  createLabel(_ws: string, project: string, input: { name: string; color: string; external_id: string; external_source: string }) {
    return this.write('createLabel', async () => {
      const id = randomUUID();
      await this.db.query('INSERT INTO sbx_plane_labels (id, project_id, name, color, external_id, external_source) VALUES ($1,$2,$3,$4,$5,$6)',
        [id, project, input.name, input.color, input.external_id, input.external_source]);
      return id;
    });
  }

  listMembers(ws: string) {
    return this.read('listMembers', async () => (await this.db.query<{ id: string; email: string; display_name: string }>(
      'SELECT id, email, display_name FROM sbx_plane_members WHERE workspace_slug=$1', [ws])).rows);
  }

  findWorkItem(_ws: string, project: string, source: string, externalId: string) {
    return this.read('findWorkItem', async () => (await this.db.query<{ id: string }>(
      'SELECT id FROM sbx_plane_work_items WHERE project_id=$1 AND external_source=$2 AND external_id=$3', [project, source, externalId])).rows[0]?.id ?? null);
  }

  createWorkItem(_ws: string, project: string, input: WorkItemInput) {
    return this.write('createWorkItem', async () => {
      if (input.name.includes('[reject]')) throw new RemoteError('POST work-items -> 422', 'plane', 422, 'createWorkItem', { name: ['rejected by sandbox'] });
      const id = randomUUID();
      // Unique index on (project, external_source, external_id) mirrors Plane's 409 on a duplicate.
      await this.db.query(
        `INSERT INTO sbx_plane_work_items (id, project_id, sequence_id, name, description_html, state, labels, assignees, created_by, external_id, external_source)
         VALUES ($1,$2,(SELECT coalesce(max(sequence_id),0)+1 FROM sbx_plane_work_items WHERE project_id=$2),$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, project, input.name, input.description_html, input.state ?? null, input.labels, input.assignees, input.created_by ?? null, input.external_id, input.external_source]);
      return id;
    });
  }

  updateWorkItem(_ws: string, _project: string, id: string, patch: Partial<WorkItemInput>) {
    return this.write('updateWorkItem', async () => {
      await this.db.query(
        `UPDATE sbx_plane_work_items SET name=coalesce($2,name), description_html=coalesce($3,description_html), state=coalesce($4,state),
           labels=coalesce($5,labels), assignees=coalesce($6,assignees), updated_at=now() WHERE id=$1`,
        [id, patch.name ?? null, patch.description_html ?? null, patch.state ?? null, patch.labels ?? null, patch.assignees ?? null]);
    });
  }

  findComment(_ws: string, _project: string, workItemId: string, source: string, externalId: string) {
    return this.read('findComment', async () => (await this.db.query<{ id: string }>(
      'SELECT id FROM sbx_plane_comments WHERE work_item_id=$1 AND external_source=$2 AND external_id=$3', [workItemId, source, externalId])).rows[0]?.id ?? null);
  }

  createComment(_ws: string, _project: string, workItemId: string, input: CommentInput) {
    return this.write('createComment', async () => {
      const id = randomUUID();
      await this.db.query('INSERT INTO sbx_plane_comments (id, work_item_id, comment_html, external_id, external_source) VALUES ($1,$2,$3,$4,$5)',
        [id, workItemId, input.comment_html, input.external_id, input.external_source]);
      return id;
    });
  }

  updateComment(_ws: string, _project: string, _workItemId: string, commentId: string, patch: Partial<CommentInput>) {
    return this.write('updateComment', async () => {
      await this.db.query('UPDATE sbx_plane_comments SET comment_html=coalesce($2,comment_html), updated_at=now() WHERE id=$1', [commentId, patch.comment_html ?? null]);
    });
  }

  findLink(_ws: string, _project: string, workItemId: string, url: string) {
    return this.read('findLink', async () => (await this.db.query<{ id: string }>('SELECT id FROM sbx_plane_links WHERE work_item_id=$1 AND url=$2', [workItemId, url])).rows[0]?.id ?? null);
  }

  createLink(_ws: string, _project: string, workItemId: string, input: { url: string; title: string }) {
    return this.write('createLink', async () => {
      const id = randomUUID();
      await this.db.query('INSERT INTO sbx_plane_links (id, work_item_id, url, title) VALUES ($1,$2,$3,$4)', [id, workItemId, input.url, input.title]);
      return id;
    });
  }
}
