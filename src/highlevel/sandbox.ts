import { randomUUID } from 'node:crypto';
import type { Db } from '../db/index.js';
import { RemoteError } from '../errors.js';
import { remoteRequests } from '../obs/metrics.js';
import type { Asset, AssetType, HighLevelClient } from './types.js';

export interface Faults {
  /** Probability that a call fails with a 503 before doing anything. */
  rate?: number;
  /** Probability that a write commits but its response is lost (503 after the commit). */
  lostResponseRate?: number;
  random?: () => number;
}

/** A fake agency in Postgres. All asset types are writable here, workflows included (stored as JSON definitions). */
export class SandboxClient implements HighLevelClient {
  constructor(private readonly db: Db, private readonly faults: Faults = {}) {}

  writable() { return true; }

  private roll(p?: number) { return (this.faults.random ?? Math.random)() < (p ?? 0); }

  private async call<T>(op: string, write: boolean, fn: () => Promise<T>): Promise<T> {
    if (this.roll(this.faults.rate)) {
      remoteRequests.inc({ api: 'highlevel', op, result: '503' });
      throw new RemoteError(`sandbox: injected 503 on ${op}`, 'highlevel', 503, op);
    }
    let out: T;
    try {
      out = await fn();
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new RemoteError(`${op}: name already exists`, 'highlevel', 422, op);
      throw err;
    }
    if (write && this.roll(this.faults.lostResponseRate)) {
      remoteRequests.inc({ api: 'highlevel', op, result: 'lost' });
      throw new RemoteError(`sandbox: ${op} committed but the response was lost`, 'highlevel', 503, op);
    }
    remoteRequests.inc({ api: 'highlevel', op, result: '200' });
    return out;
  }

  private async requireLocation(locationId: string, op: string) {
    if (!(await this.db.query('SELECT 1 FROM sbx_locations WHERE id=$1', [locationId])).rows.length) throw new RemoteError(`location ${locationId} not found`, 'highlevel', 404, op);
  }

  listAssets(locationId: string, type: AssetType) {
    return this.call(`list.${type}`, false, async () => {
      await this.requireLocation(locationId, `list.${type}`);
      const { rows } = await this.db.query<{ id: string; name: string; data: Record<string, unknown> }>(
        'SELECT id, name, data FROM sbx_assets WHERE location_id=$1 AND asset_type=$2 ORDER BY id', [locationId, type]);
      return rows.map((r): Asset => ({ type, id: r.id, name: r.name, data: r.data }));
    });
  }

  createAsset(locationId: string, type: AssetType, data: Record<string, unknown>) {
    return this.call(`create.${type}`, true, async () => {
      const id = `${type.slice(0, 2)}_${randomUUID().slice(0, 12)}`;
      await this.db.query('INSERT INTO sbx_assets (location_id, asset_type, id, name, data) VALUES ($1,$2,$3,$4,$5)', [locationId, type, id, String(data.name), JSON.stringify(data)]);
      return id;
    });
  }

  updateAsset(locationId: string, type: AssetType, id: string, data: Record<string, unknown>) {
    return this.call(`update.${type}`, true, async () => {
      const { rows } = await this.db.query('UPDATE sbx_assets SET name=$4, data=$5, updated_at=now() WHERE location_id=$1 AND asset_type=$2 AND id=$3 RETURNING id',
        [locationId, type, id, String(data.name), JSON.stringify(data)]);
      if (!rows.length) throw new RemoteError(`${type} ${id} not found`, 'highlevel', 404, `update.${type}`);
    });
  }

  deleteAsset(locationId: string, type: AssetType, id: string) {
    return this.call(`delete.${type}`, true, async () => {
      await this.db.query('DELETE FROM sbx_assets WHERE location_id=$1 AND asset_type=$2 AND id=$3', [locationId, type, id]);
    });
  }

  getLastPush(snapshotId: string, locationId: string) {
    return this.call('getLastPush', false, async () => ({ snapshotId, locationId, status: 'completed', source: 'sandbox' }));
  }
}
