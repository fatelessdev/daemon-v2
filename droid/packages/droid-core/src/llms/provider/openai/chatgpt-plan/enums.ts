/**
 * Error codes OpenAI returns on the API and token endpoints when a ChatGPT
 * plan token cannot be used. Mapped to user guidance by the CLI.
 * https://developers.openai.com/siwc#errors
 */
export enum ChatGptPlanApiErrorCode {
  UsageLimitExceeded = 'subscription_sharing_usage_limit_exceeded',
  UserNotEligible = 'subscription_sharing_user_not_eligible',
  UsageUnavailable = 'subscription_sharing_usage_unavailable',
  UnsupportedCapability = 'subscription_sharing_unsupported_capability',
  RouteNotSupported = 'subscription_sharing_route_not_supported',
  InvalidUser = 'subscription_sharing_invalid_user',
}
