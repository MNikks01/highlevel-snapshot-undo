import { randomUUID } from 'node:crypto';
import type { Db } from '../db/index.js';
import { conflict, notFound } from '../errors.js';
import type { HighLevelClient } from '../highlevel/types.js';
import type { JobQueue } from '../jobs/queue.js';
import { locationChanges } from './revert.js';

const isUnique = (err: unknown) => (err as { code?: string }).code === '23505';

export interface PushRow { id: string; snapshot_id: string; label: string | null; status: string; error: string | null; actor: string; created_at: string; pushed_at: string | null }

async function audit(db: { query: Db['query'] }, e: { pushId?: string; revertId?: string; locationId?: string; action: string; actor: string; detail?: unknown }) {
  await db.query('INSERT INTO audit_log (push_id, revert_id, location_id, action, actor, detail) VALUES ($1,$2,$3,$4,$5,$6)',
    [e.pushId ?? null, e.revertId ?? null, e.locationId ?? null, e.action, e.actor, JSON.stringify(e.detail ?? {})]);
}

async function enqueueCaptures(q: { query: Db['query'] }, queue: JobQueue, pushId: string, locationIds: string[], kind: 'before' | 'after') {
  for (const loc of locationIds) {
    const id = randomUUID();
    await q.query("INSERT INTO checkpoints (id, push_id, location_id, kind, status) VALUES ($1,$2,$3,$4,'pending')", [id, pushId, loc, kind]);
    await queue.enqueue(q, 'checkpoint.capture', { checkpointId: id }, `capture:${pushId}:${loc}:${kind}`);
  }
}

/** Step 1: record the push and capture every target sub-account before anything changes. */
export async function createPush(db: Db, queue: JobQueue, input: { snapshotId: string; locationIds: string[]; label?: string; actor: string; idempotencyKey?: string }) {
  const key = input.idempotencyKey ?? randomUUID();
  const existing = (await db.query<PushRow>('SELECT * FROM pushes WHERE idempotency_key=$1', [key])).rows[0];
  if (existing) return { push: existing, replayed: true };
  const id = randomUUID();
  try {
    await db.tx(async (q) => {
      await q.query("INSERT INTO pushes (id, snapshot_id, label, status, actor, idempotency_key) VALUES ($1,$2,$3,'capturing_before',$4,$5)",
        [id, input.snapshotId, input.label ?? null, input.actor, key]);
      await enqueueCaptures(q, queue, id, input.locationIds, 'before');
      await audit(q, { pushId: id, action: 'push.registered', actor: input.actor, detail: { snapshotId: input.snapshotId, locations: input.locationIds.length } });
    });
  } catch (err) {
    if (!isUnique(err)) throw err;
    return { push: (await db.query<PushRow>('SELECT * FROM pushes WHERE idempotency_key=$1', [key])).rows[0]!, replayed: true };
  }
  return { push: (await db.query<PushRow>('SELECT * FROM pushes WHERE id=$1', [id])).rows[0]!, replayed: false };
}

/** Step 3 (after the push ran in HighLevel): capture every sub-account again. */
export async function completePush(db: Db, hl: HighLevelClient, queue: JobQueue, pushId: string, actor: string) {
  const push = (await db.query<PushRow>('SELECT * FROM pushes WHERE id=$1', [pushId])).rows[0];
  if (!push) throw notFound(`push ${pushId}`);
  if (push.status !== 'ready_to_push') throw conflict(`push is ${push.status}; it must be ready_to_push`);
  const locs = (await db.query<{ location_id: string }>("SELECT location_id FROM checkpoints WHERE push_id=$1 AND kind='before' ORDER BY location_id", [pushId])).rows.map((r) => r.location_id);
  // Best effort: record HighLevel's own push status for the audit trail. Not required.
  const status = await hl.getLastPush(push.snapshot_id, locs[0]!).catch(() => null);
  await db.tx(async (q) => {
    const { rows } = await q.query("UPDATE pushes SET status='capturing_after', pushed_at=now(), updated_at=now() WHERE id=$1 AND status='ready_to_push' RETURNING id", [pushId]);
    if (!rows.length) throw conflict('push changed state; retry');
    await enqueueCaptures(q, queue, pushId, locs, 'after');
    await audit(q, { pushId, action: 'push.completed', actor, detail: { highlevelStatus: status } });
  });
}

