/**
 * Chaos run: a snapshot push to N sub-accounts, then a revert fanned out over 4 workers, with injected
 * API failures (including writes whose response is lost), 10% of sub-accounts edited by the client
 * after the push, and one worker stopped halfway. Checks the end state of every sub-account.
 * Usage: npm run chaos -- <locations=100> <faultRate=0.2>
 */
import { pino } from 'pino';
import { createDb } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';
import { SandboxClient } from '../src/highlevel/sandbox.js';
import { buildHandlers } from '../src/jobs/handlers.js';
import { JobQueue } from '../src/jobs/queue.js';
import { Worker } from '../src/jobs/worker.js';
import { withReadRetries } from '../src/retry.js';
import { applySandboxSnapshot, driftSandbox, seedSandbox } from '../src/sandbox/seed.js';
import { canonical } from '../src/snapshots/diff.js';
import { completePush, createPush, getPush, getRevert, requestRevert } from '../src/snapshots/service.js';

const [n = 100, faultRate = 0.2] = process.argv.slice(2).map(Number);
let seed = 5;
const random = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
const log = pino({ level: 'silent' });
const db = createDb('memory://');
await migrate(db);
const hl = withReadRetries(new SandboxClient(db, { rate: faultRate, lostResponseRate: faultRate / 2, random }), { retries: 3, baseMs: 5 });
const queue = new JobQueue(db, { leaseSeconds: 5, maxAttempts: 8, backoffBaseMs: 5, backoffCapMs: 50 });
const workers = Array.from({ length: 4 }, () => new Worker(queue, buildHandlers({ db, hl, log, queue }), log, { concurrency: 1, leaseSeconds: 5, pollMs: 5 }));
workers.forEach((w) => w.start());
const until = async (cond: () => Promise<boolean>) => { for (let i = 0; i < 12_000 && !(await cond()); i++) await new Promise((r) => setTimeout(r, 50)); };

const started = Date.now();
const { locations } = await seedSandbox(db, { locations: n });
const { push } = await createPush(db, queue, { snapshotId: 'snap_v2', locationIds: locations, actor: 'chaos' });
await until(async () => ['ready_to_push', 'failed'].includes((await getPush(db, push.id))!.status));
await applySandboxSnapshot(db, 'snap_v2', locations);
await completePush(db, hl, queue, push.id, 'chaos');
await until(async () => ['captured', 'failed'].includes((await getPush(db, push.id))!.status));
const drifted = locations.filter((_, i) => i % 10 === 1);
for (const l of drifted) await driftSandbox(db, l);

const { revertId } = await requestRevert(db, queue, push.id, { dryRun: false, force: false, actor: 'chaos' });
let stopped = false;
await until(async () => {
  const r = (await getRevert(db, revertId))!;
  if (!stopped && r.locations.filter((l) => l.status !== 'queued').length > n / 2) { stopped = true; await workers[0]!.stop(); }
  return !['queued', 'running'].includes(r.status);
});
// Operator path: re-revert only the sub-accounts that ran out of attempts. Finished steps are not repeated.
const first = (await getRevert(db, revertId))!;
const failed = first.locations.filter((l) => l.status === 'failed').map((l) => l.location_id);
let finalId = revertId;
if (failed.length) {
  finalId = (await requestRevert(db, queue, push.id, { locationIds: failed, dryRun: false, force: false, actor: 'chaos' })).revertId;
  await until(async () => !['queued', 'running'].includes((await getRevert(db, finalId))!.status));
}
await Promise.all(workers.map((w) => w.stop()));

const second = (await getRevert(db, finalId))!;
const statusOf = new Map(first.locations.map((l) => [l.location_id, l.status]));
for (const l of second.locations) statusOf.set(l.location_id, l.status);
const r = { ...first, locations: [...statusOf].map(([location_id, status]) => ({ location_id, status })) };
const rows = async (sql: string, p: unknown[]) => (await db.query<{ t: string; nm: string; d: unknown }>(sql, p)).rows.map((x) => `${x.t}|${x.nm}|${canonical(x.d)}`).sort();
let mismatched = 0;
for (const l of locations) {
  const now = await rows('SELECT asset_type AS t, name AS nm, data AS d FROM sbx_assets WHERE location_id=$1', [l]);
  const base = await rows("SELECT a.asset_type AS t, a.name AS nm, a.data AS d FROM checkpoint_assets a JOIN checkpoints c ON c.id=a.checkpoint_id WHERE c.push_id=$1 AND c.location_id=$2 AND c.kind='before'", [push.id, l]);
  // Drifted sub-accounts keep exactly their two client edits; everything else must equal the baseline.
  const diff = [...now.filter((x) => !base.includes(x)), ...base.filter((x) => !now.includes(x))];
  if (drifted.includes(l) ? diff.length !== 3 : diff.length !== 0) mismatched++;
}
const byStatus = r.locations.reduce<Record<string, number>>((o, l) => ({ ...o, [l.status]: (o[l.status] ?? 0) + 1 }), {});
const result = {
  firstRevertStatus: first.status, failedThenRetried: failed.length, seconds: Math.round((Date.now() - started) / 100) / 10, locations: n, drifted: drifted.length, byStatus, steps: r.steps,
  pendingStepsAfter: Number((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM revert_steps WHERE status='pending' AND revert_id=$1", [finalId])).rows[0]!.n),
  subAccountsNotAtExpectedState: mismatched, workerStoppedMidRevert: stopped,
};
console.log(JSON.stringify(result, null, 2));
if (failed.length) console.log(JSON.stringify(first.locations.filter((l) => l.status === 'failed')));
await db.close();
const ok = byStatus.completed === n - drifted.length && byStatus.needs_attention === drifted.length && mismatched === 0 && result.pendingStepsAfter === 0;
if (!ok) { console.error('INVARIANT VIOLATED'); process.exit(1); }
console.log('chaos OK');
