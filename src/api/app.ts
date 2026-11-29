import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { AppError, RemoteError, notFound } from '../errors.js';
import type { GitHubClient } from '../github/types.js';
import { cancelImport, createImport, getImportReport, resumeImport } from '../importer/service.js';
import type { JobQueue } from '../jobs/queue.js';
import type { Logger } from '../obs/logger.js';
import { queueDepth, registry } from '../obs/metrics.js';
import type { PlaneClient } from '../plane/types.js';
import { mutateSandbox, seedSandbox } from '../sandbox/seed.js';

export interface AppDeps {
  db: Db; gh: GitHubClient; plane: PlaneClient; queue: JobQueue; log: Logger;
  config: Pick<Config, 'GITHUB_MODE' | 'PLANE_MODE'> & { API_KEY?: string; RATE_LIMIT_PER_MINUTE?: number };
  isShuttingDown?: () => boolean;
}

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)).replace(`${path.sep}dist${path.sep}`, path.sep), '../../web');

// Inputs become URL path segments for GitHub and Plane, so they are allow-listed, not just length-checked.
const repo = z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/, 'owner/name').refine((s) => !s.includes('..'), 'owner/name');
const slug = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const projectId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const optionsSchema = z.object({
  includeClosed: z.boolean().default(true),
  onExisting: z.enum(['skip', 'update']).default('skip'),
  userMap: z.record(z.string().regex(/^[A-Za-z0-9-]{1,39}$/), z.string().min(1).max(254)).refine((m) => Object.keys(m).length <= 1000, 'at most 1000 users').default({}),
  autoMatchUsers: z.boolean().default(true),
  since: z.iso.datetime().optional(),
}).strict();
const createBody = z.object({ repo, workspaceSlug: slug, projectId, dryRun: z.boolean().default(false), options: optionsSchema.default(() => optionsSchema.parse({})) }).strict();

/** Health and metrics, served by every role so workers are probed and scraped too. */
function registerOps(app: FastifyInstance, db: Db, queue: JobQueue, isShuttingDown: () => boolean = () => false) {
  app.get('/healthz', async () => ({ ok: true }));
  // Not ready while draining, so a load balancer stops sending traffic before the process exits.
  app.get('/readyz', async (_req, reply) => {
    if (isShuttingDown()) return reply.status(503).send({ ok: false, reason: 'shutting_down' });
    await db.query('SELECT 1');
    return { ok: true };
  });
  app.get('/metrics', async (_req, reply) => {
    for (const [status, n] of Object.entries(await queue.depth())) queueDepth.set({ status }, n);
    return reply.type(registry.contentType).send(await registry.metrics());
  });
}

export function buildOpsApp(deps: Pick<AppDeps, 'db' | 'queue' | 'log' | 'isShuttingDown'>) {
  const app = Fastify({ loggerInstance: deps.log, disableRequestLogging: true });
  registerOps(app as unknown as FastifyInstance, deps.db, deps.queue, deps.isShuttingDown);
  return app;
}