export async function getPush(db: Db, pushId: string) {
  const push = (await db.query<PushRow>('SELECT * FROM pushes WHERE id=$1', [pushId])).rows[0];
  if (!push) return null;
  const { rows } = await db.query('SELECT location_id, kind, status, error, ready_at FROM checkpoints WHERE push_id=$1 ORDER BY location_id, kind', [pushId]);
  return { ...push, checkpoints: rows };
}

export async function pushDiff(db: Db, pushId: string, locationId?: string) {
  const push = (await db.query<PushRow>('SELECT status FROM pushes WHERE id=$1', [pushId])).rows[0];
  if (!push) throw notFound(`push ${pushId}`);
  if (push.status !== 'captured') throw conflict(`push is ${push.status}; the diff is available once it is captured`);
  const locs = locationId ? [locationId] : (await db.query<{ location_id: string }>("SELECT DISTINCT location_id FROM checkpoints WHERE push_id=$1 ORDER BY location_id", [pushId])).rows.map((r) => r.location_id);
  const out = [];
  for (const loc of locs) {
    const changes = await locationChanges(db, pushId, loc);
    out.push({ locationId: loc, changes: changes.map((c) => ({ type: c.type, id: c.id, name: c.name, change: c.change, fields: c.fields })) });
  }
  return { pushId, locations: out };
}

/** Step 4: fan out one revert job per sub-account. */
export async function requestRevert(db: Db, queue: JobQueue, pushId: string, input: { locationIds?: string[]; dryRun: boolean; force: boolean; actor: string; idempotencyKey?: string }) {
  const key = input.idempotencyKey ?? randomUUID();
  const existing = (await db.query<{ id: string }>('SELECT id FROM reverts WHERE idempotency_key=$1', [key])).rows[0];
  if (existing) return { revertId: existing.id, replayed: true };
  const push = (await db.query<PushRow>('SELECT status FROM pushes WHERE id=$1', [pushId])).rows[0];
  if (!push) throw notFound(`push ${pushId}`);
  if (push.status !== 'captured') throw conflict(`push is ${push.status}; only a captured push can be reverted`);
  const all = (await db.query<{ location_id: string }>("SELECT location_id FROM checkpoints WHERE push_id=$1 AND kind='after' ORDER BY location_id", [pushId])).rows.map((r) => r.location_id);
  const unknown = (input.locationIds ?? []).filter((l) => !all.includes(l));
  if (unknown.length) throw conflict('some sub-accounts were not part of this push', { unknown });
  const locs = input.locationIds?.length ? [...new Set(input.locationIds)] : all;
  const id = randomUUID();
  try {
    await db.tx(async (q) => {
      await q.query("INSERT INTO reverts (id, push_id, dry_run, force, status, actor, idempotency_key) VALUES ($1,$2,$3,$4,'queued',$5,$6)", [id, pushId, input.dryRun, input.force, input.actor, key]);
      for (const loc of locs) {
        await q.query("INSERT INTO revert_locations (revert_id, location_id, status) VALUES ($1,$2,'queued')", [id, loc]);
        await queue.enqueue(q, 'revert.location', { revertId: id, locationId: loc }, `revert:${id}:${loc}`);
      }
      await audit(q, { pushId, revertId: id, action: input.dryRun ? 'revert.planned' : 'revert.requested', actor: input.actor, detail: { locations: locs.length, force: input.force } });
    });
  } catch (err) {
    if (!isUnique(err)) throw err;
    const replay = (await db.query<{ id: string }>('SELECT id FROM reverts WHERE idempotency_key=$1', [key])).rows[0];
    if (replay) return { revertId: replay.id, replayed: true };
    throw conflict('a revert of this push is already running');
  }
  return { revertId: id, replayed: false };
}

export async function getRevert(db: Db, revertId: string) {
  const rv = (await db.query<{ id: string; push_id: string; dry_run: boolean; force: boolean; status: string; actor: string }>('SELECT id, push_id, dry_run, force, status, actor, created_at, finished_at FROM reverts WHERE id=$1', [revertId])).rows[0];
  if (!rv) return null;
  const locations = (await db.query<{ location_id: string; status: string; error: string | null }>('SELECT location_id, status, error FROM revert_locations WHERE revert_id=$1 ORDER BY location_id', [revertId])).rows;
  const steps = (await db.query<{ action: string; status: string; n: number }>('SELECT action, status, count(*)::int AS n FROM revert_steps WHERE revert_id=$1 GROUP BY 1,2', [revertId])).rows;
  return { ...rv, locations, steps: Object.fromEntries(steps.map((s) => [`${s.action}.${s.status}`, Number(s.n)])) };
}
