/**
 * Codes the Claude plan relay puts on the errors it returns to Droid, in the
 * response body's top-level `code`. Each one is a refusal that resending does
 * not fix. Daemon addition (deviation row 220): Factory has no Claude plan.
 * Shaped like Factory's `ChatGptPlanApiErrorCode`.
 */
export enum ClaudePlanErrorCode {
  /** No `claude` executable was found. */
  CliMissing = 'claude_plan_cli_missing',
  /** `claude` exited or failed before it made its request (usually: not logged in). */
  CliFailed = 'claude_plan_cli_failed',
  /** `claude` is logged in with something other than a Claude plan. */
  NotSignedIn = 'claude_plan_not_signed_in',
  /** An earlier reply said this plan's requests now draw on usage credits. */
  UsageCredits = 'claude_plan_usage_credits',
  /** The plan's 5-hour or weekly limit is used up. */
  UsageLimit = 'claude_plan_usage_limit',
}
