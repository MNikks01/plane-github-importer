import { loadConfig } from './config.js';
import { createDb } from './db/index.js';
import { migrate } from './db/migrate.js';
import { buildApp, buildOpsApp } from './api/app.js';
import { HttpGitHubClient } from './github/http.js';
import { SandboxGitHubClient } from './github/sandbox.js';
import type { GitHubClient } from './github/types.js';
import { buildHandlers } from './jobs/handlers.js';
import { JobQueue } from './jobs/queue.js';
import { Worker } from './jobs/worker.js';
import { logger } from './obs/logger.js';
import { initTracing, shutdownTracing } from './obs/tracing.js';
import { HttpPlaneClient } from './plane/http.js';
import { SandboxPlaneClient } from './plane/sandbox.js';
import type { PlaneClient } from './plane/types.js';
import { withReadRetries } from './retry.js';

const config = loadConfig();
initTracing(config.OTEL_EXPORTER_OTLP_ENDPOINT);
const db = createDb(config.DATABASE_URL);
const applied = await migrate(db);
if (applied.length) logger.info({ applied }, 'migrations applied');

const retry = { retries: 3, baseMs: 250 };
const gh: GitHubClient = withReadRetries(config.GITHUB_MODE === 'live'
  ? new HttpGitHubClient({ baseUrl: config.GITHUB_API_URL, token: config.GITHUB_TOKEN, minRemaining: config.GITHUB_MIN_REMAINING })
  : new SandboxGitHubClient(db, { rate: config.SANDBOX_FAULT_RATE }), retry);
const plane: PlaneClient = withReadRetries(config.PLANE_MODE === 'live'
  ? new HttpPlaneClient({ baseUrl: config.PLANE_API_URL, apiKey: config.PLANE_API_KEY!, rpm: config.PLANE_RPM })
  : new SandboxPlaneClient(db, { rate: config.SANDBOX_FAULT_RATE, lostResponseRate: config.SANDBOX_FAULT_RATE / 2 }), retry);
const queue = new JobQueue(db, { leaseSeconds: config.JOB_LEASE_SECONDS, maxAttempts: config.JOB_MAX_ATTEMPTS });

let stopping = false;
let worker: Worker | undefined;
if (config.ROLE !== 'api') {
  worker = new Worker(queue, buildHandlers({ db, gh, plane, queue, log: logger }), logger, { concurrency: config.WORKER_CONCURRENCY, leaseSeconds: config.JOB_LEASE_SECONDS });
  worker.start();
}
const isShuttingDown = () => stopping;
const app = config.ROLE === 'worker'
  ? buildOpsApp({ db, queue, log: logger, isShuttingDown })
  : buildApp({ db, gh, plane, queue, log: logger, config, isShuttingDown });
await app.listen({ host: '0.0.0.0', port: config.PORT });
logger.info({ role: config.ROLE, github: config.GITHUB_MODE, plane: config.PLANE_MODE }, 'started');

/**
 * Order: flip readiness, stop taking HTTP requests (in-flight ones finish), stop claiming jobs and let
 * running imports reach their next safe point (they release their job back to the queue), flush
 * traces, close the pool. Past SHUTDOWN_TIMEOUT_MS we exit anyway: the job's lease expires and
 * another worker resumes it from the last page checkpoint.
 */
async function shutdown(reason: string, code = 0) {
  if (stopping) return;
  stopping = true;
  logger.info({ reason }, 'shutting down');
  setTimeout(() => { logger.error({ timeoutMs: config.SHUTDOWN_TIMEOUT_MS }, 'shutdown timed out; exiting'); logger.flush(); process.exit(1); }, config.SHUTDOWN_TIMEOUT_MS).unref();
  try {
    await app.close();
    await worker?.stop();
    await shutdownTracing();
    await db.close();
    logger.info('shutdown complete');
  } catch (err) {
    logger.error({ err }, 'error during shutdown');
    code = 1;
  }
  logger.flush();
  process.exit(code);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('uncaughtException', (err) => { logger.fatal({ err }, 'uncaught exception'); void shutdown('uncaughtException', 1); });
process.on('unhandledRejection', (err) => { logger.fatal({ err }, 'unhandled rejection'); void shutdown('unhandledRejection', 1); });
