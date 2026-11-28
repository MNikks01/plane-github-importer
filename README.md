# 03. Implementation & Demo Guide: GitHub → Plane importer with comments

Imports a GitHub repository's issues, comments, labels, state and links into a Plane project. The import is resumable and rate-limit aware, and re-runs never duplicate anything. It is built as a standalone service on the public APIs of both products. **Docs:** [01 Product Opportunity Brief](docs/01-product-opportunity-brief.md) · [02 Technical Design](docs/02-technical-design.md) · this page.

## What is implemented

- **Import:** labels (reusing existing ones with the same name), issues (state groups for open, completed and not planned, assignees, `created_by` for mapped users), comments in their original order with author and date, and a GitHub link on every item. Pull requests and their comments are skipped and counted.
- **Reliability:** per-page checkpoints fenced on the job lease, an id map with pending-row crash recovery and 409 adoption, read retries, job deferral on rate limits, an attempt budget that counts only attempts without progress, cancel and resume, and a dry run.
- **Re-runs:** pick up new issues and comments. Unchanged pages cost a free 304. `onExisting=update` copies GitHub edits over.
- **Platform:** Postgres job queue, audit log, failure report, JSON logs with trace ids, Prometheus `/metrics`, OpenTelemetry traces, API key auth, rate limiting, CSP, graceful shutdown.
- **Runs without credentials:** sandbox GitHub and sandbox Plane in Postgres, with fault injection. `GITHUB_MODE=live` reads a real repo, and `PLANE_MODE=live` writes to real Plane.
- **Minimal UI** (`/`): seed, dry run, import, simulate GitHub activity, see what landed.

**Not done or not proven:** live Plane mode has **not been run against a real API key**. Three Plane behaviours are assumed from the v2 docs and Plane's source: 409 on a duplicate external id, the `?external_id=` lookup, and the links path. Correctness doesn't depend on them (see doc 02).

## Run it locally

No Docker and no database install. This uses embedded Postgres (PGlite):

```bash
npm ci
npm run dev            # http://localhost:3000, then click "Seed sandbox", "Dry run", "Import"
```

Full stack (Postgres 16, API, 2 workers, Jaeger at :16686):

```bash
docker compose up --build -d                  # API_PORT=3088 if 3000 is taken
BASE=http://localhost:3000 scripts/smoke.sh   # seed → dry run → import → GitHub activity → re-run
```

Checks: `npm run check` (lint, typecheck, tests) and `npm run chaos -- 300 3 0.2`. Settings are in [.env.example](.env.example).

## Test results (2026-11-29, local machine)

| Check | Result |
|---|---|
| Unit, integration and API tests (Vitest, embedded Postgres) | **29 passed**. Covers the full import, a re-run with zero writes and free 304s, edits only with `update`, a lost create response (no duplicate), 409 adoption, 20% faults on both APIs, a rejected item, a GitHub rate limit deferring without spending attempts, cancel then resume, a bad Plane key failing fast with the reason, a dry run, release on shutdown, one import per project, and the HTTP clients' header handling (ETag, Link, retry-after, X-RateLimit, cursors). API: auth, rate limit, input allow-lists, CSP |
| Chaos: 249 issues, 747 comments, 2 workers, **20%** of calls failing on both APIs (plus 10% of writes with lost responses), one worker stopped mid-import | Completed in 27 s. Plane matched GitHub exactly: **249 / 747 / 249 links, 0 duplicates, 0 pending rows** |
| `scripts/smoke.sh` against the built service (embedded Postgres) | Passed. 123 issues, 378 comments and 1 rejected item reported. After the simulated activity, the re-run gave 1 issue updated, 1 created and 1 comment created, with no duplicates |

All numbers come from **synthetic sandbox data**. They show the engine is correct under failure, not how fast a real Plane workspace imports. At Plane's 60/min, plan for roughly one write per second.

## Known limitations and next steps

1. **Live Plane is untested.** Next: run against a self-hosted Plane, confirm the three assumptions, and record the result here.
2. **Plane comments show the importer as their author and the import time as their date.** The real author and date are in the text. A native importer inside Plane could set both.
3. **Attachments, reactions, milestones and cross-issue links are not imported.** GitHub-hosted images in bodies still point at GitHub.
4. **One shared API key, no per-user login.** Tokens come from the environment, one GitHub token and one Plane key per deployment.
5. **The in-memory API rate limit applies per instance.** Use the gateway or Redis when running several API pods.
6. **Not posted on Plane's forum and not pushed anywhere.** That is the next step, after the owner reviews this.
