import { describe, expect, it, vi } from 'vitest';
import { RemoteError } from '../src/errors.js';
import type { HighLevelClient } from '../src/highlevel/types.js';
import { driftSandbox, seedSandbox } from '../src/sandbox/seed.js';
import { diff, hashData } from '../src/snapshots/diff.js';
import { completePush, createPush, getPush, pushDiff, requestRevert } from '../src/snapshots/service.js';
import { baseline, contents, setup } from './helpers.js';

const rng = (seed: number) => () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };

describe('diff', () => {
  it('classifies by id and orders deletes, restores, re-creations', () => {
    const a = (id: string, name: string, data: Record<string, unknown>) => ({ type: 'tag' as const, id, name, data, hash: hashData(data) });
    const out = diff([a('1', 'x', { name: 'x' }), a('2', 'y', { name: 'y', v: 1 })], [a('2', 'y', { name: 'y', v: 2 }), a('3', 'z', { name: 'z' })]);
    expect(out.map((c) => [c.change, c.id, c.fields])).toEqual([['added', '3', undefined], ['modified', '2', ['v']], ['removed', '1', undefined]]);
  });

  it('hashes independent of key order', () => expect(hashData({ a: 1, b: [1, { c: 2, d: 3 }] })).toBe(hashData({ b: [1, { d: 3, c: 2 }], a: 1 })));
});

