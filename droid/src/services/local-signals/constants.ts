/**
 * Chat-prefix reuse window. Kept comfortably under Anthropic's ~5-minute
 * ephemeral cache TTL so a snapshot only drives reuse while the prefix is
 * plausibly still warm; an older snapshot falls back to the serialized one-shot
 * rather than paying to re-create a cold cache entry.
 */
export const CHAT_PREFIX_SNAPSHOT_MAX_AGE_MS = 4 * 60 * 1000;
