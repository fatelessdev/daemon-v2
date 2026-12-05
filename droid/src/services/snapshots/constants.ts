import { z } from 'zod';

import type { SnapshotSettings } from '@/services/snapshots/types';

/** A content hash: hex SHA-256, as the content store keys its files. */
export const CONTENT_HASH = /^[a-f0-9]{64}$/;

/** A persisted number: JSON cannot carry NaN, but `1e400` parses to Infinity. */
export const PERSISTED_NUMBER = z.number().finite();

/** A persisted count or index: adding one to it still changes it. */
export const PERSISTED_COUNT = PERSISTED_NUMBER.int().nonnegative().safe();

/**
 * The eviction index format this CLI writes and the newest one it reads. A
 * file is loaded only when its version matches; a higher one is a newer
 * writer's and starts fresh. `GlobalSnapshotIndex.version` derives from this,
 * so a bump changes the writer, the schema, and the type together.
 */
export const INDEX_VERSION = 1;

export const DEFAULT_SNAPSHOT_SETTINGS: SnapshotSettings = {
  enabled: true,
  storageLimitMB: 100,
  retentionDays: 30,
  minBoundariesPerSession: 5,
};

// Eviction thresholds
export const EVICTION_TRIGGER_THRESHOLD = 0.9; // Start evicting at 90%
export const EVICTION_TARGET_THRESHOLD = 0.7; // Evict down to 70%