describe('snapshot push and revert', () => {
  it('records what the push changed in every sub-account', async () => {
    const t = await setup();
    const { pushId, locs } = await t.pushed(3);
    const d = await pushDiff(t.db, pushId);
    expect(d.locations).toHaveLength(3);
    for (const l of d.locations) {
      const by = (k: string) => l.changes.filter((c) => c.change === k).map((c) => c.name).sort();
      expect(by('modified')).toEqual(['Booking Link', 'Budget', 'New Lead Nurture', 'Office Hours']);
      expect(by('added')).toEqual(['Referral Code', 'Win-back', 'promo-2026']);
      expect(by('removed')).toEqual(['legacy-promo']);
      expect(l.changes.find((c) => c.name === 'Budget')!.fields).toEqual(['dataType', 'placeholder']);
    }
    expect(locs).toEqual(['loc_001', 'loc_002', 'loc_003']);
  });

  it('reverts every sub-account to its pre-push state', async () => {
    const t = await setup();
    const { pushId, locs } = await t.pushed(3);
    const r = await t.revert(pushId);
    expect(r.status).toBe('completed');
    expect(r.steps).toMatchObject({ 'delete.done': 9, 'restore.done': 12, 'recreate.done': 3 });
    for (const l of locs) expect(await contents(t.db, l)).toEqual(await baseline(t.db, pushId, l));
    const step = await t.db.query("SELECT detail FROM revert_steps WHERE action='recreate' LIMIT 1");
    expect(step.rows[0]!.detail).toMatch(/new id .* references to the old id .* are not restored/);
  });

  it('skips and reports assets the client edited after the push, and force overrides that', async () => {
    const t = await setup();
    const { pushId } = await t.pushed(3);
    await driftSandbox(t.db, 'loc_002');
    const r = await t.revert(pushId);
    expect(r.status).toBe('needs_attention');
    expect(r.locations.map((l) => [l.location_id, l.status])).toEqual([['loc_001', 'completed'], ['loc_002', 'needs_attention'], ['loc_003', 'completed']]);
    const conflicts = (await t.db.query<{ name: string }>("SELECT name FROM revert_steps WHERE location_id='loc_002' AND action='conflict' ORDER BY name")).rows.map((x) => x.name);
    expect(conflicts).toEqual(['Booking Link', 'promo-2026']);
    // The client's edit survives; everything else is back.
    const loc2 = await contents(t.db, 'loc_002');
    expect(loc2.some((x) => x.includes('client-custom'))).toBe(true);
    expect(loc2.some((x) => x.startsWith('tag|legacy-promo'))).toBe(true);

    const forced = await t.revert(pushId, { locationIds: ['loc_002'], force: true });
    expect(forced.status).toBe('completed');
    expect(await contents(t.db, 'loc_002')).toEqual(await baseline(t.db, pushId, 'loc_002'));
  });

  it('a second revert finds nothing left to do', async () => {
    const t = await setup();
    const { pushId } = await t.pushed(2);
    await t.revert(pushId);
    const again = await t.revert(pushId);
    expect(again.status).toBe('completed');
    expect(Object.keys(again.steps)).toEqual(['none.done']);
  });

  it('dry run plans without writing', async () => {
    const t = await setup();
    const { pushId } = await t.pushed(2);
    const before = await contents(t.db, 'loc_001');
    const plan = await t.revert(pushId, { dryRun: true });
    expect(plan.status).toBe('completed');
    expect(plan.steps).toEqual({ 'delete.planned': 6, 'restore.planned': 8, 'recreate.planned': 2 });
    expect(await contents(t.db, 'loc_001')).toEqual(before);
  });

  it('completes under 20% injected failures and lost write responses with no duplicate or missing asset', async () => {
    const t = await setup({ faults: { rate: 0.2, lostResponseRate: 0.15, random: rng(9) }, maxAttempts: 50 });
    const { pushId, locs } = await t.pushed(6);
    const r = await t.revert(pushId);
    expect(r.status).toBe('completed');
    for (const l of locs) expect(await contents(t.db, l)).toEqual(await baseline(t.db, pushId, l));
  });

  it('recovers a re-creation whose response was lost by finding it by name', async () => {
    let lost = false;
    const t = await setup({
      wrap: (hl) => Object.assign(Object.create(hl), {
        createAsset: async (...a: Parameters<HighLevelClient['createAsset']>) => {
          const id = await hl.createAsset(...a);
          if (!lost) { lost = true; throw new RemoteError('response lost', 'highlevel', 503, 'create'); }
          return id;
        },
      }),
    });
    const { pushId } = await t.pushed(1);
    const r = await t.revert(pushId);
    expect(r.status).toBe('completed');
    expect(await contents(t.db, 'loc_001')).toEqual(await baseline(t.db, pushId, 'loc_001'));
    const step = await t.db.query("SELECT action, detail FROM revert_steps WHERE name='legacy-promo'");
    expect(step.rows[0]).toMatchObject({ action: 'none' });
    expect(step.rows[0]!.detail).toMatch(/recovered/);
  });

  it('flags types the API cannot write for a manual restore (live workflows)', async () => {
    const t = await setup({ wrap: (hl) => Object.assign(Object.create(hl), { writable: (type: string) => type !== 'workflow' }) });
    const { pushId } = await t.pushed(1);
    const r = await t.revert(pushId);
    expect(r.status).toBe('needs_attention');
    const manual = (await t.db.query<{ name: string; detail: string }>("SELECT name, detail FROM revert_steps WHERE action='manual' ORDER BY name")).rows;
    expect(manual.map((m) => m.name)).toEqual(['New Lead Nurture', 'Win-back']);
    expect(manual[0]!.detail).toMatch(/restore fields steps, version in HighLevel/);
    expect((await contents(t.db, 'loc_001')).filter((x) => x.startsWith('custom_value|Booking Link'))[0]).toContain('/client');
  });

  it('one inaccessible sub-account fails with its reason; the others still revert', async () => {
    const t = await setup();
    const { pushId } = await t.pushed(3);
    await t.db.query("DELETE FROM sbx_locations WHERE id='loc_003'");
    const r = await t.revert(pushId);
    expect(r.status).toBe('failed');
    const l3 = r.locations.find((l) => l.location_id === 'loc_003')!;
    expect(l3).toMatchObject({ status: 'failed' });
    expect(l3.error).toMatch(/not accessible/);
    expect(r.locations.filter((l) => l.status === 'completed')).toHaveLength(2);
  });

  it('a capture that cannot read the sub-account fails the push with the reason', async () => {
    const t = await setup({ wrap: (hl) => Object.assign(Object.create(hl), { listAssets: async () => { throw new RemoteError('401', 'highlevel', 401, 'list'); } }) });
    const { locations } = await seedSandbox(t.db, { locations: 2 });
    const { push } = await createPush(t.db, t.queue, { snapshotId: 'snap_v2', locationIds: locations, actor: 't' });
    await t.drain();
    const p = (await getPush(t.db, push.id))!;
    expect(p.status).toBe('failed');
    expect(p.error).toMatch(/not accessible/);
  });

  it('enforces the push lifecycle and one real revert at a time', async () => {
    const t = await setup();
    const { locations } = await seedSandbox(t.db, { locations: 2 });
    const { push } = await createPush(t.db, t.queue, { snapshotId: 'snap_v2', locationIds: locations, actor: 't' });
    await expect(requestRevert(t.db, t.queue, push.id, { dryRun: false, force: false, actor: 't' })).rejects.toMatchObject({ httpStatus: 409 });
    await expect(completePush(t.db, t.hl, t.queue, push.id, 't')).rejects.toMatchObject({ httpStatus: 409 });
    await t.drain();
    await completePush(t.db, t.hl, t.queue, push.id, 't');
    await expect(completePush(t.db, t.hl, t.queue, push.id, 't')).rejects.toMatchObject({ httpStatus: 409 });
    await t.drain();
    await requestRevert(t.db, t.queue, push.id, { dryRun: false, force: false, actor: 't' });
    await expect(requestRevert(t.db, t.queue, push.id, { dryRun: false, force: false, actor: 't' })).rejects.toMatchObject({ httpStatus: 409 });
    await expect(requestRevert(t.db, t.queue, push.id, { dryRun: true, force: false, actor: 't' })).resolves.toBeTruthy();
    await expect(requestRevert(t.db, t.queue, push.id, { dryRun: true, force: false, actor: 't', locationIds: ['nope'] })).rejects.toMatchObject({ httpStatus: 409 });
  });

  it('hands the job back at an asset boundary on shutdown', async () => {
    const t = await setup();
    const { pushId } = await t.pushed(1);
    await requestRevert(t.db, t.queue, pushId, { dryRun: false, force: false, actor: 't' });
    const defer = vi.spyOn(t.queue, 'defer');
    await t.worker.stop();
    await t.worker.tick();
    expect(defer).toHaveBeenCalled();
    expect((await t.db.query("SELECT status, attempts FROM jobs WHERE kind='revert.location'")).rows[0]).toMatchObject({ status: 'queued', attempts: 0 });
  });
});
