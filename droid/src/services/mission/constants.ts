export const START_MISSION_RUN_PROGRESS_KIND =
  'start_mission_run_snapshot' as const;

/**
 * Default maximum number of worker attempts allowed per feature. A feature
 * accrues one entry in `workerSessionIds` each time a worker is spawned for it.
 * Once a feature reaches its effective cap, the mission is paused (rather than
 * looping forever) so a perpetually-failing feature can't burn workers in a
 * retry loop. The user can resume to grant the feature a fresh attempt budget.
 */
export const MAX_FEATURE_ATTEMPTS = 5;

/** Pause for orchestrator review after implementation scope exceeds this multiple. */
export const MISSION_SCOPE_GROWTH_MULTIPLIER = 4;

/** Ignore high ratios from tiny baselines until this much work was added. */
export const MISSION_SCOPE_GROWTH_MIN_ADDED_FEATURES = 25;

/** Shown when a session with an active migration tries to enter Mission mode. */
export const MIGRATE_ACTIVE_MISSION_ENTRY_ERROR =
  'This session is running /migrate. Start a new session to run a Mission.';

/** Shown when the hide_missions gate turns on after `/missions` was registered. */
export const MISSIONS_HIDDEN_ENTRY_ERROR =
  'Missions are turned off for your organization.';