export function buildApp(deps: AppDeps) {
  const { db, gh, plane, queue, config } = deps;
  const app = Fastify({ loggerInstance: deps.log, genReqId: () => randomUUID(), bodyLimit: 256 * 1024 });

  // Accept an empty body with a JSON content type (common in clients) instead of a 400.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (body === '') return done(null, undefined);
    try { done(null, JSON.parse(body as string)); } catch (err) { Object.assign(err as Error, { statusCode: 400 }); done(err as Error, undefined); }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof z.ZodError) return reply.status(400).send({ error: 'bad_request', issues: err.issues });
    if (err instanceof AppError) return reply.status(err.httpStatus).send({ error: err.code, message: err.message, details: err.details });
    if (err instanceof RemoteError) return reply.status(err.retryable ? 503 : 502).send({ error: `${err.api}_error`, status: err.status, message: err.message });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.status(status).send({ error: 'bad_request', message: (err as Error).message });
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: 'internal', requestId: req.id });
  });

  // Per-client fixed-window rate limit on /v1. In-memory per instance:
  // shortcut: limits multiply by replica count; move to Redis or the gateway when running several API pods.
  const limit = config.RATE_LIMIT_PER_MINUTE ?? 300;
  const windows = new Map<string, { count: number; resetAt: number }>();
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/v1/')) return;
    const now = Date.now();
    if (windows.size > 10_000) for (const [k, w] of windows) if (w.resetAt <= now) windows.delete(k);
    // Keyed by client IP: an Authorization header is attacker-chosen until it has been verified, so keying
    // on it would let a caller dodge the limit (and grow this map) by rotating fake values.
    const key = req.ip;
    const max = limit;
    // Fail closed rather than grow without bound under a flood of distinct addresses.
    if (!windows.has(key) && windows.size >= 10_000) { reply.header('retry-after', 60); return reply.status(429).send({ error: 'rate_limited' }); }
    const w = windows.get(key);
    if (!w || w.resetAt <= now) { windows.set(key, { count: 1, resetAt: now + 60_000 }); return; }
    if (++w.count > max) {
      reply.header('retry-after', Math.ceil((w.resetAt - now) / 1000));
      return reply.status(429).send({ error: 'rate_limited' });
    }
  });

  app.addHook('onSend', async (_req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    // Only honoured over HTTPS (behind the TLS-terminating proxy); harmless on plain HTTP.
    reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('cache-control', 'no-store');
  });

  if (config.API_KEY) {
    const expected = Buffer.from(config.API_KEY);
    app.addHook('onRequest', async (req, reply) => {
      if (!req.url.startsWith('/v1/')) return;
      const got = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer /, ''));
      if (got.length !== expected.length || !timingSafeEqual(got, expected)) return reply.status(401).send({ error: 'unauthorized' });
    });
  }

  // x-actor is self-reported by the caller (one shared API key, so no user identity yet).
  const headerToken = z.string().max(200).regex(/^[\w.@:+-]+$/, 'only letters, digits and . @ : + - _');
  const actorOf = (h: Record<string, unknown>) => (h['x-actor'] === undefined ? 'api' : headerToken.parse(h['x-actor']));
  const idemOf = (h: Record<string, unknown>) => (h['idempotency-key'] === undefined ? undefined : headerToken.parse(h['idempotency-key']));
  const idParam = z.object({ id: z.uuid() });

  registerOps(app as unknown as FastifyInstance, db, queue, deps.isShuttingDown);
  // The UI's inline script and style are allowed by hash only, so injected markup cannot run scripts.
  const ui = readFile(path.join(webDir, 'index.html'), 'utf8').then((html) => {
    const hash = (re: RegExp) => `'sha256-${createHash('sha256').update(re.exec(html)?.[1] ?? '').digest('base64')}'`;
    const csp = `default-src 'none'; script-src ${hash(/<script>([\s\S]*?)<\/script>/)}; style-src ${hash(/<style>([\s\S]*?)<\/style>/)}; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
    return { html, csp };
  });
  app.get('/', async (_req, reply) => {
    const { html, csp } = await ui;
    return reply.type('text/html').header('content-security-policy', csp).send(html);
  });

  /** Checks access on both sides before a long import starts. Read-only. */
  app.post('/v1/preflight', async (req) => {
    const body = createBody.pick({ repo: true, workspaceSlug: true, projectId: true }).parse(req.body);
    const repoInfo = await gh.getRepo(body.repo);
    const [states, members] = await Promise.all([plane.listStates(body.workspaceSlug, body.projectId), plane.listMembers(body.workspaceSlug)]);
    return { ok: true, github: repoInfo, plane: { states: states.length, members: members.length }, modes: { github: config.GITHUB_MODE, plane: config.PLANE_MODE } };
  });

  app.post('/v1/imports', async (req, reply) => {
    const body = createBody.parse(req.body);
    const { import: imp, replayed } = await createImport(db, queue, { ...body, actor: actorOf(req.headers), idempotencyKey: idemOf(req.headers) });
    return reply.status(replayed ? 200 : 202).send(await getImportReport(db, imp.id));
  });

  app.get('/v1/imports', async (req) => {
    const { limit: n } = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }).parse(req.query);
    const { rows } = await db.query('SELECT id, repo, workspace_slug, project_id, dry_run, status, phase, page, error, created_at, finished_at FROM imports ORDER BY created_at DESC LIMIT $1', [n]);
    return { items: rows };
  });

  app.get('/v1/imports/:id', async (req) => {
    const { id } = idParam.parse(req.params);
    return (await getImportReport(db, id)) ?? Promise.reject(notFound(`import ${id}`));
  });

  app.get('/v1/imports/:id/failures', async (req) => {
    const { id } = idParam.parse(req.params);
    const { rows } = await db.query('SELECT kind, source_id, source_ref, error, at FROM import_failures WHERE import_id=$1 ORDER BY at LIMIT 500', [id]);
    return { items: rows };
  });

  app.get('/v1/imports/:id/audit', async (req) => {
    const { id } = idParam.parse(req.params);
    const { rows } = await db.query('SELECT id, action, actor, detail, at FROM audit_log WHERE import_id=$1 ORDER BY id', [id]);
    return { items: rows };
  });

  app.post('/v1/imports/:id/cancel', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    await cancelImport(db, id, actorOf(req.headers));
    return reply.status(202).send(await getImportReport(db, id));
  });

  app.post('/v1/imports/:id/resume', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    await resumeImport(db, queue, id, actorOf(req.headers));
    return reply.status(202).send(await getImportReport(db, id));
  });

  if (config.GITHUB_MODE === 'sandbox' && config.PLANE_MODE === 'sandbox') {
    app.post('/v1/sandbox/seed', async (req) => {
      const body = z.object({
        repo: repo.default('acme/widgets'), workspaceSlug: slug.default('acme'), projectId: projectId.default('proj-1'),
        issues: z.number().int().min(1).max(20_000).default(120), commentsPerIssue: z.number().min(0).max(50).default(3),
        prRate: z.number().min(0).max(1).default(0.15), closedRate: z.number().min(0).max(1).default(0.4),
        includeReject: z.boolean().default(true), seed: z.number().int().default(42),
      }).parse(req.body ?? {});
      return { ...body, created: await seedSandbox(db, body) };
    });

    app.post('/v1/sandbox/mutate', async (req) => {
      const body = z.object({ repo: repo.default('acme/widgets') }).parse(req.body ?? {});
      return (await mutateSandbox(db, body.repo)) ?? Promise.reject(notFound(`sandbox repo ${body.repo}`));
    });

    /** What landed in the sandbox Plane project, for the demo UI. */
    app.get('/v1/sandbox/projects/:projectId/work-items', async (req) => {
      const { projectId: p } = z.object({ projectId }).parse(req.params);
      const { rows } = await db.query(
        `SELECT w.sequence_id, w.name, s.name AS state, w.external_id, w.created_by,
                (SELECT count(*)::int FROM sbx_plane_comments c WHERE c.work_item_id=w.id) AS comments,
                (SELECT array_agg(l.name ORDER BY l.name) FROM sbx_plane_labels l WHERE l.id = ANY(w.labels)) AS labels,
                (SELECT url FROM sbx_plane_links k WHERE k.work_item_id=w.id LIMIT 1) AS link
         FROM sbx_plane_work_items w LEFT JOIN sbx_plane_states s ON s.id=w.state WHERE w.project_id=$1 ORDER BY w.sequence_id LIMIT 500`, [p]);
      return { items: rows };
    });
  }

  return app;
}
