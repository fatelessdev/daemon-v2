/** Bound quadratic matching work for repetitive or adversarial text. */
export const CONFIG_SYNC_MAX_MERGE_LINE_PAIRS = 1_000_000;
export const CONFIG_SYNC_MAX_MERGE_LINES = 10_000;
export const CONFIG_SYNC_MAX_WRITE_ATTEMPTS = 3;
export const CONFIG_SYNC_MAX_MARKER_BYTES = 256 * 1024;
export const CONFIG_SYNC_MAX_BASE_BYTES = 8 * 1024 * 1024;
export const CONFIG_SYNC_BASE_SCHEMA_VERSION = 3;
export const CONFIG_SYNC_MAX_FOLLOWS_BYTES = 128 * 1024;
export const CONFIG_SYNC_PLUGIN_REFERENCE_FILE = 'plugin-reference.json';
/** One pull job's budget, shared by its attempts rather than renewed on retry. */
export const CONFIG_SYNC_PULL_TIMEOUT_MS = 5 * 60_000;
/** Bound folder discovery even when most entries are empty directories or excluded files. */
export const CONFIG_SYNC_MAX_CAPTURE_ENTRIES = 4096;
