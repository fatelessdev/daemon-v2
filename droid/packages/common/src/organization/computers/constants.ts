export const MS_PER_HOUR = 60 * 60 * 1000;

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
