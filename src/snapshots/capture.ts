import type { Db } from '../db/index.js';
import { RemoteError, TerminalError } from '../errors.js';
import { ASSET_TYPES, type Asset, type HighLevelClient } from '../highlevel/types.js';
import type { JobContext } from '../jobs/worker.js';
import { checkpointsTotal, locationDuration } from '../obs/metrics.js';
import { hashData } from './diff.js';

/**
 * Copies every versioned asset of one sub-account into an immutable checkpoint. All reads happen
 * first; the copy, the status flip and the push's next status commit in one transaction, so a
 * retried capture never leaves a half-written checkpoint.
 */
export async function captureCheckpoint(db: Db, hl: HighLevelClient, checkpointId: string, ctx: JobContext): Promise<void> {
  const ck = (await db.query<{ push_id: string; location_id: string; kind: string; status: string }>('SELECT push_id, location_id, kind, status FROM checkpoints WHERE id=$1', [checkpointId])).rows[0];
  if (!ck) throw new TerminalError(`checkpoint ${checkpointId} not found`);
  if (ck.status !== 'pending') return;
  const started = Date.now();
  const assets: Asset[] = [];
  for (const type of ASSET_TYPES) {
    try {
      assets.push(...(await hl.listAssets(ck.location_id, type)));
    } catch (err) {
      if (err instanceof RemoteError && (err.fatal || err.status === 404)) throw new TerminalError(`sub-account ${ck.location_id} is not accessible: ${err.message}`);
      throw err;
    }
    await ctx.checkLease();
  }
  await db.tx(async (q) => {
    const own = await q.query("UPDATE checkpoints SET status='ready', ready_at=now() WHERE id=$1 AND status='pending' RETURNING id", [checkpointId]);
    if (!own.rows.length) return;
    for (const a of assets) {
      await q.query('INSERT INTO checkpoint_assets (checkpoint_id, asset_type, asset_id, name, hash, data) VALUES ($1,$2,$3,$4,$5,$6)',
        [checkpointId, a.type, a.id, a.name, hashData(a.data), JSON.stringify(a.data)]);
    }
    const next = ck.kind === 'before' ? 'ready_to_push' : 'captured';
    const from = ck.kind === 'before' ? 'capturing_before' : 'capturing_after';
    await q.query(
      `UPDATE pushes SET status=$2, updated_at=now() WHERE id=$1 AND status=$3
       AND NOT EXISTS (SELECT 1 FROM checkpoints WHERE push_id=$1 AND kind=$4 AND status <> 'ready')`, [ck.push_id, next, from, ck.kind]);
  });
  checkpointsTotal.inc({ kind: ck.kind, status: 'ready' });
  locationDuration.observe({ kind: 'capture' }, (Date.now() - started) / 1000);
}

export async function failCheckpoint(db: Db, checkpointId: string, error: string): Promise<void> {
  await db.tx(async (q) => {
    const { rows } = await q.query<{ push_id: string; location_id: string; kind: string }>(
      "UPDATE checkpoints SET status='failed', error=$2 WHERE id=$1 AND status='pending' RETURNING push_id, location_id, kind", [checkpointId, error]);
    if (!rows[0]) return;
    await q.query("UPDATE pushes SET status='failed', error=$2, updated_at=now() WHERE id=$1", [rows[0].push_id, `capture of ${rows[0].location_id} failed: ${error}`]);
    await q.query('INSERT INTO audit_log (push_id, location_id, action, actor, detail) VALUES ($1,$2,$3,$4,$5)',
      [rows[0].push_id, rows[0].location_id, `checkpoint.${rows[0].kind}.failed`, 'system', JSON.stringify({ error })]);
    checkpointsTotal.inc({ kind: rows[0].kind, status: 'failed' });
  });
}
