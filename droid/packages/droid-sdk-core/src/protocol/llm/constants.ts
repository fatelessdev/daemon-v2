import type { ModelID } from './enums';

/**
 * Pseudo-model id for auto-routing. Resolved to a concrete model
 * per-turn by the local CLI router; never sent to a provider as-is.
 * Typed as its `ModelID` member so policy/settings call sites need no
 * casts; the type-position assertion (not value-level member access)
 * keeps this file outside the factory/model-id-location lint rule.
 */
export const FACTORY_ROUTER_MODEL_ID = 'auto' as ModelID.FACTORY_ROUTER;

/**
 * Fast-tier counterpart of {@link FACTORY_ROUTER_MODEL_ID}: routes to the
 * fast variant of each candidate model when one exists and is allowed.
 * Typed as its `ModelID` member for the same reason as above.
 */
export const FACTORY_ROUTER_FAST_MODEL_ID =
  'auto-fast' as ModelID.FACTORY_ROUTER_FAST;

/**
 * Canonical list of router pseudo-model ids (the value-level counterpart of
 * the `RouterID` type). Use for membership checks and exclusions (policy
 * rows, compaction/wire enums, picker filters) instead of comparing against
 * individual router constants.
 */
export const ROUTER_MODEL_IDS = [
  FACTORY_ROUTER_MODEL_ID,
  FACTORY_ROUTER_FAST_MODEL_ID,
] as const;

/**
 * Internal Droid Shield classification model ids, keyed by classification
 * task (the `DroidShieldTask` values). This map is the single source of
 * Shield model identity: the classifiers sit outside the chat `ModelID`
 * enum, are never user-selectable, and must be excluded from any
 * user-facing model picker or publicly documented (OpenAPI) model enum.
 */
export const SHIELD_MODEL_IDS = {
  risk: 'shield-risk',
  downgrade: 'shield-downgrade',
} as const;

/**
 * Every Droid Shield classifier id, for code that must cover each classifier
 * (such as tests that run once per classifier). To test one id, use
 * `isShieldModelId` from `@factory/utils/droid-shield`.
 */
export const SHIELD_MODEL_ID_VALUES = Object.values(SHIELD_MODEL_IDS);

/**
 * Prefix of every organization or user custom model id (`custom:<slug>`).
 * The `CustomModelID` type and `isCustomModelID` derive from it; schemas
 * that need a stricter check (a slug must follow) compare against it too.
 */
export const CUSTOM_MODEL_ID_PREFIX = 'custom:';
