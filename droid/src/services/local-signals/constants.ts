import { LocalSignalsTriggerWindow } from '@/services/local-signals/enums';
import type { LocalSignalsTriggerDefinition } from '@/services/local-signals/types';

import type { LocalSignalsTriggerReason } from '@factory/common/api/v0/local-signals';

/** Variant key for the default (control) rubric set. */
export const DEFAULT_VARIANT = 'default';

/** Opt-in variant that shares one compaction prefix read across two rubrics. */
export const PAIRED_COMPACTION_VARIANT = 'paired_compaction_v1';

/**
 * Chat-prefix reuse window. Kept comfortably under Anthropic's ~5-minute
 * ephemeral cache TTL so a snapshot only drives reuse while the prefix is
 * plausibly still warm; an older snapshot falls back to the serialized one-shot
 * rather than paying to re-create a cold cache entry.
 */
export const CHAT_PREFIX_SNAPSHOT_MAX_AGE_MS = 4 * 60 * 1000;

/**
 * Per-trigger behavior. Exhaustive over the wire enum so a new trigger cannot
 * ship without declaring its window and cache behavior.
 */
export const LOCAL_SIGNALS_TRIGGER_DEFINITIONS: Record<
  LocalSignalsTriggerReason,
  LocalSignalsTriggerDefinition
> = {
  compaction: {
    window: LocalSignalsTriggerWindow.SNAPSHOT,
    reuseChatCache: true,
    skipUnchanged: false,
    requiresBackendSupport: false,
  },
  todo_completion: {
    window: LocalSignalsTriggerWindow.TAIL,
    reuseChatCache: false,
    skipUnchanged: false,
    requiresBackendSupport: false,
  },
  // No compiled-in rubric lists session_end; orgs opt rubrics in through the
  // Local Signals config's `triggers` map.
  session_end: {
    window: LocalSignalsTriggerWindow.SNAPSHOT,
    reuseChatCache: false,
    skipUnchanged: true,
    requiresBackendSupport: true,
  },
};
