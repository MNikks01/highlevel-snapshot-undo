# 02. Technical Design: versioned snapshot pushes with drift-aware revert

## Scope

A standalone add-on on the HighLevel API v2, using an agency token. It versions the assets a snapshot carries into sub-accounts and reverts a push per sub-account. Asset types: custom fields, custom values and tags (writable in live mode), and workflows (read-only in live mode, writable in sandbox).

## Flow and data model

```
POST /v1/pushes {snapshotId, locationIds}      ─► pushes(capturing_before) + 1 checkpoint job per sub-account
   capture jobs done                            ─► pushes(ready_to_push)
   [agency pushes the snapshot in HighLevel]
POST /v1/pushes/:id/complete                    ─► pushes(capturing_after) + 1 checkpoint job per sub-account
   capture jobs done                            ─► pushes(captured)
GET  /v1/pushes/:id/diff                        ─► per sub-account: added / modified (fields) / removed
POST /v1/pushes/:id/reverts {dryRun, force, locationIds?}  ─► reverts + 1 job per sub-account
GET  /v1/reverts/:id   /steps                   ─► per sub-account status and per-asset journal
```

| Table | Purpose |
|---|---|
| `checkpoints`, `checkpoint_assets` | Immutable copy of every asset, with a hash of its defining fields (ids and timestamps excluded) |
| `reverts`, `revert_locations` | One revert and its per-sub-account status (`completed`, `needs_attention`, `failed`) |
| `revert_steps` | The per-asset journal: change, action, status (`planned`, `pending`, `done`, `skipped`), new id, detail |
| `jobs` | Postgres queue with leases, fencing, backoff and dead-letter (the same engine as the sibling projects) |
| `audit_log` | Every state change, with actor |

**Capture** reads every type first, then writes the copy, flips the checkpoint to ready and advances the push in one transaction, so a retried capture never leaves half a checkpoint. The push only moves forward once every sub-account's checkpoint is ready. If any capture fails terminally, the push fails with the reason.

## Diff

Assets match by id within a sub-account. A hash compares only the defining fields (canonical JSON with sorted keys):
- **added:** in after, not before
- **modified:** in both with different hashes, listing the differing fields
- **removed:** in before, not after

The result is ordered deletions first (to free names), then restores, then re-creations.

## Revert decision per asset (against the current state, read fresh)

| Change | Current state in the sub-account | Action |
|---|---|---|
| added | missing | none (already gone) |
| added | equals the post-push version | **delete** |
| added | edited since the push | **conflict:** skipped and reported (`force` deletes) |
| modified | equals the pre-push version | none |
| modified | equals the post-push version | **restore** the pre-push fields |
| modified | edited since the push | **conflict** (`force` restores) |
| modified | deleted since the push | conflict (`force` re-creates) |
| removed | the same id or an identical same-named asset exists | none |
| removed | a different asset with that name exists | conflict (`force` overwrites it) |
| removed | missing | **re-create** (new id) |
| any | the type has no write endpoint (live workflows) | **manual:** reported with the fields to fix |

A sub-account ends as `completed`, or `needs_attention` if any step was a conflict or manual. The revert rolls up as `failed` if any sub-account failed, then `needs_attention`, otherwise `completed`.

## Idempotency and crash safety

- **Journal before write:** each write is recorded as `pending` before the call and `done` after it. A retry skips `done` steps and re-decides `pending` ones against the fresh state. Deletes and restores are naturally idempotent. A `pending` re-creation is first looked up by name and hash, so a create whose response was lost is adopted, not duplicated.
- **Requests:** `Idempotency-Key` on pushes and reverts. Only one non-dry revert per push may be active (a partial unique index). Dry runs can run alongside.
- **Fan-out:** one job per sub-account, so one bad account fails alone with its reason, and `POST …/reverts {locationIds: [...]}` re-runs just those.
- **Attempt budget:** each attempt that completes a step refreshes it, so `JOB_MAX_ATTEMPTS` counts attempts without progress.
- **Leases:** heartbeats at a third of the lease, fencing on `locked_by`, and a reaper for expired leases.
- **Shutdown:** readiness flips to 503, HTTP drains, jobs stop at the next asset boundary and hand themselves back to the queue, with a deadline of `SHUTDOWN_TIMEOUT_MS`.

## Failure handling

| Situation | Handling |
|---|---|
| 5xx or network error on a read | Retried in the client, 3 times with jittered backoff |
| 5xx or lost response on a write | Job retry with backoff, resolved through the journal |
| 429 | Job deferred until `retry-after`, without spending an attempt |
| 401/403/404 on a sub-account | Terminal for that sub-account, with the reason recorded |
| 501 (type not writable) | Never retried. The step is reported as manual |

## Security

- The token comes from the environment and is redacted in logs. Live mode refuses to start without `API_KEY`, and bearer tokens are compared in constant time.
- Ids are allow-listed by regex (they become URL path segments). At most `MAX_LOCATIONS` per request and no duplicates. Strict schemas reject unknown fields.
- Per-caller rate limit, security headers, a CSP with script and style hashes for the UI, and a 256 KB body limit.
- CI: `npm audit`, CodeQL and a Trivy image scan.

## Observability

- **Logs:** pino JSON with trace ids.
- **Traces:** OpenTelemetry spans per job and per HighLevel call.
- **Prometheus metrics:** `checkpoints_total`, `revert_steps_total{asset_type,action,status}`, `revert_locations_total`, `location_job_duration_seconds`, `remote_requests_total`, `rate_limit_deferrals_total`, `job_attempts_total`, `job_queue_depth`.

## Honest limits

1. **Pushes run in HighLevel.** If someone pushes without registering first, there is no "before" checkpoint. A scheduled nightly capture would narrow that gap, but it isn't built.
2. **A re-created asset gets a new id.** For a custom field, HighLevel drops the contact values stored in the deleted field, and re-creating the field doesn't bring them back. References to the old id (in workflows or forms) are not repaired.
3. **The live endpoints and envelopes** (`/locations/{id}/customFields` and so on) are from the docs index. They're not yet confirmed with a real token.
4. **Conflict detection compares content.** A client edit that happens to restore the exact post-push value is treated as unchanged.

## Alternatives considered

- **Re-push the old snapshot version:** not possible through the API, and it would overwrite client edits. The diff plus drift check is the safer primitive.
- **One job per revert** instead of one per sub-account: simpler, but one slow or broken account would block all the others, and there would be no per-account retry.
