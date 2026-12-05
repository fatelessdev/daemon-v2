export const AGENT_DIR_NAME = '.agent';
export const AGENTS_DIR_NAME = '.agents';
export const SETTINGS_FILE_NAME = 'settings.json';
export const SETTINGS_LOCAL_FILE_NAME = 'settings.local.json';
export const INVALID_SETTINGS_FILE_REASON = 'invalid-settings-file';
/** Reason on the error that refuses to overwrite a hooks file that has invalid entries. */
export const INVALID_HOOKS_FILE_REASON = 'invalid-hooks-file';
/** Hook settings keys that are preferences rather than event handlers; a new preference in `HookSettings` is added here. */
export const HOOK_PREFERENCE_KEYS = [
  'hooksDisabled',
  'showHookOutput',
] as const;
/** Reason on the error that refuses a hooks write spanning settings files a folder cannot write together. */
export const CROSS_FILE_HOOK_WRITE_UNSUPPORTED_REASON =
  'cross-file-hook-write-unsupported';
export const HOOKS_FILE_NAME = 'hooks.json';
export const MCP_FILE_NAME = 'mcp.json';
/** The org's last authoritative auto-update decision; survives logout. */
export const UPDATE_POLICY_FILE_NAME = 'update-policy.json';
/**
 * Pending user prompts the daemon had in flight at shutdown, so a
 * restart (auto-update, sleep/wake, or manual restart) does not orphan a
 * question the user is about to answer.
 */
export const PENDING_ELICITATION_REQUESTS_FILE_NAME =
  // Keep reading snapshots written by the original AskUser-only implementation.
  'pending-askuser-requests.json';

/**
 * The user-level (`~/.factory`) trusted files that sit on the sandbox
 * deny-write floor and that the CLI must still be able to commit from inside
 * a seal. A sealed whole-process child commits them through its supervisor;
 * the same list tells the floor which files that broker may touch.
 */
export const USER_SETTINGS_FILE_NAMES = [
  SETTINGS_FILE_NAME,
  SETTINGS_LOCAL_FILE_NAME,
  HOOKS_FILE_NAME,
  MCP_FILE_NAME,
  UPDATE_POLICY_FILE_NAME,
  PENDING_ELICITATION_REQUESTS_FILE_NAME,
] as const;

/**
 * Org managed-settings disk snapshot files as path segments relative to the
 * factory dir (`~/.factory`): the primary first, then the companion the
 * atomic JSON store keeps beside it. One owner for the cache itself, the
 * whole-process sandbox bootstrap that probes for a snapshot before loading
 * the settings module graph, and the sandbox deny-write floor that keeps a
 * confined command from forging the policy the seal later trusts.
 *
 * The pair sits at the factory dir root, beside the other trusted config,
 * rather than under the operational `cache/` root. Inside an always-writable
 * root the OS sandbox can protect a floor file only by pinning its inode,
 * and the supervisor's own atomic snapshot refresh (temp file + rename)
 * replaces that inode, which detaches the pin and leaves the path writable
 * for the rest of the sandbox's life. Under the read-only root the deny is
 * directory-level, so a refreshed snapshot stays read-only and its new
 * content is visible to the sealed process.
 */
export const ORG_SETTINGS_DISK_CACHE_RELATIVE_PATHS = [
  ['org-managed-settings.cache.json'],
  ['org-managed-settings.cache.json.backup'],
] as const;

/**
 * Where the org managed-settings snapshot pair lived before it moved to the
 * factory dir root. Nothing reads these paths. The cache's clear removes
 * them, because an older build run on the same home still adopts a pair left
 * here. This constant and the clear's removals of these paths can be deleted
 * once no build that adopts a pair left here is still in use.
 */
export const LEGACY_ORG_SETTINGS_DISK_CACHE_RELATIVE_PATHS = [
  ['cache', 'org-managed-settings.json'],
  ['cache', 'org-managed-settings.json.backup'],
] as const;

/**
 * End-to-end deadline for remote org-managed settings sources. The Factory
 * API and custom-URL paths share one authority budget so neither can retain a
 * startup consumer on a black-holed connection.
 */
export const MANAGED_SETTINGS_REMOTE_TIMEOUT_MS = 15_000;

/**
 * Bound on the joined (startup-blocking) wait for a cold org-settings fetch;
 * matches the folder-trust flag-warm race precedent. The fetch itself
 * continues in the background and corrects the resolution on completion.
 * The dynamic-config level has no bound of its own: it joins the flags load,
 * whose owner carries the budget. Tests assert the resolution settles at
 * exactly this boundary.
 */
export const ORG_SETTINGS_COLD_WAIT_MS = 3_000;

/**
 * Retry floor after a degraded (non-auth) org-settings load. A degraded
 * completion releases the value cache so the next resolution retries; this
 * floor keeps that retry cadence time-owned instead of reader-owned, so a
 * hot settings-read loop cannot become a continuous managed-settings
 * refetch storm while the endpoint is unreachable.
 */
export const ORG_SETTINGS_FAILED_LOAD_RETRY_MS = 30_000;
/**
 * Age below which the shared API policy is served as fresh. A load that
 * finds it older starts one revalidating request.
 */
export const ORG_SETTINGS_SHARED_CACHE_TTL_MS = 60_000;
/**
 * Age below which the shared owner still serves its cached API policy,
 * marked stale, while the request revalidating it runs: to the load that
 * starts the request, to a load whose own wait on it ends first, and in
 * place of a failed request's answer. One turn can run on policy this old;
 * the revalidated answer applies to the next. Older policy holds every load
 * until the request answers.
 */
export const ORG_SETTINGS_SHARED_STALE_MS = 15 * 60_000;

/**
 * Root-level settings.json session keys from before sessionDefaultSettings
 * existed. Parsed reads migrate them into sessionDefaultSettings (existing
 * nested values win) and drop them from the parsed root.
 */
export const LEGACY_SESSION_FIELDS = [
  'model',
  'reasoningEffort',
  'autonomyMode',
  'specModeModel',
  'specModeReasoningEffort',
] as const;

/**
 * Root-level settings.json key the member's Auto Model pick toggle had before
 * it was named `showRoutedModel`. Parsed reads migrate it (an existing
 * `showRoutedModel` wins) and drop it from the parsed root.
 */
export const LEGACY_SHOW_ROUTED_MODEL_FIELD = 'routedModelVisibilityEnabled';

/**
 * Message carried by the error thrown when a sandboxed child cannot load its
 * required runtime-settings overlay. Callers detect this via
 * `isRequiredRuntimeSettingsOverlayError` to fail closed instead of booting on
 * default settings.
 */
export const REQUIRED_RUNTIME_SETTINGS_OVERLAY_ERROR =
  'Failed to load required runtime settings overlay';
