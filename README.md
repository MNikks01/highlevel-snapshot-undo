# 03. Implementation & Demo Guide: HighLevel snapshot undo

Versions every snapshot push across client sub-accounts and shows what it changed in each one. It reverts a push in one click, and assets the client edited since the push are skipped and reported, not overwritten. Built as a standalone add-on, because HighLevel is closed source. **Docs:** [01 Product Opportunity Brief](docs/01-product-opportunity-brief.md) · [02 Technical Design](docs/02-technical-design.md) · this page.

**Team fit is not confirmed.** I believe snapshots belong to the Workflows team (Sr. SDE Fullstack, India Remote), but the posting doesn't say so.

## What is implemented

- **Versioning:** before and after checkpoints per sub-account, as fan-out capture jobs. The push lifecycle is `capturing_before → ready_to_push → capturing_after → captured`.
- **Diff:** added, modified (with field names) and removed assets, per sub-account.
- **Revert:** one job per sub-account, with a dry-run plan, drift detection (conflict or manual), `force`, re-running only selected sub-accounts, and a per-asset journal with crash recovery.
- **Platform:** Postgres job queue (leases, fencing, backoff, dead-letter, rate-limit deferral), audit log, JSON logs with trace ids, Prometheus `/metrics`, OpenTelemetry traces, API key, rate limit, CSP, graceful shutdown.
- **Runs without credentials:** the sandbox agency in Postgres simulates HighLevel's push (overwrite by name, add, remove), client edits and injected failures.
- **Minimal UI** (`/`): seed → register → run push → client edit → plan → revert.

**Live mode limits:** it reverts custom fields, custom values and tags. It reports workflow changes for a manual fix, since there is no public write endpoint. It does not cover funnels, forms, calendars or pipelines. Pushes themselves still happen in HighLevel, because the API can't trigger them. The live endpoints are **not yet tested with a real token**.

## Run it locally

```bash
npm ci
npm run dev            # http://localhost:3000, then use the buttons in order
```

Full stack (Postgres 16, API, 2 workers, Jaeger at :16686):

```bash
docker compose up --build -d                  # API_PORT=3088 if 3000 is taken
BASE=http://localhost:3000 scripts/smoke.sh
```

Checks: `npm run check` (lint, typecheck, tests) and `npm run chaos -- 300 0.2`. Settings are in [.env.example](.env.example).

## Test results (2026-11-29, local machine)

| Check | Result |
|---|---|
| Unit, integration and API tests (Vitest, embedded Postgres) | **22 passed**. Covers the diff and hashing, a full revert back to the exact baseline, client edits skipped then forced, a second revert finding nothing to do, a dry run writing nothing, 20% faults plus lost write responses, a lost re-create response adopted by name, read-only workflows flagged as manual, one inaccessible sub-account failing alone, capture failure, lifecycle guards, one active revert, shutdown hand-back, HTTP client envelopes, 404, 429 and 501, and the API (idempotency, validation, auth, rate limit, CSP) |
| Chaos: 300 sub-accounts, 4 workers, **20%** of calls failing plus 10% of writes with lost responses, 30 sub-accounts edited by the client, one worker stopped mid-revert | Two runs, both passed. Every sub-account ended at exactly the expected state: 270 at their baseline, and 30 at their baseline plus only the client's edits. 0 pending steps. In one run, 1 sub-account ran out of attempts (8 in a row without progress). Re-reverting just that sub-account finished it |
| `scripts/smoke.sh` against the built service (embedded Postgres), 20 sub-accounts | Passed. The plan and the revert matched (59 deletes, 79 restores, 20 re-creates). loc_002's two client edits were reported as conflicts and kept |

All numbers come from **synthetic sandbox data**. They show the engine is correct under failure, not how HighLevel behaves in production.

## Known limitations and next steps

1. **Live endpoints unconfirmed.** Next: test with a Marketplace app token on a test agency, and confirm the response envelopes.
2. **Unregistered pushes have no "before" checkpoint.** Next: a scheduled capture of every sub-account.
3. **Re-created custom fields get new ids and lose the contact data stored in them.** References in workflows aren't repaired.
4. **Only 4 asset types.** Workflows are read-only in live mode.
5. **One shared API key, and the rate limit is in-memory per instance.** Per-user OAuth and a gateway limiter would come before multi-tenant use.
6. **Not pushed, deployed or shared anywhere.**
