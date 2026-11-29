import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { AppError, RemoteError, conflict, notFound } from '../errors.js';
import type { HighLevelClient } from '../highlevel/types.js';
import type { JobQueue } from '../jobs/queue.js';
import type { Logger } from '../obs/logger.js';
import { queueDepth, registry } from '../obs/metrics.js';
import { applySandboxSnapshot, driftSandbox, seedSandbox } from '../sandbox/seed.js';
import { completePush, createPush, getPush, getRevert, pushDiff, requestRevert } from '../snapshots/service.js';

export interface AppDeps {
  db: Db; hl: HighLevelClient; queue: JobQueue; log: Logger;
  config: Pick<Config, 'HIGHLEVEL_MODE'> & { API_KEY?: string; RATE_LIMIT_PER_MINUTE?: number; MAX_LOCATIONS?: number };
  isShuttingDown?: () => boolean;
}

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)).replace(`${path.sep}dist${path.sep}`, path.sep), '../../web');
// Ids become URL path segments for HighLevel, so they are allow-listed.
const hlId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

function registerOps(app: FastifyInstance, db: Db, queue: JobQueue, isShuttingDown: () => boolean = () => false) {
  app.get('/healthz', async () => ({ ok: true }));
  app.get('/readyz', async (_req, reply) => {
    if (isShuttingDown()) return reply.status(503).send({ ok: false, reason: 'shutting_down' });
    await db.query('SELECT 1');
    return { ok: true };
  });
  app.get('/metrics', async (_req, reply) => {
    for (const [status, n] of Object.entries(await queue.depth())) queueDepth.set({ status }, n);
    return reply.type(registry.contentType).send(await registry.metrics());
  });
}

export function buildOpsApp(deps: Pick<AppDeps, 'db' | 'queue' | 'log' | 'isShuttingDown'>) {
  const app = Fastify({ loggerInstance: deps.log, disableRequestLogging: true });
  registerOps(app as unknown as FastifyInstance, deps.db, deps.queue, deps.isShuttingDown);
  return app;
}

