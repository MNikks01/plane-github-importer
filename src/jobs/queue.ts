import type { Db, Queryable } from '../db/index.js';

export interface Job {
  id: number;
  kind: string;
  payload: Record<string, unknown>;
  status: 'queued' | 'running' | 'done' | 'dead';
  attempts: number;
  max_attempts: number;
  locked_by: string | null;
  last_error: string | null;
}

export interface QueueOptions { leaseSeconds: number; maxAttempts: number; backoffBaseMs?: number; backoffCapMs?: number; random?: () => number }

/**
 * Postgres-backed job queue. Claims use FOR UPDATE SKIP LOCKED so workers never block each other.
 * A job is owned by whoever holds an unexpired lease; every state change is fenced on locked_by.
 */
export class JobQueue {
  constructor(private readonly db: Db, private readonly opts: QueueOptions) {}

  /** Enqueue inside the caller's transaction. Same idempotency key = same job. */
  async enqueue(q: Queryable, kind: string, payload: object, idempotencyKey: string): Promise<number> {
    const ins = await q.query<{ id: number }>(
      `INSERT INTO jobs (kind, payload, idempotency_key, max_attempts) VALUES ($1, $2, $3, $4)
       ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
      [kind, JSON.stringify(payload), idempotencyKey, this.opts.maxAttempts],
    );
    if (ins.rows[0]) return Number(ins.rows[0].id);
    const existing = await q.query<{ id: number }>('SELECT id FROM jobs WHERE idempotency_key=$1', [idempotencyKey]);
    return Number(existing.rows[0]!.id);
  }

  async claim(workerId: string): Promise<Job | null> {
    const { rows } = await this.db.query<Job>(
      `UPDATE jobs SET status='running', attempts=attempts+1, locked_by=$1,
         lease_until=now() + make_interval(secs => $2), updated_at=now()
       WHERE id = (SELECT id FROM jobs WHERE status='queued' AND run_at <= now()
                   ORDER BY run_at, id FOR UPDATE SKIP LOCKED LIMIT 1)
       RETURNING id, kind, payload, status, attempts, max_attempts, locked_by, last_error`,
      [workerId, this.opts.leaseSeconds],
    );
    return rows[0] ? { ...rows[0], id: Number(rows[0].id) } : null;
  }

  /** Extends the lease. Returns false if this worker no longer owns the job. */
  async heartbeat(jobId: number, workerId: string): Promise<boolean> {
    const { rows } = await this.db.query(
      `UPDATE jobs SET lease_until=now() + make_interval(secs => $3), updated_at=now()
       WHERE id=$1 AND locked_by=$2 AND status='running' RETURNING id`,
      [jobId, workerId, this.opts.leaseSeconds],
    );
    return rows.length > 0;
  }

  async complete(jobId: number, workerId: string): Promise<boolean> {
    const { rows } = await this.db.query(
      `UPDATE jobs SET status='done', lease_until=NULL, updated_at=now() WHERE id=$1 AND locked_by=$2 AND status='running' RETURNING id`,
      [jobId, workerId],
    );
    return rows.length > 0;
  }

  /** Full-jitter exponential backoff: uniform in [0, min(cap, base * 2^attempt)]. */
  backoffMs(attempt: number): number {
    const base = this.opts.backoffBaseMs ?? 500;
    const cap = this.opts.backoffCapMs ?? 60_000;
    return Math.floor((this.opts.random ?? Math.random)() * Math.min(cap, base * 2 ** attempt));
  }

  /** Re-queues with backoff, or marks dead. Returns the resulting status (null if lease was lost). */
  async fail(job: Job, workerId: string, error: string, retryable: boolean): Promise<'queued' | 'dead' | null> {
    const dead = !retryable || job.attempts >= job.max_attempts;
    const { rows } = await this.db.query<{ status: 'queued' | 'dead' }>(
      `UPDATE jobs SET status=$3, last_error=$4, lease_until=NULL, locked_by=NULL, updated_at=now(),
         run_at = now() + make_interval(secs => $5::double precision / 1000)
       WHERE id=$1 AND locked_by=$2 AND status='running' RETURNING status`,
      [job.id, workerId, dead ? 'dead' : 'queued', error.slice(0, 2000), dead ? 0 : this.backoffMs(job.attempts)],
    );
    return rows[0]?.status ?? null;
  }

  /**
   * Parks a job until a rate-limit window resets. The attempt is handed back, so waiting on a quota
   * never counts towards the failure budget.
   */
  async defer(jobId: number, workerId: string, untilMs: number, reason: string): Promise<boolean> {
    const { rows } = await this.db.query(
      `UPDATE jobs SET status='queued', attempts=GREATEST(attempts-1, 0), locked_by=NULL, lease_until=NULL, last_error=$3,
         run_at=to_timestamp($4::double precision / 1000), updated_at=now()
       WHERE id=$1 AND locked_by=$2 AND status='running' RETURNING id`,
      [jobId, workerId, reason.slice(0, 2000), untilMs],
    );
    return rows.length > 0;
  }

  /**
   * Called when a long job makes durable progress: max_attempts then bounds consecutive failures
   * without progress, not failures over a multi-hour import.
   */
  async resetAttempts(q: Queryable, jobId: number, workerId: string): Promise<void> {
    await q.query("UPDATE jobs SET attempts=1, updated_at=now() WHERE id=$1 AND locked_by=$2 AND status='running'", [jobId, workerId]);
  }

  /** Returns expired leases to the queue (their worker crashed or stalled). */
  async reap(): Promise<number[]> {
    const { rows } = await this.db.query<{ id: number }>(
      `UPDATE jobs SET status='queued', locked_by=NULL, lease_until=NULL, last_error='lease expired', updated_at=now()
       WHERE status='running' AND lease_until < now() RETURNING id`,
    );
    return rows.map((r) => Number(r.id));
  }

  async get(jobId: number): Promise<Job | null> {
    const { rows } = await this.db.query<Job>('SELECT id, kind, payload, status, attempts, max_attempts, locked_by, last_error FROM jobs WHERE id=$1', [jobId]);
    return rows[0] ? { ...rows[0], id: Number(rows[0].id) } : null;
  }

  async depth(): Promise<Record<string, number>> {
    const { rows } = await this.db.query<{ status: string; n: number }>('SELECT status, count(*)::int AS n FROM jobs GROUP BY status');
    return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
  }
}
