import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/app.js';
import { loadConfig } from '../src/config.js';
import { log, setup } from './helpers.js';

async function app(extra: { API_KEY?: string; RATE_LIMIT_PER_MINUTE?: number; shuttingDown?: boolean } = {}) {
  const t = await setup();
  const a = buildApp({ db: t.db, gh: t.gh, plane: t.plane, queue: t.queue, log, config: { GITHUB_MODE: 'sandbox', PLANE_MODE: 'sandbox', ...extra }, isShuttingDown: () => !!extra.shuttingDown });
  return { ...t, a };
}
const body = { repo: 'acme/widgets', workspaceSlug: 'acme', projectId: 'proj-1' };

describe('API', () => {
  it('seeds, imports, replays the same Idempotency-Key and reports', async () => {
    const { a, drain } = await app();
    expect((await a.inject({ method: 'POST', url: '/v1/sandbox/seed', payload: { issues: 15 } })).statusCode).toBe(200);
    expect((await a.inject({ method: 'POST', url: '/v1/preflight', payload: body })).json()).toMatchObject({ ok: true, plane: { states: 5 } });
    const first = await a.inject({ method: 'POST', url: '/v1/imports', payload: body, headers: { 'idempotency-key': 'k-1', 'x-actor': 'dana' } });
    expect(first.statusCode).toBe(202);
    const replay = await a.inject({ method: 'POST', url: '/v1/imports', payload: body, headers: { 'idempotency-key': 'k-1' } });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().id).toBe(first.json().id);
    await drain();
    const r = (await a.inject({ url: `/v1/imports/${first.json().id}` })).json();
    expect(r).toMatchObject({ status: 'completed', actor: 'dana' });
    expect(r).not.toHaveProperty('idempotency_key');
    const audit = (await a.inject({ url: `/v1/imports/${r.id}/audit` })).json().items.map((x: { action: string }) => x.action);
    expect(audit).toEqual(['import.requested', 'import.completed']);
    expect((await a.inject({ method: 'POST', url: `/v1/imports/${r.id}/cancel` })).statusCode).toBe(409);
    expect((await a.inject({ method: 'POST', url: `/v1/imports/${r.id}/resume` })).statusCode).toBe(409);
    const items = (await a.inject({ url: '/v1/sandbox/projects/proj-1/work-items' })).json().items;
    expect(items.length).toBeGreaterThan(0);
  });

  it('rejects path-like and unknown input', async () => {
    const { a } = await app();
    for (const payload of [{ ...body, repo: '../etc' }, { ...body, repo: 'a/b/c' }, { ...body, projectId: 'x/../y' }, { ...body, extra: 1 }, { ...body, options: { onExisting: 'delete' } }]) {
      expect((await a.inject({ method: 'POST', url: '/v1/imports', payload })).statusCode).toBe(400);
    }
    expect((await a.inject({ method: 'POST', url: '/v1/imports', payload: body, headers: { 'x-actor': '<script>' } })).statusCode).toBe(400);
    expect((await a.inject({ url: '/v1/imports/not-a-uuid' })).statusCode).toBe(400);
    expect((await a.inject({ url: '/v1/imports/00000000-0000-4000-8000-000000000000' })).statusCode).toBe(404);
  });

  it('requires the API key when set, but not for health checks', async () => {
    const { a } = await app({ API_KEY: 'k'.repeat(32) });
    expect((await a.inject({ url: '/v1/imports' })).statusCode).toBe(401);
    expect((await a.inject({ url: '/v1/imports', headers: { authorization: `Bearer ${'k'.repeat(31)}x` } })).statusCode).toBe(401);
    expect((await a.inject({ url: '/v1/imports', headers: { authorization: `Bearer ${'k'.repeat(32)}` } })).statusCode).toBe(200);
    expect((await a.inject({ url: '/healthz' })).statusCode).toBe(200);
  });

  it('rate limits per caller and sets security headers and CSP', async () => {
    const { a } = await app({ RATE_LIMIT_PER_MINUTE: 3 });
    const codes = [];
    // A different (fake) Authorization header on each call must not open a fresh bucket.
    for (let i = 0; i < 4; i++) codes.push((await a.inject({ url: '/v1/imports', headers: { authorization: `Bearer fake-${i}` } })).statusCode);
    expect(codes).toEqual([200, 200, 200, 429]);
    const home = await a.inject({ url: '/' });
    expect(home.headers['content-security-policy']).toMatch(/script-src 'sha256-[^']+'/);
    expect(home.headers['x-frame-options']).toBe('DENY');
    expect(home.headers['x-content-type-options']).toBe('nosniff');
  });

  it('reports not ready while shutting down', async () => {
    const { a } = await app({ shuttingDown: true });
    expect((await a.inject({ url: '/readyz' })).statusCode).toBe(503);
    expect((await a.inject({ url: '/metrics' })).body).toContain('job_queue_depth');
  });

  it('refuses live Plane mode without credentials or an API key', () => {
    expect(() => loadConfig({ PLANE_MODE: 'live' })).toThrow(/PLANE_API_KEY/);
    expect(() => loadConfig({ PLANE_MODE: 'live', PLANE_API_KEY: 'x' })).toThrow(/API_KEY is required/);
    expect(loadConfig({ PLANE_MODE: 'live', PLANE_API_KEY: 'x', ROLE: 'worker' }).PLANE_MODE).toBe('live');
  });
});