export function buildApp(deps: AppDeps) {
  const { db, hl, queue, config } = deps;
  const maxLocations = config.MAX_LOCATIONS ?? 500;
  const app = Fastify({ loggerInstance: deps.log, genReqId: () => randomUUID(), bodyLimit: 256 * 1024 });

  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (body === '') return done(null, undefined);
    try { done(null, JSON.parse(body as string)); } catch (err) { Object.assign(err as Error, { statusCode: 400 }); done(err as Error, undefined); }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof z.ZodError) return reply.status(400).send({ error: 'bad_request', issues: err.issues });
    if (err instanceof AppError) return reply.status(err.httpStatus).send({ error: err.code, message: err.message, details: err.details });
    if (err instanceof RemoteError) return reply.status(err.retryable ? 503 : 502).send({ error: 'highlevel_error', status: err.status, message: err.message });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.status(status).send({ error: 'bad_request', message: (err as Error).message });
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: 'internal', requestId: req.id });
  });

  // shortcut: in-memory per instance, limits multiply by replica count; move to Redis or the gateway when running several API pods.
  const limit = config.RATE_LIMIT_PER_MINUTE ?? 300;
  const windows = new Map<string, { count: number; resetAt: number }>();
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/v1/')) return;
    const now = Date.now();
    if (windows.size > 10_000) for (const [k, w] of windows) if (w.resetAt <= now) windows.delete(k);
    // Keyed by client IP: an Authorization header is attacker-chosen until it has been verified, so keying
    // on it would let a caller dodge the limit (and grow this map) by rotating fake values.
    const key = req.ip;
    const max = limit;
    // Fail closed rather than grow without bound under a flood of distinct addresses.
    if (!windows.has(key) && windows.size >= 10_000) { reply.header('retry-after', 60); return reply.status(429).send({ error: 'rate_limited' }); }
    const w = windows.get(key);
    if (!w || w.resetAt <= now) { windows.set(key, { count: 1, resetAt: now + 60_000 }); return; }
    if (++w.count > max) {
      reply.header('retry-after', Math.ceil((w.resetAt - now) / 1000));
      return reply.status(429).send({ error: 'rate_limited' });
    }
  });

  app.addHook('onSend', async (_req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    // Only honoured over HTTPS (behind the TLS-terminating proxy); harmless on plain HTTP.
    reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('cache-control', 'no-store');
  });

  if (config.API_KEY) {
    const expected = Buffer.from(config.API_KEY);
    app.addHook('onRequest', async (req, reply) => {
      if (!req.url.startsWith('/v1/')) return;
      const got = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer /, ''));
      if (got.length !== expected.length || !timingSafeEqual(got, expected)) return reply.status(401).send({ error: 'unauthorized' });
    });
  }

  // x-actor is self-reported (one shared API key, so no user identity yet).
  const headerToken = z.string().max(200).regex(/^[\w.@:+-]+$/, 'only letters, digits and . @ : + - _');
  const actorOf = (h: Record<string, unknown>) => (h['x-actor'] === undefined ? 'api' : headerToken.parse(h['x-actor']));
  const idemOf = (h: Record<string, unknown>) => (h['idempotency-key'] === undefined ? undefined : headerToken.parse(h['idempotency-key']));
  const idParam = z.object({ id: z.uuid() });
  const locationList = z.array(hlId).min(1).max(maxLocations).refine((l) => new Set(l).size === l.length, 'duplicate location ids');

  registerOps(app as unknown as FastifyInstance, db, queue, deps.isShuttingDown);
  const ui = readFile(path.join(webDir, 'index.html'), 'utf8').then((html) => {
    const hash = (re: RegExp) => `'sha256-${createHash('sha256').update(re.exec(html)?.[1] ?? '').digest('base64')}'`;
    const csp = `default-src 'none'; script-src ${hash(/<script>([\s\S]*?)<\/script>/)}; style-src ${hash(/<style>([\s\S]*?)<\/style>/)}; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
    return { html, csp };
  });
  app.get('/', async (_req, reply) => {
    const { html, csp } = await ui;
    return reply.type('text/html').header('content-security-policy', csp).send(html);
  });

  /** Step 1: register a push before running it in HighLevel; captures every target sub-account. */
  app.post('/v1/pushes', async (req, reply) => {
    const body = z.object({ snapshotId: hlId, locationIds: locationList, label: z.string().max(200).optional() }).strict().parse(req.body);
    const { push, replayed } = await createPush(db, queue, { ...body, actor: actorOf(req.headers), idempotencyKey: idemOf(req.headers) });
    return reply.status(replayed ? 200 : 202).send(await getPush(db, push.id));
  });

  app.get('/v1/pushes', async () => ({ items: (await db.query('SELECT id, snapshot_id, label, status, actor, created_at, pushed_at FROM pushes ORDER BY created_at DESC LIMIT 50')).rows }));

  app.get('/v1/pushes/:id', async (req) => {
    const { id } = idParam.parse(req.params);
    return (await getPush(db, id)) ?? Promise.reject(notFound(`push ${id}`));
  });

  /** Step 3: the push ran in HighLevel; capture the after state. */
  app.post('/v1/pushes/:id/complete', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    await completePush(db, hl, queue, id, actorOf(req.headers));
    return reply.status(202).send(await getPush(db, id));
  });

  app.get('/v1/pushes/:id/diff', async (req) => {
    const { id } = idParam.parse(req.params);
    const { locationId } = z.object({ locationId: hlId.optional() }).parse(req.query);
    return pushDiff(db, id, locationId);
  });

  app.get('/v1/pushes/:id/audit', async (req) => {
    const { id } = idParam.parse(req.params);
    const { rows } = await db.query(
      'SELECT id, action, actor, location_id, revert_id, detail, at FROM audit_log WHERE push_id=$1 OR revert_id IN (SELECT id FROM reverts WHERE push_id=$1) ORDER BY id', [id]);
    return { items: rows };
  });

  /** Step 4: revert (or plan a revert with dryRun) for all or some sub-accounts. */
  app.post('/v1/pushes/:id/reverts', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const body = z.object({ locationIds: locationList.optional(), dryRun: z.boolean().default(false), force: z.boolean().default(false) }).strict().parse(req.body ?? {});
    const { revertId, replayed } = await requestRevert(db, queue, id, { ...body, actor: actorOf(req.headers), idempotencyKey: idemOf(req.headers) });
    return reply.status(replayed ? 200 : 202).send(await getRevert(db, revertId));
  });

  app.get('/v1/reverts/:id', async (req) => {
    const { id } = idParam.parse(req.params);
    return (await getRevert(db, id)) ?? Promise.reject(notFound(`revert ${id}`));
  });

  app.get('/v1/reverts/:id/steps', async (req) => {
    const { id } = idParam.parse(req.params);
    const { locationId } = z.object({ locationId: hlId.optional() }).parse(req.query);
    const { rows } = await db.query(
      `SELECT location_id, asset_type, asset_id, name, change, action, status, new_asset_id, detail FROM revert_steps
       WHERE revert_id=$1 AND ($2::text IS NULL OR location_id=$2) ORDER BY location_id, change, asset_type, name LIMIT 2000`, [id, locationId ?? null]);
    return { items: rows };
  });

  if (config.HIGHLEVEL_MODE === 'sandbox') {
    app.post('/v1/sandbox/seed', async (req) => {
      const body = z.object({ locations: z.number().int().min(1).max(2000).default(5) }).parse(req.body ?? {});
      return seedSandbox(db, body);
    });
    /** Plays HighLevel's part: applies the snapshot template to the push's sub-accounts, then completes the push. */
    app.post('/v1/sandbox/pushes/:id/run', async (req, reply) => {
      const { id } = idParam.parse(req.params);
      const push = await getPush(db, id);
      if (!push) throw notFound(`push ${id}`);
      if (push.status !== 'ready_to_push') throw conflict(`push is ${push.status}; wait for ready_to_push`);
      const locs = [...new Set((push.checkpoints as { location_id: string }[]).map((c) => c.location_id))];
      if (!(await applySandboxSnapshot(db, push.snapshot_id, locs))) throw notFound(`sandbox snapshot ${push.snapshot_id}`);
      await completePush(db, hl, queue, id, actorOf(req.headers));
      return reply.status(202).send(await getPush(db, id));
    });
    app.post('/v1/sandbox/locations/:locationId/drift', async (req) => {
      const { locationId } = z.object({ locationId: hlId }).parse(req.params);
      return driftSandbox(db, locationId);
    });
    app.get('/v1/sandbox/locations/:locationId/assets', async (req) => {
      const { locationId } = z.object({ locationId: hlId }).parse(req.params);
      return { items: (await db.query('SELECT asset_type, id, name, data FROM sbx_assets WHERE location_id=$1 ORDER BY asset_type, name', [locationId])).rows };
    });
  }

  return app;
}
