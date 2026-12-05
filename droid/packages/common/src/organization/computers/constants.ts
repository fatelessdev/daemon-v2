export const MS_PER_HOUR = 60 * 60 * 1000;
export const MS_PER_MINUTE = 60 * 1000;
export const MS_PER_DAY = 24 * 60 * MS_PER_MINUTE;

/**
 * Share of a compute allowance used from which it counts as low: the 80%
 * notice, the settings Upgrade action, and the `compute_upsell` exposure
 * that must cover both.
 */
export const COMPUTE_LOW_BALANCE_USED_RATIO = 0.8;

/**
 * Free hours left at or below which a session on a Factory-hosted computer
 * warns that they are running out.
 */
export const COMPUTE_RUNNING_OUT_NOTICE_MS = 30 * 60 * 1000;

/**
 * Public `metadata.errorType` on a 403 whose `metadata.reason` is a
 * `FreeComputeAllowanceBlockedReason` that needs support (fraud review).
 */
export const FREE_COMPUTE_ALLOWANCE_BLOCKED_ERROR_TYPE =
  'free_compute_allowance_blocked';

/**
 * Public `metadata.errorType` on a 403 whose `metadata.reason` is a
 * `ManagedComputersDisabledReason`. Clients treat it as permanent until an
 * administrator or billing change, and render `detail` verbatim.
 */
export const COMPUTER_POLICY_DISABLED_ERROR_TYPE = 'computer_policy_disabled';

/** `detail` on the 403 for a Remote Control computer when an administrator has disabled Remote Control. */
export const REMOTE_CONTROL_DISABLED_MESSAGE =
  'Remote Control has been disabled by your organization administrator';
