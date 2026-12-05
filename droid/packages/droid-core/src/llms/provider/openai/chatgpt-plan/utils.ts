import { findErrorCode } from '../../../errors';
import { ChatGptPlanApiErrorCode } from './enums';

const CHATGPT_PLAN_API_ERROR_CODES = Object.values(ChatGptPlanApiErrorCode);

/**
 * The OpenAI `subscription_sharing_*` error code anywhere in an error's
 * cause chain, when a request billed to a ChatGPT plan was refused. The
 * code, not the HTTP status, decides the recovery: a 429 limit is transient,
 * a 403 ineligibility is not.
 */
export function getChatGptPlanApiErrorCode(
  error: unknown
): ChatGptPlanApiErrorCode | undefined {
  return findErrorCode(error, CHATGPT_PLAN_API_ERROR_CODES);
}
