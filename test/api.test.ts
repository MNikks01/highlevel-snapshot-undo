import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/app.js';
import { loadConfig } from '../src/config.js';
import { log, setup } from './helpers.js';

async function app(extra: { API_KEY?: string; RATE_LIMIT_PER_MINUTE?: number; shuttingDown?: boolean } = {}) {
  const t = await setup();
  const a = buildApp({ db: t.db, hl: t.hl, queue: t.queue, log, config: { HIGHLEVEL_MODE: 'sandbox', MAX_LOCATIONS: 50, ...extra }, isShuttingDown: () => !!extra.shuttingDown });
  return { ...t, a };
}

describe('API', () => {
  it('runs register → push → diff → plan → revert, with idempotent requests and an audit trail', async () => {
    const { a, drain } = await app();
    const seed = (await a.inject({ method: 'POST', url: '/v1/sandbox/seed', payload: { locations: 3 } })).json();
    const reg = await a.inject({ method: 'POST', url: '/v1/pushes', payload: { snapshotId: seed.snapshotId, locationIds: seed.locations }, headers: { 'idempotency-key': 'p-1', 'x-actor': 'ops' } });
    expect(reg.statusCode).toBe(202);
    const again = await a.inject({ method: 'POST', url: '/v1/pushes', payload: { snapshotId: seed.snapshotId, locationIds: seed.locations }, headers: { 'idempotency-key': 'p-1' } });
    expect([again.statusCode, again.json().id]).toEqual([200, reg.json().id]);
    const id = reg.json().id;
    expect((await a.inject({ method: 'POST', url: `/v1/sandbox/pushes/${id}/run` })).statusCode).toBe(409);
    await drain();
    expect((await a.inject({ method: 'POST', url: `/v1/sandbox/pushes/${id}/run` })).statusCode).toBe(202);
    await drain();
    const d = (await a.inject({ url: `/v1/pushes/${id}/diff?locationId=loc_001` })).json();
    expect(d.locations[0].changes).toHaveLength(8);
    const plan = (await a.inject({ method: 'POST', url: `/v1/pushes/${id}/reverts`, payload: { dryRun: true } })).json();
    await drain();
    expect((await a.inject({ url: `/v1/reverts/${plan.id}` })).json().status).toBe('completed');
    const rv = await a.inject({ method: 'POST', url: `/v1/pushes/${id}/reverts`, payload: {}, headers: { 'idempotency-key': 'r-1', 'x-actor': 'ops' } });
    expect(rv.statusCode).toBe(202);
    await drain();
    const done = (await a.inject({ url: `/v1/reverts/${rv.json().id}` })).json();
    expect(done.status).toBe('completed');
    expect((await a.inject({ url: `/v1/reverts/${rv.json().id}/steps?locationId=loc_002` })).json().items).toHaveLength(8);
    const actions = (await a.inject({ url: `/v1/pushes/${id}/audit` })).json().items.map((x: { action: string }) => x.action);
    expect(actions).toEqual(expect.arrayContaining(['push.registered', 'push.completed', 'revert.planned', 'revert.requested', 'revert.completed']));
  });

  it('rejects bad input', async () => {
    const { a } = await app();
    const bad = [
      { snapshotId: '../x', locationIds: ['a'] }, { snapshotId: 's', locationIds: [] }, { snapshotId: 's', locationIds: ['a', 'a'] },
      { snapshotId: 's', locationIds: ['a/b'] }, { snapshotId: 's', locationIds: Array.from({ length: 51 }, (_, i) => `l${i}`) }, { snapshotId: 's', locationIds: ['a'], extra: 1 },
    ];
    for (const payload of bad) expect((await a.inject({ method: 'POST', url: '/v1/pushes', payload })).statusCode).toBe(400);
    expect((await a.inject({ url: '/v1/pushes/nope' })).statusCode).toBe(400);
    expect((await a.inject({ url: '/v1/reverts/00000000-0000-4000-8000-000000000000' })).statusCode).toBe(404);
  });

  it('enforces the API key, rate limit, headers and readiness', async () => {
    const { a } = await app({ API_KEY: 'k'.repeat(32), RATE_LIMIT_PER_MINUTE: 2 });
    expect((await a.inject({ url: '/v1/pushes' })).statusCode).toBe(401);
    const auth = { authorization: `Bearer ${'k'.repeat(32)}` };
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await a.inject({ url: '/v1/pushes', headers: auth })).statusCode);
    // The rejected unauthenticated call above shares the bucket: one client, one limit, whatever header it sends.
    expect(codes).toEqual([200, 429, 429]);
    const home = await a.inject({ url: '/' });
    expect(home.headers['content-security-policy']).toMatch(/script-src 'sha256-/);
    expect(home.headers['x-frame-options']).toBe('DENY');
    const down = await app({ shuttingDown: true });
    expect((await down.a.inject({ url: '/readyz' })).statusCode).toBe(503);
  });

  it('refuses live mode without a token or an API key', () => {
    expect(() => loadConfig({ HIGHLEVEL_MODE: 'live' })).toThrow(/HIGHLEVEL_TOKEN/);
    expect(() => loadConfig({ HIGHLEVEL_MODE: 'live', HIGHLEVEL_TOKEN: 't' })).toThrow(/API_KEY/);
  });
});
