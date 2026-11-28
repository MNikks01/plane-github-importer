import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

export const importsTotal = new client.Counter({
  name: 'imports_total', help: 'Imports by final status', labelNames: ['status', 'dry_run'] as const, registers: [registry],
});

export const itemsTotal = new client.Counter({
  name: 'import_items_total', help: 'Imported items by kind and outcome', labelNames: ['kind', 'outcome'] as const, registers: [registry],
});

export const pageDuration = new client.Histogram({
  name: 'import_page_duration_seconds', help: 'Wall time to process one GitHub page', labelNames: ['phase'] as const,
  buckets: [0.1, 0.5, 1, 5, 15, 30, 60, 120, 300], registers: [registry],
});

export const remoteRequests = new client.Counter({
  name: 'remote_requests_total', help: 'Calls to GitHub and Plane (or sandboxes) by operation and result', labelNames: ['api', 'op', 'result'] as const, registers: [registry],
});

export const rateLimitDeferrals = new client.Counter({
  name: 'rate_limit_deferrals_total', help: 'Jobs parked until a rate limit window resets', labelNames: ['api'] as const, registers: [registry],
});

export const githubRemaining = new client.Gauge({
  name: 'github_rate_limit_remaining', help: 'Last seen x-ratelimit-remaining from GitHub', registers: [registry],
});

export const jobAttempts = new client.Counter({
  name: 'job_attempts_total', help: 'Job attempts by kind and outcome', labelNames: ['kind', 'outcome'] as const, registers: [registry],
});

export const queueDepth = new client.Gauge({
  name: 'job_queue_depth', help: 'Jobs by status (sampled on scrape)', labelNames: ['status'] as const, registers: [registry],
});
