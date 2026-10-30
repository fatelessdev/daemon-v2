/**
 * At most this many working or waiting participants of the mission on
 * screen are loaded ahead of being opened.
 */
export const MISSION_PRELOAD_LIMIT = 8;

/**
 * At most this many of the latest idle participants of the mission on screen
 * have the open roster wake their computers and load them ahead of being
 * opened, and at most this many such loads start per roster visit. Each one
 * its daemon has closed starts a worker there.
 */
export const MISSION_IDLE_PRELOAD_LIMIT = 5;

/**
 * At most this many of a mission's agents are read at once for each kind of
 * listing follow-up read, such as their previews or folders.
 */
export const MISSION_AGENT_READ_CONCURRENCY = 4;

/**
 * A folded mission lead in the Droids view whose activity moved lists its
 * agents again, but no sooner than this after the last listing.
 */
export const MISSION_LEAD_AGENTS_RELIST_GAP_MS = 10_000;

/**
 * How often an open PRs tab reads a lead the listing leaves out, for its
 * pull requests; the backend's read returns every message the lead saved.
 */
export const MISSION_LEAD_PULL_REQUEST_READ_MS = 10 * 60_000;

/** A mission's stored previews unchanged this long are deleted. */
export const MISSION_PREVIEW_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60_000;

/**
 * A SpawnAgent still unsettled this long is reported as stalled, once; the
 * roster shows the agent as starting the whole time.
 */
export const MISSION_AGENT_SPAWN_STALL_MS = 60_000;

/**
 * How long an agent's turn waits to read its mission's agent model settings
 * from the orchestrator's machine; past it, the turn runs on its current ones.
 */
export const MISSION_AGENT_SETTINGS_READ_TIMEOUT_MS = 5_000;

/**
 * After a failed or timed-out read of an orchestrator's machine, agents' turns
 * skip that machine this long, so an offline one stalls a turn at most once a
 * minute. A setting changes only on the orchestrator's machine, so the change
 * waits at most this long after the machine is back.
 */
export const MISSION_AGENT_SETTINGS_RETRY_MS = 60_000;

/**
 * Agents' turns reuse a read of an orchestrator's machine this long unless a
 * connection to it is already open. Every read counts as activity there, and
 * a managed computer pauses after 5 idle minutes (checked each minute), so
 * these reads alone never keep the orchestrator's computer awake. A setting
 * change reaches agents elsewhere within this long.
 */
export const MISSION_AGENT_SETTINGS_REUSE_MS = 10 * 60_000;

/**
 * How long an orchestrator's turn, from its start, waits to list its agents'
 * titles for renames a person made before its first request; past it, the
 * turn runs and the next one looks again.
 */
export const MISSION_AGENT_RENAME_READ_TIMEOUT_MS = 1_000;
