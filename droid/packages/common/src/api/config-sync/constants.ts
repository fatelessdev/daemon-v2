/** Reserved local identity file; never part of a revision's payload. */
export const CONFIG_SYNC_MARKER_FILE_NAME = '.factory-sync.json';
export const CONFIG_SYNC_MARKER_SCHEMA_VERSION = 1;

/** Bound full snapshots before materialization or database publication. */
export const CONFIG_SYNC_MAX_FILE_BYTES = 1_048_576;
export const CONFIG_SYNC_MAX_ITEM_BYTES = 2_097_152;
export const CONFIG_SYNC_MAX_FILES = 256;
export const CONFIG_SYNC_MAX_PATH_BYTES = 512;
export const CONFIG_SYNC_MAX_PATH_SEGMENT_BYTES = 255;
export const CONFIG_SYNC_MAX_REVISION = '9223372036854775807';

/** Prem-only API. Clients must resolve the active organization's Prem host. */
export const CONFIG_SYNC_API_PATH = '/api/config-sync';
export const CONFIG_SYNC_MAX_METADATA_BYTES = 16_384;
export const CONFIG_SYNC_MAX_REQUEST_BYTES = 3_145_728;
export const CONFIG_SYNC_DEFAULT_PAGE_SIZE = 25;
export const CONFIG_SYNC_MAX_PAGE_SIZE = 100;
/** Bound batch work independently of the per-item payload limit. */
export const CONFIG_SYNC_MAX_BATCH_ITEMS = 100;
export const CONFIG_SYNC_MAX_BATCH_RESPONSE_BYTES = 4_194_304;
/** Keep bulk INSERT parameter counts below PostgreSQL's protocol limit. */
export const CONFIG_SYNC_MAX_BATCH_FILES = 4096;
