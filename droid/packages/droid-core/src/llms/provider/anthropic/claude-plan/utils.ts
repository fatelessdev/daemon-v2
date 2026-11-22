import { ClaudePlanErrorCode } from './enums';
import { findErrorCode } from '../../../errors';

const CLAUDE_PLAN_ERROR_CODES = Object.values(ClaudePlanErrorCode);

/**
 * The relay's refusal code anywhere in an error's cause chain. The Anthropic
 * SDK keeps the response body as `error.error`, whose top-level `code` the
 * relay sets; found the same way as `getChatGptPlanApiErrorCode`.
 */
export function getClaudePlanErrorCode(
  error: unknown
): ClaudePlanErrorCode | undefined {
  return findErrorCode(error, CLAUDE_PLAN_ERROR_CODES);
}
