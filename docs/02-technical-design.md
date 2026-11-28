# 02. Technical Design: resumable, idempotent GitHub → Plane importer

## Scope

An external service on the public APIs of GitHub (read-only) and Plane. It imports one repository's labels, issues, comments, state and links into one Plane project. Pull requests are skipped (the issues API returns them too). Attachments, reactions, milestones and issue-to-issue links are out of scope.

## Architecture

```
            ┌──────────── API (Fastify) ─────────────┐
 client ──► │ POST /v1/imports  (Idempotency-Key)    │──► Postgres: imports, jobs (same tx)
            │ GET  /v1/imports/:id  /failures /audit │
            │ POST /v1/imports/:id/cancel  /resume   │
            └────────────────────────────────────────┘
 worker(s) ──claim (FOR UPDATE SKIP LOCKED, lease)──► runImport ──► GitHub client ──► api.github.com
                                                          │       └► Plane client  ──► api.plane.so
                                                          └► id_map, page_etags, import_failures, audit_log
```

API and worker are the same image with `ROLE=api|worker|all`. In sandbox mode, both GitHub and Plane are fakes in Postgres with fault injection. `GITHUB_MODE` and `PLANE_MODE` switch independently, so a real public repo can be imported into a sandbox Plane with no Plane key.

## The import run

Phases run in order: **labels → issues → comments**. Each phase walks GitHub pages sorted by creation time, ascending, so page N stays stable while the repo grows. Comments come from the repository-wide endpoint (`/issues/comments`, 100 per request) rather than one request per issue. That is about 30 times fewer GitHub calls for a typical repo, and Plane receives comments in their original order.

After each page, one transaction:
1. checks that this worker still holds the job lease (`SELECT … FOR UPDATE` on the job), else stops;
2. moves the checkpoint (`phase`, `page`) and the page's counters;
3. stores the page's ETag (only if no item on the page failed);
4. resets the job's attempt counter, because progress was made.

A crash, deploy or retry therefore redoes at most one page. Redoing a page is safe because of the id map.

## Idempotency: the id map

`id_map (target, kind, source_id) → plane_id`, where kind is label, issue, comment or link. GitHub ids are global, and the target is `workspace/project`.

| Map state | Action |
|---|---|
| `done` | Skip, or PATCH when `onExisting=update` and GitHub's `updated_at` changed |
| none | Insert a `pending` row, create in Plane (with `external_id`, `external_source=github`), then mark it `done` with the Plane id |
| `pending` | The create was sent but its result never recorded (crash or lost response). Look the item up in Plane by external id first, and create only if it is missing |
| create → 409 | Plane already has this external id: adopt that object (id from the 409 body, or a lookup) |

The engine never assumes Plane deduplicates. The map is the guarantee, and Plane's external id is the recovery path. Only one non-dry import per project can be active (a partial unique index), so two imports can't race on the same map.

Within one import, a retried page keeps an item's outcome as "created" rather than downgrading it to "unchanged", so the final report (computed from the map) is exact.

## Rate limits and failures

| Situation | Handling |
|---|---|
| GitHub primary limit (`x-ratelimit-remaining`, `-reset`) | Stop at `GITHUB_MIN_REMAINING` (default 50) instead of draining the token. Throw `RateLimitedError(reset)` |
| GitHub secondary limit (403/429 + `retry-after`) | Wait at least `retry-after`, or 60 s if the header is missing |
| Plane (60 requests/min, `X-RateLimit-*`, 429) | Requests are paced evenly (55/min by default). When the window is used up or a 429 arrives, wait for the reset |
| Waits of 10 s or less | Slept inline (the lease heartbeat keeps running) |
| Longer waits | The job is **deferred**: re-queued with `run_at = reset` and the attempt handed back, so waiting never uses up the failure budget |
| Transient errors on reads (5xx, network) | Retried in the client, 3 times with jittered backoff |
| Transient errors on writes | Not retried blindly. The job retries with backoff, and the `pending` row decides what to do |
| 401/403 from either API, missing repo or project | Terminal. The import is marked failed with the reason, after 1 attempt |
| Other 4xx on one item | Recorded in `import_failures`. The import continues |
| `JOB_MAX_ATTEMPTS` | Counts attempts without durable progress, not attempts over a multi-hour import |

ETags: on later runs, each page is requested with `If-None-Match`. A 304 is free against GitHub's quota and skips the page. A 304 has no `Link` header, so the next page is tried, and an empty page ends the phase. ETags are keyed by the options hash, so a page processed with `onExisting=skip` is not skipped by a later `update` run.

## Concurrency, shutdown, cancel

- **Leases and fencing:** workers claim with `SKIP LOCKED` and heartbeat at a third of the lease. Every checkpoint is fenced on `locked_by`. Expired leases are reaped and re-queued.
- **Graceful shutdown:** readiness flips to 503 first, then HTTP drains. Running imports stop at their next safe point (every 20 items) and hand their job straight back to the queue. A hard kill falls back to lease expiry. There is a deadline of `SHUTDOWN_TIMEOUT_MS`.
- **Cancel:** sets a flag that is checked at safe points. **Resume:** re-queues a failed or cancelled import from its checkpoint.

## Content and authorship

Issue and comment bodies use GitHub's `body_html` (`Accept: application/vnd.github.full+json`), which GitHub renders and sanitizes. Everything the importer adds (author, date, links) is HTML-escaped. Plane's API can't back-date items or set a comment's author, so both go into the content. Users map by an explicit `userMap` (login → member id or email) and, optionally, by display name.

## Security

- Tokens come from the environment only and are redacted in logs. Request input is never used as a base URL (no SSRF path).
- The repo, workspace and project inputs are allow-listed by regex, since they become URL path segments.
- Live Plane mode refuses to start without `API_KEY`. Bearer tokens are compared in constant time.
- Per-caller rate limit on `/v1`, security headers, a CSP with script and style hashes for the UI, a 256 KB body limit, and strict schemas (unknown fields are rejected).
- CI: `npm audit`, CodeQL and a Trivy image scan.

## Observability

- **Logs:** pino JSON with `trace_id` on every line.
- **Traces:** OpenTelemetry spans per job, page and remote call.
- **Prometheus metrics:** `import_items_total{kind,outcome}`, `remote_requests_total{api,op,result}`, `rate_limit_deferrals_total`, `github_rate_limit_remaining`, `import_page_duration_seconds`, `job_attempts_total`, `job_queue_depth`.
- **Audit log** per import: requested, cancel, resume, completed or failed.

## What is verified and what is assumed

- **Verified in the public docs (2026-11-28):** Plane's base path, the `X-API-Key` header, the 60/min limit and its headers, cursor pagination, work-item and comment create/update with `external_id`, `external_source` and `created_by`. GitHub's rate-limit, ETag and full+json behaviour.
- **Assumed, not yet tested with a real Plane key:** 409 on a duplicate external id, the `?external_id=` lookup and the `/links/` path. None of these is needed for correctness. If the lookup filter is ignored, the client falls back to scanning the project.

## Alternatives considered

- **One request per issue for comments:** simpler, but about 30 times the GitHub calls.
- **Exactly-once through Plane's uniqueness alone:** unverified on Plane Cloud, so the local map comes first.
- **A dedicated queue (RabbitMQ):** Plane runs it, but a Postgres queue keeps this standalone and transactional with the checkpoint. The job interface ports easily.
