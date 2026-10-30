import { SettingsSourceTypeEnum } from '@factory/common/settings';

import {
  SettingsProvenanceSource,
  SettingsProvenanceIntent,
  SettingsProvenancePolicy,
  SettingsProvenanceReason,
} from './enums';
/** Provider IDs form the namespace in custom:<providerId>/<registryId>. */
export const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * Centralized registry of all settings resolution event descriptors.
 *
 * Every call to `createResolutionEvent` must reference an ID from this registry.
 * Unit tests verify:
 *   1. Every registry entry's `file` exists on disk.
 *   2. Every registry ID is referenced by at least one call site.
 *   3. Every `createResolutionEvent` call uses a registered ID.
 */

const SETTINGS_RESOLVER_LOC = {
  package: '@factory/runtime',
  file: 'settings/src/SettingsResolver.ts',
} as const;

const DAEMON_MODEL_CATALOG_LOC = {
  package: '@factory/daemon-core',
  file: 'models/catalog.ts',
} as const;

const SESSION_DEFAULTS_LOC = {
  package: '@factory/frontend',
  file: 'sessions/hooks/useSessionDefaultSettings.ts',
} as const;

export const RESOLUTION_REGISTRY = {
  'legacy-model-upgrade-layer': {
    package: '@factory/runtime',
    file: 'settings/src/SettingsManager.ts',
    function: 'getOrResolveSettingsCache',
  },
  'hierarchy-skip-no-defaults': {
    ...SETTINGS_RESOLVER_LOC,
    function: 'mergeHierarchyWithChain',
  },
  'hierarchy-set': {
    ...SETTINGS_RESOLVER_LOC,
    function: 'mergeHierarchyWithChain',
  },
  'hierarchy-override-session-defaults': {
    ...SETTINGS_RESOLVER_LOC,
    function: 'mergeHierarchyWithChain',
  },
  'hierarchy-skip-lower-priority': {
    ...SETTINGS_RESOLVER_LOC,
    function: 'mergeHierarchyWithChain',
  },
  'daemon-model-flag-check': {
    ...DAEMON_MODEL_CATALOG_LOC,
    function: 'buildModelResolutionEvents',
  },
  'daemon-custom-model-check': {
    ...DAEMON_MODEL_CATALOG_LOC,
    function: 'buildModelResolutionEvents',
  },
  'new-session-nav-state': {
    ...SESSION_DEFAULTS_LOC,
    function: 'useSessionDefaultSettings',
  },
  'new-session-daemon-model-fallback': {
    ...SESSION_DEFAULTS_LOC,
    function: 'useSessionDefaultSettings',
  },
  'new-session-daemon-spec-model-fallback': {
    ...SESSION_DEFAULTS_LOC,
    function: 'useSessionDefaultSettings',
  },
  'new-session-remote-feature-flags': {
    ...SESSION_DEFAULTS_LOC,
    function: 'useSessionDefaultSettings',
  },
} as const satisfies Record<
  string,
  { package: string; file: string; function: string }
>;

export const SUBAGENT_TIERS = ['light', 'medium', 'heavy'] as const;

/**
 * Stored sentinel for a subagent tier model that explicitly inherits the
 * spawning session's model. `undefined` also resolves to inherit (backwards
 * compatible); the sentinel lets an org-managed policy lock a tier to inherit
 * distinctly from "no override".
 */
export const SUBAGENT_INHERIT_MODEL = 'inherit';

const SUBAGENT_MODEL_KEYS = [
  'lightModel',
  'mediumModel',
  'heavyModel',
] as const;

const SUBAGENT_REASONING_KEYS = [
  'lightReasoningEffort',
  'mediumReasoningEffort',
  'heavyReasoningEffort',
] as const;

export const SUBAGENT_SETTING_KEYS = [
  ...SUBAGENT_MODEL_KEYS,
  ...SUBAGENT_REASONING_KEYS,
] as const;

export const MISSION_WORKER_ROLES = ['worker', 'validationWorker'] as const;

export const MISSION_SETTING_KEYS = [
  'workerModel',
  'workerReasoningEffort',
  'validationWorkerModel',
  'validationWorkerReasoningEffort',
  'skipScrutiny',
  'skipUserTesting',
] as const satisfies readonly (
  | `${(typeof MISSION_WORKER_ROLES)[number]}Model`
  | `${(typeof MISSION_WORKER_ROLES)[number]}ReasoningEffort`
  | 'skipScrutiny'
  | 'skipUserTesting'
)[];

/** Allowlist extends the existing hierarchy source owner without re-listing it. */
export const SETTINGS_PROVENANCE_SOURCES = [
  ...SettingsSourceTypeEnum.options,
  ...Object.values(SettingsProvenanceSource),
];
export const SETTINGS_PROVENANCE_INTENTS = Object.values(
  SettingsProvenanceIntent
);
export const SETTINGS_PROVENANCE_POLICIES = Object.values(
  SettingsProvenancePolicy
);
export const SETTINGS_PROVENANCE_REASONS = Object.values(
  SettingsProvenanceReason
);
