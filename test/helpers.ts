import { pino } from 'pino';
import { createDb, type Db } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';
import { SandboxClient, type Faults } from '../src/highlevel/sandbox.js';
import type { HighLevelClient } from '../src/highlevel/types.js';
import { buildHandlers } from '../src/jobs/handlers.js';
import { JobQueue } from '../src/jobs/queue.js';
import { Worker } from '../src/jobs/worker.js';
import { withReadRetries } from '../src/retry.js';
import { applySandboxSnapshot, seedSandbox } from '../src/sandbox/seed.js';
import { canonical } from '../src/snapshots/diff.js';
import { completePush, createPush, getPush, getRevert, requestRevert } from '../src/snapshots/service.js';

export const log = pino({ level: 'silent' });

export async function setup(o: { faults?: Faults; maxAttempts?: number; wrap?: (hl: HighLevelClient) => HighLevelClient } = {}) {
  const db = createDb('memory://');
  await migrate(db);
  const hl = withReadRetries((o.wrap ?? ((h) => h))(new SandboxClient(db, o.faults)), { retries: 3, baseMs: 1 });
  const queue = new JobQueue(db, { leaseSeconds: 30, maxAttempts: o.maxAttempts ?? 5, backoffBaseMs: 1, backoffCapMs: 1 });
  const worker = new Worker(queue, buildHandlers({ db, hl, log, queue }), log, { concurrency: 1, leaseSeconds: 30 });
  const drain = async (max = 5000) => {
    for (let i = 0; i < max; i++) {
      await db.query("UPDATE jobs SET run_at=now() WHERE status='queued'");
      if (!(await worker.tick())) return;
    }
    throw new Error('queue did not drain');
  };

  /** Seed, register the push, capture before, apply the snapshot as HighLevel would, capture after. */
  const pushed = async (locations = 3) => {
    const { locations: locs } = await seedSandbox(db, { locations });
    const { push } = await createPush(db, queue, { snapshotId: 'snap_v2', locationIds: locs, actor: 'test' });
    await drain();
    if ((await getPush(db, push.id))!.status !== 'ready_to_push') throw new Error('before-capture did not finish');
    await applySandboxSnapshot(db, 'snap_v2', locs);
    await completePush(db, hl, queue, push.id, 'test');
    await drain();
    return { pushId: push.id, locs };
  };
  const revert = async (pushId: string, opts: { locationIds?: string[]; dryRun?: boolean; force?: boolean } = {}) => {
    const { revertId } = await requestRevert(db, queue, pushId, { dryRun: false, force: false, actor: 'test', ...opts });
    await drain();
    return (await getRevert(db, revertId))!;
  };
  return { db, hl, queue, worker, drain, pushed, revert };
}

/** A sub-account's assets as comparable (type, name, data) triples, ids ignored. */
export async function contents(db: Db, locationId: string) {
  const { rows } = await db.query<{ asset_type: string; name: string; data: unknown }>('SELECT asset_type, name, data FROM sbx_assets WHERE location_id=$1', [locationId]);
  return rows.map((r) => `${r.asset_type}|${r.name}|${canonical(r.data)}`).sort();
}

/** The before-push checkpoint of a sub-account, in the same form. */
export async function baseline(db: Db, pushId: string, locationId: string) {
  const { rows } = await db.query<{ asset_type: string; name: string; data: unknown }>(
    "SELECT a.asset_type, a.name, a.data FROM checkpoint_assets a JOIN checkpoints c ON c.id=a.checkpoint_id WHERE c.push_id=$1 AND c.location_id=$2 AND c.kind='before'", [pushId, locationId]);
  return rows.map((r) => `${r.asset_type}|${r.name}|${canonical(r.data)}`).sort();
}
