/**
 * Asset types a snapshot carries into a sub-account that this add-on versions.
 * Live HighLevel API: custom fields, custom values and tags have full CRUD; workflows are read-only.
 */
export const ASSET_TYPES = ['custom_field', 'custom_value', 'tag', 'workflow'] as const;
export type AssetType = (typeof ASSET_TYPES)[number];

/** `data` holds only the fields that define the asset (no ids or timestamps), so it can be hashed and restored. */
export interface Asset { type: AssetType; id: string; name: string; data: Record<string, unknown> }

export interface HighLevelClient {
  /** Whether this client can create, update and delete this type (live: not workflows). */
  writable(type: AssetType): boolean;
  listAssets(locationId: string, type: AssetType): Promise<Asset[]>;
  createAsset(locationId: string, type: AssetType, data: Record<string, unknown>): Promise<string>;
  updateAsset(locationId: string, type: AssetType, id: string, data: Record<string, unknown>): Promise<void>;
  /** A missing asset counts as already deleted. */
  deleteAsset(locationId: string, type: AssetType, id: string): Promise<void>;
  /** HighLevel's record of the last push of a snapshot to a location, if any (GET /snapshots/snapshot-status/...). */
  getLastPush(snapshotId: string, locationId: string): Promise<Record<string, unknown> | null>;
}
