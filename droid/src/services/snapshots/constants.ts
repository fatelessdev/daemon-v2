import { z } from 'zod';

import type { SnapshotSettings } from '@/services/snapshots/types';

/** A content hash: hex SHA-256, as the content store keys its files. */
export const CONTENT_HASH = /^[a-f0-9]{64}$/;

/** A persisted number: JSON cannot carry NaN, but `1e400` parses to Infinity. */
export const PERSISTED_NUMBER = z.number().finite();

/** A persisted count or index: adding one to it still changes it. */
export const PERSISTED_COUNT = PERSISTED_NUMBER.int().nonnegative().safe();

export const DEFAULT_SNAPSHOT_SETTINGS: SnapshotSettings = {
  enabled: true,
  storageLimitMB: 100,
  retentionDays: 30,
  minBoundariesPerSession: 5,
};
