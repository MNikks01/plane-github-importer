import { z } from 'zod';

const schema = z.object({
  DATABASE_URL: z.string().default('pglite://.data/pg'),
  /** sandbox = fake repo in Postgres; live = api.github.com (read-only). */
  GITHUB_MODE: z.enum(['sandbox', 'live']).default('sandbox'),
  GITHUB_API_URL: z.url().default('https://api.github.com'),
  /** Optional for public repos (60 requests/hour without it, 5,000 with it). */
  GITHUB_TOKEN: z.string().optional(),
  /** Stop and defer the job when this few requests are left, so the token stays usable for others. */
  GITHUB_MIN_REMAINING: z.coerce.number().int().min(0).default(50),
  /** sandbox = fake workspace in Postgres; live = the Plane REST API (writes). */
  PLANE_MODE: z.enum(['sandbox', 'live']).default('sandbox'),
  PLANE_API_URL: z.url().default('https://api.plane.so'),
  PLANE_API_KEY: z.string().optional(),
  /** Plane documents 60 requests/minute per key; stay a little under it. */
  PLANE_RPM: z.coerce.number().positive().default(55),
  SANDBOX_FAULT_RATE: z.coerce.number().min(0).max(1).default(0),
  ROLE: z.enum(['api', 'worker', 'all']).default('all'),
  PORT: z.coerce.number().int().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),
  JOB_LEASE_SECONDS: z.coerce.number().int().positive().default(60),
  /** Consecutive failed attempts without progress before an import is marked failed. */
  JOB_MAX_ATTEMPTS: z.coerce.number().int().positive().default(8),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional(),
  /** If set, /v1/* requires `Authorization: Bearer <API_KEY>`. */
  API_KEY: z.string().min(16).optional(),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(25_000),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(300),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const cfg = schema.parse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== '')));
  if (cfg.PLANE_MODE === 'live' && !cfg.PLANE_API_KEY) throw new Error('PLANE_API_KEY is required when PLANE_MODE=live');
  // Live Plane mode writes into a real workspace: never serve its API unauthenticated.
  if (cfg.PLANE_MODE === 'live' && cfg.ROLE !== 'worker' && !cfg.API_KEY) throw new Error('API_KEY is required when PLANE_MODE=live');
  return cfg;
}
