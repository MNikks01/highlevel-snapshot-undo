import { createHash } from 'node:crypto';
import type { AssetType } from '../highlevel/types.js';

/** Stable JSON: object keys sorted at every level, so equal content always hashes equal. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

export const hashData = (data: Record<string, unknown>) => createHash('sha256').update(canonical(data)).digest('hex').slice(0, 16);

export interface CkAsset { type: AssetType; id: string; name: string; hash: string; data: Record<string, unknown> }

export interface Change {
  type: AssetType; id: string; name: string;
  change: 'added' | 'modified' | 'removed';
  before?: CkAsset; after?: CkAsset;
  /** Top-level fields that differ (modified only). */
  fields?: string[];
}

const ORDER: Record<Change['change'], number> = { added: 0, modified: 1, removed: 2 };

/**
 * What a push changed in one sub-account, by asset id: added, modified or removed.
 * Ordered for reverting: deletions of added assets first (frees names), then restores, then re-creations.
 */
export function diff(before: CkAsset[], after: CkAsset[]): Change[] {
  const key = (a: CkAsset) => `${a.type}:${a.id}`;
  const b = new Map(before.map((a) => [key(a), a]));
  const a = new Map(after.map((x) => [key(x), x]));
  const out: Change[] = [];
  for (const [k, x] of a) {
    const prev = b.get(k);
    if (!prev) out.push({ type: x.type, id: x.id, name: x.name, change: 'added', after: x });
    else if (prev.hash !== x.hash) {
      const fields = [...new Set([...Object.keys(prev.data), ...Object.keys(x.data)])].filter((f) => canonical(prev.data[f]) !== canonical(x.data[f])).sort();
      out.push({ type: x.type, id: x.id, name: x.name, change: 'modified', before: prev, after: x, fields });
    }
  }
  for (const [k, prev] of b) if (!a.has(k)) out.push({ type: prev.type, id: prev.id, name: prev.name, change: 'removed', before: prev });
  return out.sort((p, q) => ORDER[p.change] - ORDER[q.change] || p.type.localeCompare(q.type) || p.id.localeCompare(q.id));
}
