import { randomUUID } from 'node:crypto';
import { LeaseLostError, RateLimitedError, RemoteError, TerminalError } from '../errors.js';
import type { Logger } from '../obs/logger.js';
import { jobAttempts, rateLimitDeferrals } from '../obs/metrics.js';
import { withSpan } from '../obs/tracing.js';
import type { Job, JobQueue } from './queue.js';

export interface JobContext {
  workerId: string;
  /** Extends the lease; throws LeaseLostError if another worker took the job over. */
  checkLease: () => Promise<void>;
  /** True once the worker is shutting down; long handlers should throw StopRequested at a safe point. */
  stopping: () => boolean;
}

/** Thrown by a handler at a safe point during shutdown: the job is handed back to the queue at once. */
export class StopRequested extends Error {
  constructor() { super('worker stopping'); this.name = 'StopRequested'; }
}

export interface Handler {
  run(job: Job, ctx: JobContext): Promise<void>;
  /** Called once when the job is given up on (terminal error or attempts exhausted). */
  onDead?(job: Job, error: string): Promise<void>;
}

/** Retryable unless we know better: 4xx and TerminalError are final. */
export function isRetryable(err: unknown): boolean {
  if (err instanceof TerminalError) return false;
  if (err instanceof RemoteError) return err.retryable;
  return true;
}

export interface WorkerOptions { concurrency: number; leaseSeconds: number; pollMs?: number; reapEveryMs?: number }

export class Worker {
  readonly id = `worker-${randomUUID().slice(0, 8)}`;
  private running = false;
  private stopRequested = false;
  private loopDone: Promise<void> = Promise.resolve();
  private inFlight = new Set<Promise<void>>();
  private lastReap = 0;

  constructor(private readonly queue: JobQueue, private readonly handlers: Record<string, Handler>, private readonly log: Logger, private readonly opts: WorkerOptions) {}

  /** Claims and runs one job if available. Returns false when the queue is empty. Used by tests and the loop. */
  async tick(): Promise<boolean> {
    const job = await this.queue.claim(this.id);
    if (!job) return false;
    await this.runJob(job);
    return true;
  }

  async runJob(job: Job): Promise<void> {
    const log = this.log.child({ job_id: job.id, kind: job.kind, attempt: job.attempts });
    const handler = this.handlers[job.kind];
    let leaseLost = false;
    const checkLease = async () => {
      if (leaseLost || !(await this.queue.heartbeat(job.id, this.id))) { leaseLost = true; throw new LeaseLostError(job.id); }
    };
    // Heartbeat in the background too, so long external calls don't lose the lease.
    const timer = setInterval(() => { checkLease().catch(() => undefined); }, (this.opts.leaseSeconds * 1000) / 3);
    try {
      await withSpan(`job.${job.kind}`, { 'job.id': job.id, 'job.attempt': job.attempts }, async () => {
        if (!handler) throw new TerminalError(`no handler for ${job.kind}`);
        await handler.run(job, { workerId: this.id, checkLease, stopping: () => this.stopRequested });
      });
      clearInterval(timer);
      if (await this.queue.complete(job.id, this.id)) jobAttempts.inc({ kind: job.kind, outcome: 'done' });
      log.info('job done');
    } catch (err) {
      clearInterval(timer);
      if (err instanceof LeaseLostError) { jobAttempts.inc({ kind: job.kind, outcome: 'lease_lost' }); log.warn('lease lost; leaving job to its new owner'); return; }
      if (err instanceof StopRequested) {
        // Hand back now instead of waiting for the lease to expire; another worker resumes from the checkpoint.
        await this.queue.defer(job.id, this.id, Date.now(), 'released on shutdown');
        jobAttempts.inc({ kind: job.kind, outcome: 'released' });
        log.info('job released on shutdown');
        return;
      }
      if (err instanceof RateLimitedError) {
        rateLimitDeferrals.inc({ api: err.api });
        jobAttempts.inc({ kind: job.kind, outcome: 'deferred' });
        await this.queue.defer(job.id, this.id, err.resetAt, err.message);
        log.warn({ api: err.api, resume_at: new Date(err.resetAt).toISOString() }, 'rate limited; job deferred');
        return;
      }
      const message = (err as Error).message ?? String(err);
      const status = await this.queue.fail(job, this.id, message, isRetryable(err));
      jobAttempts.inc({ kind: job.kind, outcome: status ?? 'lease_lost' });
      log[status === 'dead' ? 'error' : 'warn']({ err: message, status }, 'job attempt failed');
      if (status === 'dead') await handler?.onDead?.(job, message);
    }
  }

  start(): void {
    this.running = true;
    const loop = async () => {
      while (this.running) {
        try {
          if (Date.now() - this.lastReap > (this.opts.reapEveryMs ?? 5_000)) {
            this.lastReap = Date.now();
            const reaped = await this.queue.reap();
            if (reaped.length) this.log.warn({ reaped }, 're-queued jobs with expired leases');
          }
          if (this.inFlight.size >= this.opts.concurrency) { await Promise.race(this.inFlight); continue; }
          const job = await this.queue.claim(this.id);
          if (!job) { await new Promise((r) => setTimeout(r, this.opts.pollMs ?? 250)); continue; }
          const p = this.runJob(job).finally(() => this.inFlight.delete(p));
          this.inFlight.add(p);
        } catch (err) {
          this.log.error({ err }, 'worker loop error');
          await new Promise((r) => setTimeout(r, 1_000));
        }
      }
    };
    this.loopDone = loop();
    this.log.info({ worker: this.id, concurrency: this.opts.concurrency }, 'worker started');
  }

  /**
   * Stops claiming, then waits for running imports to reach their next safe point (between items),
   * where they release their job back to the queue. A hard kill instead leaves the job running until
   * its lease expires and the reaper re-queues it; either way it resumes from the last page checkpoint.
   */
  async stop(): Promise<void> {
    this.stopRequested = true;
    this.running = false;
    await this.loopDone;
    await Promise.allSettled([...this.inFlight]);
  }
}
