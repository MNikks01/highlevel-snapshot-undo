import type { Db } from '../db/index.js';
import { RemoteError, TerminalError } from '../errors.js';
import type { Asset, AssetType, HighLevelClient } from '../highlevel/types.js';
import { StopRequested, type JobContext } from '../jobs/worker.js';
import type { Logger } from '../obs/logger.js';
import { locationDuration, revertLocationsTotal, revertStepsTotal } from '../obs/metrics.js';
import { diff, hashData, type Change, type CkAsset } from './diff.js';

type Action = 'delete' | 'restore' | 'recreate' | 'none' | 'conflict' | 'manual';

export async function loadCheckpoint(db: Db, checkpointId: string): Promise<CkAsset[]> {
  const { rows } = await db.query<{ asset_type: AssetType; asset_id: string; name: string; hash: string; data: Record<string, unknown> }>(
    'SELECT asset_type, asset_id, name, hash, data FROM checkpoint_assets WHERE checkpoint_id=$1', [checkpointId]);
  return rows.map((r) => ({ type: r.asset_type, id: r.asset_id, name: r.name, hash: r.hash, data: r.data }));
}

/** The push's changes for one sub-account, from its before and after checkpoints. */
export async function locationChanges(db: Db, pushId: string, locationId: string): Promise<Change[]> {
  const { rows } = await db.query<{ kind: string; id: string }>("SELECT kind, id FROM checkpoints WHERE push_id=$1 AND location_id=$2 AND status='ready'", [pushId, locationId]);
  const before = rows.find((r) => r.kind === 'before');
  const after = rows.find((r) => r.kind === 'after');
  if (!before || !after) throw new TerminalError(`no complete checkpoints for ${locationId}`);
  return diff(await loadCheckpoint(db, before.id), await loadCheckpoint(db, after.id));
}

/**
 * Decides what reverting one change means, given what the sub-account holds *now*:
 * - unchanged since the push            -> apply the inverse (delete / restore / recreate)
 * - already back to the before state    -> none
 * - edited locally after the push       -> conflict (skipped, reported), unless force
 * - type the API cannot write (live)    -> manual
 */
export function decide(c: Change, current: Map<string, Asset>, byName: Map<string, Asset>, writable: boolean, force: boolean): { action: Action; detail?: string; target?: Asset } {
  const cur = current.get(c.id);
  if (c.change === 'added') {
    if (!cur) return { action: 'none', detail: 'already deleted' };
    if (!writable) return { action: 'manual', detail: 'delete it in HighLevel: the public API cannot write this type' };
    if (hashData(cur.data) !== c.after!.hash && !force) return { action: 'conflict', detail: 'edited in the sub-account after the push' };
    return { action: 'delete' };
  }
  if (c.change === 'modified') {
    if (!cur) return force && writable ? { action: 'recreate' } : { action: 'conflict', detail: 'deleted in the sub-account after the push' };
    const h = hashData(cur.data);
    if (h === c.before!.hash) return { action: 'none', detail: 'already at the pre-push version' };
    if (!writable) return { action: 'manual', detail: `restore fields ${(c.fields ?? []).join(', ')} in HighLevel: the public API cannot write this type` };
    if (h !== c.after!.hash && !force) return { action: 'conflict', detail: 'edited in the sub-account after the push' };
    return { action: 'restore' };
  }
  if (cur) return { action: 'none', detail: 'already present' };
  const same = byName.get(c.name.toLowerCase());
  if (same) {
    if (hashData(same.data) === c.before!.hash) return { action: 'none', detail: `already re-created as ${same.id}`, target: same };
    if (!writable) return { action: 'manual', detail: 're-create it in HighLevel' };
    return force ? { action: 'restore', target: same } : { action: 'conflict', detail: `a different ${c.type} named "${c.name}" exists now (${same.id})` };
  }
  if (!writable) return { action: 'manual', detail: 're-create it in HighLevel: the public API cannot write this type' };
  return { action: 'recreate' };
}

/**
 * Reverts one sub-account. Every step is journaled before its write (pending) and after (done), so
 * a retry or a second worker resumes without repeating a write: a pending re-creation is first looked
 * up by name, and deletes and restores are naturally idempotent.
 */
