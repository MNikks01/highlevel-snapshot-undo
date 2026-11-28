import { randomUUID } from 'node:crypto';
import type { Db } from '../db/index.js';

type Item = { type: string; name: string; data?: Record<string, unknown>; remove?: true };

/** The agency's baseline: what every sub-account starts with before the snapshot update. */
const BASELINE: Item[] = [
  { type: 'custom_field', name: 'Lead Source', data: { name: 'Lead Source', dataType: 'SINGLE_OPTIONS', picklistOptions: ['Google', 'Facebook', 'Referral'], position: 0 } },
  { type: 'custom_field', name: 'Budget', data: { name: 'Budget', dataType: 'MONETORY', placeholder: 'Monthly budget', position: 1 } },
  { type: 'custom_field', name: 'Preferred Time', data: { name: 'Preferred Time', dataType: 'TEXT', placeholder: 'Morning or evening', position: 2 } },
  { type: 'custom_value', name: 'Booking Link', data: { name: 'Booking Link', value: 'https://book.example.com/client' } },
  { type: 'custom_value', name: 'Office Hours', data: { name: 'Office Hours', value: 'Mon-Fri 9-5' } },
  { type: 'tag', name: 'lead', data: { name: 'lead' } },
  { type: 'tag', name: 'customer', data: { name: 'customer' } },
  { type: 'tag', name: 'legacy-promo', data: { name: 'legacy-promo' } },
  { type: 'workflow', name: 'New Lead Nurture', data: { name: 'New Lead Nurture', status: 'published', version: 3, steps: ['sms:welcome', 'wait:1d', 'email:intro'] } },
  { type: 'workflow', name: 'Appointment Reminder', data: { name: 'Appointment Reminder', status: 'published', version: 1, steps: ['sms:reminder-24h'] } },
];

/** "Agency Template v2": the snapshot update that went wrong. Modifies four assets, adds three, removes one. */
const SNAPSHOT_V2: Item[] = [
  { type: 'custom_field', name: 'Budget', data: { name: 'Budget', dataType: 'NUMERICAL', placeholder: 'Budget (USD)', position: 1 } },
  { type: 'custom_value', name: 'Booking Link', data: { name: 'Booking Link', value: 'https://book.example.com/agency-default' } },
  { type: 'workflow', name: 'New Lead Nurture', data: { name: 'New Lead Nurture', status: 'published', version: 4, steps: ['email:intro', 'wait:3d'] } },
  { type: 'custom_value', name: 'Office Hours', data: { name: 'Office Hours', value: '24/7' } },
  { type: 'custom_field', name: 'Referral Code', data: { name: 'Referral Code', dataType: 'TEXT', position: 3 } },
  { type: 'tag', name: 'promo-2026', data: { name: 'promo-2026' } },
  { type: 'workflow', name: 'Win-back', data: { name: 'Win-back', status: 'draft', version: 1, steps: ['email:we-miss-you'] } },
  { type: 'tag', name: 'legacy-promo', remove: true },
];

const newId = (type: string) => `${type.slice(0, 2)}_${randomUUID().slice(0, 12)}`;

/** Replaces the sandbox agency: `locations` sub-accounts on the baseline, plus the v2 snapshot template. */
export async function seedSandbox(db: Db, o: { locations: number; prefix?: string }) {
  const prefix = o.prefix ?? 'loc';
  const ids = Array.from({ length: o.locations }, (_, i) => `${prefix}_${String(i + 1).padStart(3, '0')}`);
  await db.tx(async (q) => {
    await q.query('DELETE FROM sbx_assets WHERE location_id = ANY($1)', [ids]);
    await q.query('DELETE FROM sbx_locations WHERE id = ANY($1)', [ids]);
    for (const [i, id] of ids.entries()) {
      await q.query('INSERT INTO sbx_locations (id, name) VALUES ($1,$2)', [id, `Client ${i + 1}`]);
      for (const a of BASELINE) await q.query('INSERT INTO sbx_assets (location_id, asset_type, id, name, data) VALUES ($1,$2,$3,$4,$5)', [id, a.type, newId(a.type), a.name, JSON.stringify(a.data)]);
    }
    await q.query("INSERT INTO sbx_snapshots (id, name, assets) VALUES ('snap_v2','Agency Template v2',$1) ON CONFLICT (id) DO UPDATE SET assets=$1", [JSON.stringify(SNAPSHOT_V2)]);
  });
  return { locations: ids, snapshotId: 'snap_v2', assetsPerLocation: BASELINE.length };
}

/** What HighLevel does on "push snapshot update": overwrite same-named assets, add new ones, drop removed ones. */
export async function applySandboxSnapshot(db: Db, snapshotId: string, locationIds: string[]) {
  const snap = (await db.query<{ assets: Item[] }>('SELECT assets FROM sbx_snapshots WHERE id=$1', [snapshotId])).rows[0];
  if (!snap) return null;
  await db.tx(async (q) => {
    for (const loc of locationIds) {
      for (const a of snap.assets) {
        if (a.remove) { await q.query('DELETE FROM sbx_assets WHERE location_id=$1 AND asset_type=$2 AND lower(name)=lower($3)', [loc, a.type, a.name]); continue; }
        const upd = await q.query('UPDATE sbx_assets SET data=$4, updated_at=now() WHERE location_id=$1 AND asset_type=$2 AND lower(name)=lower($3) RETURNING id', [loc, a.type, a.name, JSON.stringify(a.data)]);
        if (!upd.rows.length) await q.query('INSERT INTO sbx_assets (location_id, asset_type, id, name, data) VALUES ($1,$2,$3,$4,$5)', [loc, a.type, newId(a.type), a.name, JSON.stringify(a.data)]);
      }
    }
  });
  return { applied: snap.assets.length, locations: locationIds.length };
}

/** A client edits their sub-account after the push: changes the pushed "Booking Link" and the new "promo-2026" tag. */
export async function driftSandbox(db: Db, locationId: string) {
  const a = await db.query("UPDATE sbx_assets SET data = jsonb_set(data, '{value}', '\"https://book.example.com/client-custom\"'), updated_at=now() WHERE location_id=$1 AND asset_type='custom_value' AND name='Booking Link' RETURNING id", [locationId]);
  const b = await db.query("UPDATE sbx_assets SET name='promo-2026-spring', data='{\"name\":\"promo-2026-spring\"}', updated_at=now() WHERE location_id=$1 AND asset_type='tag' AND name='promo-2026' RETURNING id", [locationId]);
  return { edited: a.rows.length + b.rows.length };
}
