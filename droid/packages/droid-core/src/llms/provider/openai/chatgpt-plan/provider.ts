import { CustomModelCredentialSource } from '@factory/droid-sdk-core/protocol/settings';

import { ConnectedAccountCredentialProvider } from '../../connected-accounts/provider';
import { ChatGptPlanApiErrorCode } from './enums';
import { getChatGptPlanApiErrorCode } from './utils';

/**
 * Responses fields the ChatGPT plan route rejects with a 400, per OpenAI's
 * preview limitations:
 * https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
 * `previous_response_id` is listed too because plan models only use HTTP.
 */
const CHATGPT_PLAN_UNSUPPORTED_RESPONSES_FIELDS = [
  'background',
  'conversation',
  'max_output_tokens',
  'max_tool_calls',
  'metadata',
  'moderation',
  'multi_agent',
  'previous_response_id',
  'prompt',
  'prompt_cache_retention',
  'safety_identifier',
  'temperature',
  'top_logprobs',
  'top_p',
  'truncation',
  'user',
] as const;

/** Leased-credential behavior for OpenAI models billed to the user's ChatGPT plan. */
export const chatGptPlanCredentialProvider =
  new ConnectedAccountCredentialProvider({
    credentialSource: CustomModelCredentialSource.ChatGptPlan,
    // The plan route rejects the native `tool_search` tool, so plan models
    // keep ToolSearch as an ordinary function tool.
    supportsClientToolSearch: false,
    unsupportedResponsesFields: CHATGPT_PLAN_UNSUPPORTED_RESPONSES_FIELDS,
    // ChatGPT derives prompt cache affinity from this header, not from
    // `prompt_cache_key`: OpenAI's Codex client sends it on every Responses
    // request (`build_session_headers` in codex-rs/codex-api). Without it a
    // session's requests miss the servers that cached its conversation.
    sessionAffinityHeader: 'session-id',
    // OpenAI's `subscription_sharing_*` refusals (usage limit, plan
    // unavailable, ineligible account, invalid user) are not fixed by
    // resending or by a new token.
    isRefusal: (error) => getChatGptPlanApiErrorCode(error) !== undefined,
    // An invalid user drops the cached token so the next turn picks up a
    // reconnect.
    shouldInvalidateCredential: (error) =>
      getChatGptPlanApiErrorCode(error) === ChatGptPlanApiErrorCode.InvalidUser,
  });