export async function revertLocation(deps: { db: Db; hl: HighLevelClient; log: Logger }, revertId: string, locationId: string, ctx: JobContext, onProgress: () => Promise<void> = async () => {}): Promise<void> {
  const { db, hl } = deps;
  const rv = (await db.query<{ push_id: string; dry_run: boolean; force: boolean }>('SELECT push_id, dry_run, force FROM reverts WHERE id=$1', [revertId])).rows[0];
  if (!rv) throw new TerminalError(`revert ${revertId} not found`);
  const loc = (await db.query<{ status: string }>('SELECT status FROM revert_locations WHERE revert_id=$1 AND location_id=$2', [revertId, locationId])).rows[0];
  if (!loc || !['queued', 'running'].includes(loc.status)) return;
  const started = Date.now();
  await db.query("UPDATE revert_locations SET status='running', updated_at=now() WHERE revert_id=$1 AND location_id=$2", [revertId, locationId]);
  await db.query("UPDATE reverts SET status='running' WHERE id=$1 AND status='queued'", [revertId]);

  const changes = await locationChanges(db, rv.push_id, locationId);
  const done = new Map((await db.query<{ asset_type: string; asset_id: string; status: string; action: string }>(
    'SELECT asset_type, asset_id, status, action FROM revert_steps WHERE revert_id=$1 AND location_id=$2', [revertId, locationId])).rows.map((s) => [`${s.asset_type}:${s.asset_id}`, s]));

  // Current state of every type the push touched (one list call per type).
  const current = new Map<string, Asset>();
  const byName = new Map<string, Asset>();
  for (const type of [...new Set(changes.map((c) => c.type))]) {
    try {
      for (const a of await hl.listAssets(locationId, type)) { current.set(`${type}:${a.id}`, a); byName.set(`${type}:${a.name.toLowerCase()}`, a); }
    } catch (err) {
      if (err instanceof RemoteError && (err.fatal || err.status === 404)) throw new TerminalError(`sub-account ${locationId} is not accessible: ${err.message}`);
      throw err;
    }
  }

  const step = (c: Change, action: Action, status: string, detail?: string, newId?: string) => db.query(
    `INSERT INTO revert_steps (revert_id, location_id, asset_type, asset_id, name, change, action, status, detail, new_asset_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (revert_id, location_id, asset_type, asset_id) DO UPDATE SET action=$7, status=$8, detail=coalesce($9, revert_steps.detail), new_asset_id=coalesce($10, revert_steps.new_asset_id), updated_at=now()`,
    [revertId, locationId, c.type, c.id, c.name, c.change, action, status, detail ?? null, newId ?? null]);

  let attention = false;
  let progressed = false;
  for (const c of changes) {
    if (ctx.stopping()) throw new StopRequested();
    await ctx.checkLease();
    const prior = done.get(`${c.type}:${c.id}`);
    if (prior && prior.status !== 'pending') { if (prior.action === 'conflict' || prior.action === 'manual') attention = true; continue; }

    const scoped = new Map([...current].filter(([k]) => k.startsWith(`${c.type}:`)).map(([k, v]) => [k.slice(c.type.length + 1), v]));
    const names = new Map([...byName].filter(([k]) => k.startsWith(`${c.type}:`)).map(([k, v]) => [k.slice(c.type.length + 1), v]));
    // A pending re-creation from a crashed attempt is resolved by name before deciding again.
    let d = decide(c, scoped, names, hl.writable(c.type), rv.force);
    if (prior?.status === 'pending' && prior.action === 'recreate' && d.action === 'none') d = { ...d, detail: `re-created (recovered) as ${d.target?.id}` };

    if (d.action === 'conflict' || d.action === 'manual') attention = true;
    if (rv.dry_run) { await step(c, d.action, 'planned', d.detail); revertStepsTotal.inc({ asset_type: c.type, action: d.action, status: 'planned' }); continue; }
    if (d.action === 'none' || d.action === 'conflict' || d.action === 'manual') {
      await step(c, d.action, d.action === 'none' ? 'done' : 'skipped', d.detail, d.target?.id);
      revertStepsTotal.inc({ asset_type: c.type, action: d.action, status: d.action === 'none' ? 'done' : 'skipped' });
      continue;
    }
    await step(c, d.action, 'pending', d.detail);
    let newId: string | undefined;
    if (d.action === 'delete') await hl.deleteAsset(locationId, c.type, c.id);
    else if (d.action === 'restore') await hl.updateAsset(locationId, c.type, d.target?.id ?? c.id, c.before!.data);
    else {
      newId = await hl.createAsset(locationId, c.type, c.before!.data);
      d.detail = `re-created with new id ${newId}; references to the old id ${c.id} are not restored`;
    }
    await step(c, d.action, 'done', d.detail, newId);
    revertStepsTotal.inc({ asset_type: c.type, action: d.action, status: 'done' });
    // Durable progress: the attempt budget then bounds attempts that achieved nothing.
    if (!progressed) { progressed = true; await onProgress(); }
  }

  const status = rv.dry_run ? 'completed' : attention ? 'needs_attention' : 'completed';
  await finishLocation(db, revertId, locationId, status);
  revertLocationsTotal.inc({ status, dry_run: String(rv.dry_run) });
  locationDuration.observe({ kind: 'revert' }, (Date.now() - started) / 1000);
}

/** Marks one sub-account finished and, when it was the last, rolls the revert's status up. */
export async function finishLocation(db: Db, revertId: string, locationId: string, status: 'completed' | 'needs_attention' | 'failed', error?: string): Promise<void> {
  await db.tx(async (q) => {
    const { rows } = await q.query(
      "UPDATE revert_locations SET status=$3, error=$4, updated_at=now() WHERE revert_id=$1 AND location_id=$2 AND status IN ('queued','running') RETURNING location_id",
      [revertId, locationId, status, error ?? null]);
    if (!rows.length) return;
    await q.query('INSERT INTO audit_log (revert_id, location_id, action, actor, detail) VALUES ($1,$2,$3,$4,$5)',
      [revertId, locationId, `revert.location.${status}`, 'system', JSON.stringify(error ? { error } : {})]);
    const done = await q.query<{ status: string }>(
      `UPDATE reverts r SET finished_at=now(), status = CASE
         WHEN EXISTS (SELECT 1 FROM revert_locations WHERE revert_id=r.id AND status='failed') THEN 'failed'
         WHEN EXISTS (SELECT 1 FROM revert_locations WHERE revert_id=r.id AND status='needs_attention') THEN 'needs_attention'
         ELSE 'completed' END
       WHERE r.id=$1 AND r.status IN ('queued','running')
         AND NOT EXISTS (SELECT 1 FROM revert_locations WHERE revert_id=r.id AND status IN ('queued','running')) RETURNING status`, [revertId]);
    if (done.rows[0]) await q.query('INSERT INTO audit_log (revert_id, action, actor) VALUES ($1,$2,$3)', [revertId, `revert.${done.rows[0].status}`, 'system']);
  });
}
