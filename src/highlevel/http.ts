import { RateLimitedError, RemoteError } from '../errors.js';
import { remoteRequests } from '../obs/metrics.js';
import { withSpan } from '../obs/tracing.js';
import type { Asset, AssetType, HighLevelClient } from './types.js';

/** Token bucket so this client never exceeds the configured request rate. */
class TokenBucket {
  private tokens: number;
  private last = Date.now();
  constructor(private readonly rps: number) { this.tokens = rps; }
  async take(): Promise<void> {
    for (;;) {
      const now = Date.now();
      this.tokens = Math.min(this.rps, this.tokens + ((now - this.last) / 1000) * this.rps);
      this.last = now;
      if (this.tokens >= 1) { this.tokens -= 1; return; }
      await new Promise((r) => setTimeout(r, Math.ceil(((1 - this.tokens) / this.rps) * 1000)));
    }
  }
}

export interface HttpOptions { baseUrl: string; token: string; version: string; rps: number; fetch?: typeof fetch; now?: () => number }

/** Per type: list path, list/create envelope keys, and the fields that define the asset. */
const SPEC: Record<Exclude<AssetType, 'workflow'>, { path: string; many: string; one: string; fields: string[] }> = {
  custom_field: { path: 'customFields', many: 'customFields', one: 'customField', fields: ['name', 'dataType', 'placeholder', 'position', 'picklistOptions'] },
  custom_value: { path: 'customValues', many: 'customValues', one: 'customValue', fields: ['name', 'value'] },
  tag: { path: 'tags', many: 'tags', one: 'tag', fields: ['name'] },
};

const pick = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter((k) => o[k] !== undefined && o[k] !== null).map((k) => [k, o[k]]));

/**
 * Live HighLevel client (API v2, services.leadconnectorhq.com).
 *
 * Endpoints are from the public docs index (marketplace.gohighlevel.com/docs, read 2026-11-29):
 *   /locations/{id}/customFields, /customValues, /tags      list, create, update, delete
 *   GET /workflows/?locationId=                              list only (no write endpoint)
 *   GET /snapshots/snapshot-status/{snapshotId}/location/{locationId}
 * The public API has no endpoint to push a snapshot or to read a snapshot's contents, so pushes
 * still happen in HighLevel; this add-on records the state before and after.
 * Response envelopes ({ customFields }, { customField }, ...) are assumed and must be confirmed
 * with a real token. Workflows are read-only here: a changed workflow is reported for a manual restore.
 */
export class HttpHighLevelClient implements HighLevelClient {
  private readonly bucket: TokenBucket;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly opts: HttpOptions) {
    this.bucket = new TokenBucket(opts.rps);
    this.fetchFn = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  writable(type: AssetType) { return type !== 'workflow'; }

  private async request<T>(op: string, method: string, path: string, body?: unknown): Promise<T | null> {
    return withSpan(`highlevel.${op}`, { 'http.request.method': method, 'url.path': path.split('?')[0]! }, async () => {
      await this.bucket.take();
      let res: Response;
      try {
        res = await this.fetchFn(`${this.opts.baseUrl}${path}`, {
          method,
          headers: { Authorization: `Bearer ${this.opts.token}`, Version: this.opts.version, Accept: 'application/json', 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (err) {
        remoteRequests.inc({ api: 'highlevel', op, result: 'network' });
        throw new RemoteError(`network error: ${(err as Error).message}`, 'highlevel', 0, op);
      }
      remoteRequests.inc({ api: 'highlevel', op, result: String(res.status) });
      if (res.status === 429) {
        const after = Number(res.headers.get('retry-after') ?? 10);
        throw new RateLimitedError('highlevel', this.now() + after * 1000, '429');
      }
      if (res.status === 404) return null;
      if (!res.ok) throw new RemoteError(`${method} ${path.split('?')[0]} -> ${res.status}`, 'highlevel', res.status, op, await res.text().catch(() => ''));
      return res.status === 204 ? null : ((await res.json().catch(() => null)) as T);
    });
  }

  async listAssets(locationId: string, type: AssetType): Promise<Asset[]> {
    const loc = encodeURIComponent(locationId);
    if (type === 'workflow') {
      const out = await this.request<{ workflows: Record<string, unknown>[] }>('listWorkflows', 'GET', `/workflows/?locationId=${loc}`);
      return (out?.workflows ?? []).map((w) => ({ type, id: String(w.id), name: String(w.name), data: pick(w, ['name', 'status', 'version']) }));
    }
    const s = SPEC[type];
    const out = await this.request<Record<string, Record<string, unknown>[]>>(`list.${type}`, 'GET', `/locations/${loc}/${s.path}`);
    if (out === null) throw new RemoteError(`location ${locationId} not found`, 'highlevel', 404, `list.${type}`);
    return (out[s.many] ?? []).map((a) => ({ type, id: String(a.id), name: String(a.name), data: pick(a, s.fields) }));
  }

  async createAsset(locationId: string, type: AssetType, data: Record<string, unknown>): Promise<string> {
    if (type === 'workflow') throw new RemoteError('workflows cannot be written through the public API', 'highlevel', 501, 'createWorkflow');
    const s = SPEC[type];
    const out = await this.request<Record<string, { id: string }>>(`create.${type}`, 'POST', `/locations/${encodeURIComponent(locationId)}/${s.path}`, data);
    const id = out?.[s.one]?.id;
    if (!id) throw new RemoteError(`create ${type}: no id in response`, 'highlevel', 502, `create.${type}`, out);
    return id;
  }

  async updateAsset(locationId: string, type: AssetType, id: string, data: Record<string, unknown>): Promise<void> {
    if (type === 'workflow') throw new RemoteError('workflows cannot be written through the public API', 'highlevel', 501, 'updateWorkflow');
    const out = await this.request(`update.${type}`, 'PUT', `/locations/${encodeURIComponent(locationId)}/${SPEC[type].path}/${encodeURIComponent(id)}`, data);
    if (out === null) throw new RemoteError(`${type} ${id} not found`, 'highlevel', 404, `update.${type}`);
  }

  async deleteAsset(locationId: string, type: AssetType, id: string): Promise<void> {
    if (type === 'workflow') throw new RemoteError('workflows cannot be written through the public API', 'highlevel', 501, 'deleteWorkflow');
    await this.request(`delete.${type}`, 'DELETE', `/locations/${encodeURIComponent(locationId)}/${SPEC[type].path}/${encodeURIComponent(id)}`);
  }

  async getLastPush(snapshotId: string, locationId: string) {
    return this.request<Record<string, unknown>>('getLastPush', 'GET', `/snapshots/snapshot-status/${encodeURIComponent(snapshotId)}/location/${encodeURIComponent(locationId)}`);
  }
}
