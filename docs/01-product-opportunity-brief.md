# 01. Product Opportunity Brief: full GitHub import into Plane, including comments

**Target:** Plane (open-source project management), importers. **Team fit:** Software Engineer, Backend (Node.js), India. The posting names importers, queues and workers with retries, idempotency and backpressure.
**Status of the feature (checked 2026-11-28):** requested on the Plane forum. I found no shipped GitHub importer that brings comments.

## The problem

Teams moving from GitHub Issues to Plane want their history, not just titles. An issue's comments hold the decisions: why a bug was closed, what was tried, who agreed to what. An import that drops them leaves a team with two places to look, so GitHub stays open "for the history" and the move never really finishes.

Imports also run for a long time against two rate-limited APIs. Plane documents 60 requests a minute per key, so 1,000 issues with 3,000 comments is over an hour of writes. Long jobs fail halfway. If a re-run then duplicates everything, people stop trusting the importer.

## Evidence

| Signal | Source |
|---|---|
| "Full imports of GitHub issues including comments": a top forum request, where the requester wrote their own script | [forum.plane.so/t/full-imports-of-github-issues-including-comments/119](https://forum.plane.so/t/full-imports-of-github-issues-including-comments/119) |
| Plane's Jira importer brings comments, so the gap is GitHub-specific | Plane importer docs. This is my inference from the docs, not a statement by Plane |
| Import jobs reported stuck in `TRANSFORMING`, with no visible reason | [makeplane/plane#9762](https://github.com/makeplane/plane/issues/9762) |
| The public API has what an external importer needs: work items and comments with `external_id` / `external_source`, and a settable `created_by` | [developers.plane.so/api-reference](https://developers.plane.so/api-reference/introduction) |

What is *not* evidence: I don't know how many Plane users import from GitHub, or how much the missing comments slow their move. That impact is reasoned, not measured.

## Proposed feature

```
Preflight ──► Dry run report ──► Import: labels ► issues ► comments ──► Re-run any time
 check both     counts, unmapped     resumable, page checkpoints,       picks up new items,
 tokens         GitHub users         rate-limit aware                   never duplicates
```

1. **Bring everything:** issues with their comments in the original order, labels (reusing Plane labels with the same name), open, closed and not-planned states, assignees, and a link back to GitHub on every item.
2. **Keep authorship honest:** issues get `created_by` when the GitHub user maps to a Plane member. The API can't set a comment's author or any timestamp, so each comment starts with "@login commented on GitHub on date". Unmapped users are listed in the report.
3. **Survive failure:** it checkpoints after every page, retries with backoff, and parks the job (rather than failing it) while a rate limit resets. It recovers when Plane saves an item but the reply is lost.
4. **Re-runs are safe:** GitHub ids map to Plane ids, so a second run creates only what is new. Pages that haven't changed cost a free 304 against GitHub. Overwriting edited items happens only when the user asks for it.
5. **Report, don't hide:** items Plane rejects are listed with the reason, and the rest of the import carries on.

## Why Plane should care

- **Migration is the top of the funnel.** A team that can bring its full GitHub history over can switch completely.
- **The reliability work is the hard part.** Correctness under partial failure, rate limits and re-runs is exactly what issue #9762 shows is missing today.
- **It is built only on Plane's public API.** It can run as a standalone tool now, or the engine can move into Plane's importer service.

## Why this is worth building

It is pick 3 in my research (Part 14, score 7.75 of 10), with real public demand and an open hiring role whose posting lists exactly these skills. It also shows the patterns that role asks for: idempotent jobs, leases, checkpoints, rate-limit handling and observability. Plane is open source, so the next step is a design comment on the forum thread before offering a contribution.
