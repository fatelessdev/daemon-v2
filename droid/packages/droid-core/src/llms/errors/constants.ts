export const DEFAULT_STREAMING_ERROR_MESSAGE =
  'There was an issue processing your message. Please switch to a different model and try again.';
/**
 * Explains an empty provider response and gives the user a recovery action.
 */
export const LLM_EMPTY_RESPONSE_ERROR_MESSAGE =
  'The model finished without producing a text answer because the provider returned an empty response. Try again or switch models.';
/** An empty response that stopped at its output limit. */
export const LLM_EMPTY_RESPONSE_OUTPUT_BUDGET_ERROR_MESSAGE =
  'The model finished without producing a text answer because it used its output budget on reasoning. Try again or switch models.';
/** An empty response whose stream closed before any stop reason arrived. */
export const LLM_EMPTY_RESPONSE_CUT_OFF_ERROR_MESSAGE =
  'The response was cut off before the model produced a text answer. Try again or switch models.';
/**
 * Stable marker used by empty-response telemetry and terminal regression
 * guards independently of the user-facing copy.
 */
export const LLM_EMPTY_RESPONSE_DIAGNOSTIC =
  'LLM response contained no usable output';
export const LLM_THROTTLING_ERROR_MESSAGE =
  'The service is currently experiencing high demand. Please try again in a moment.';
export const LLM_TEXT_FIELDS_TOO_LARGE_ERROR_MESSAGE =
  'Request contains text fields that are too large.';
/**
 * The request body, not the conversation's token count, was refused. Media and
 * large tool output are the usual cause, so the recovery names them. Keep in
 * step with the CLI's `errors:agent.requestTooLarge` copy.
 */
export const LLM_REQUEST_TOO_LARGE_ERROR_MESSAGE =
  'The request was too large for the model service to accept. Large attachments such as images or PDFs, or very large tool output, are the usual cause. Remove or shrink them, or start a new session, then try again.';
export const OVERLOADED_ERROR_MESSAGE =
  'This LLM provider is currently overloaded. Please switch to a different model and try again.';
export const LLM_NETWORK_ERROR_MESSAGE =
  'Your request to the LLM failed due to network issues. Please try again later.';
export const LLM_PROVIDER_ERROR_MESSAGE =
  'Model provider failed with an internal error. Please switch to a different model and try again.';
export const INVALID_REQUEST_MESSAGE =
  'There was an issue with your request. Please switch to a different model and try again.';
export const MODEL_NOT_FOUND_MESSAGE =
  'Requested model was not found on the API provider';
export const LLM_CONTENT_MODERATION_ERROR_MESSAGE =
  "Request failed due to triggering the model provider's content moderation policy. Please modify your message and try again.";
export const LLM_CONTEXT_LIMIT_ERROR_MESSAGE =
  'Context limit exceeded. Please remove some context and try again.';
export const LLM_HOST_DURATION_LIMIT_ERROR_MESSAGE =
  "The response exceeded the server's time limit and was cut off. Ask for a shorter response or split the task into smaller steps, then try again.";
/** A gateway reset that ended a long attempt, which is not retried. */
export const LLM_GATEWAY_LONG_RESPONSE_RESET_ERROR_MESSAGE =
  "The model gateway's connection to its provider dropped after a long response. droid didn't retry, to avoid repeating a long billed response. Ask for a shorter response or split the task, then try again.";
export const LLM_OUTPUT_DEGENERATION_ERROR_MESSAGE =
  'The model repeatedly generated the same output. For a custom model, adjust its inference settings, such as temperature or repetition penalty, or switch models and try again.';

/**
 * Backend `CantUseReason` for an enterprise per-user allotment cap. This cap
 * is enforced across every model, so an auto-swap to Droid Core cannot unblock
 * the user and must be suppressed. Kept as a string constant because the CLI
 * cannot import the backend enum.
 */
export const FACTORY_402_REASON_USER_OVER_QUOTA = 'UserOverQuota';

/** Error name the AWS SDK default credential chain rejects with. */
export const AWS_CREDENTIALS_PROVIDER_ERROR_NAME = 'CredentialsProviderError';

/** Marks headers synthesized for a Responses WebSocket rejection; never sent. */
export const RESPONSES_WS_REJECTION_HEADER = 'x-droid-responses-ws-rejection';
