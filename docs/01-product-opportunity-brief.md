# 01. Product Opportunity Brief: undo a snapshot update in HighLevel

**Target:** HighLevel Snapshots (agency templates pushed to client sub-accounts).
**Likely team fit:** Sr. SDE (Fullstack), Workflows (India Remote). **This fit is my inference and is not confirmed.** The posting doesn't mention snapshots, so confirm which team owns them before pitching this.
**Status of the feature (checked 2026-11-28):** requested, marked **Planned**, not shipped.

## The problem

Agencies keep one "snapshot" (custom fields, custom values, tags, workflows, funnels and so on) and push updates of it to dozens or hundreds of client sub-accounts. A push overwrites same-named assets in every target account at once. When a push goes wrong (a wrong booking link, a field type change, a workflow step deleted), there is no undo. The agency has to repair every sub-account by hand, often without knowing exactly what the push changed, while clients' automations run on the broken version.

Bulk actions in HighLevel can be reverted. Snapshot pushes, which change far more, cannot.

## Evidence

| Signal | Source |
|---|---|
| "Revert snapshot update like you have with bulk actions": **493 votes**, the highest of the planned items I reviewed, status **Planned** | [ideas.gohighlevel.com/snapshots/p/revert-snapshot-update-like-you-have-with-bulk-actions](https://ideas.gohighlevel.com/snapshots/p/revert-snapshot-update-like-you-have-with-bulk-actions) |
| The public Snapshots API is read-only: list snapshots, push status per location, share link. There is no push endpoint and no way to read a snapshot's contents | [HighLevel API docs: Snapshots](https://marketplace.gohighlevel.com/docs/ghl/snapshots/get-latest-snapshot-push/) |
| Custom fields, custom values and tags have public create, update and delete endpoints per location; workflows can only be listed | HighLevel API v2 docs index |

What is *not* evidence: I have no data on how often pushes go wrong or how long repairs take. The impact below is reasoned, not measured.

## Proposed feature

```
Register push ─► Capture "before" in every sub-account ─► Push (in HighLevel) ─► Capture "after"
                                                                                   │
           Revert, one job per sub-account ◄── Plan (dry run) ◄── Diff per sub-account
           skip and report assets the client edited since the push
```

1. **Version every push.** Before a push, record an immutable checkpoint of each target sub-account. Record another after it.
2. **Show exactly what changed,** per sub-account: assets added, modified (with the field names) and removed.
3. **Revert in one click,** fanned out as one job per sub-account, with per-account status, retries and a dry-run plan first.
4. **Never clobber client work.** If a client edited an asset after the push, the revert skips it and says why, unless the agency explicitly forces it.
5. **Audit everything:** who registered, pushed, planned and reverted, and the outcome per sub-account.

## Why HighLevel should care

- **Agency trust.** Pushing to many accounts is the core agency workflow. Fear of a bad push slows every update.
- **Support load.** "Undo my snapshot" is the kind of request that ends in manual fixes by support.
- **The hard part is backend:** versioning, fan-out across hundreds of accounts, partial failures, and conflict detection against edits made after the push. A naive "re-push the old snapshot" would overwrite client changes.

## What this add-on can and cannot do on the public API

- **Live, fully revertible:** custom fields, custom values, tags.
- **Live, detected but not revertible:** workflows. Changes are shown and flagged "restore manually", because there is no write endpoint.
- **Not covered:** funnels, forms, calendars, pipelines and the other snapshot asset types.
- **Snapshot pushes can't be triggered through the API.** They still happen in HighLevel. The add-on records the state before and after.
- **Sandbox mode** simulates the whole flow, workflows included, to show the intended product.

A native implementation inside HighLevel would version at push time and cover every asset type. This build shows the design and the failure handling on the parts the public API allows.
