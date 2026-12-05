import { MCP_AUTH_SENTINELS } from '@/exec/constants';
import { isReminderWithSentinel } from '@/utils/systemReminderUtils';

/** Whether a text block is an MCP auth-required reminder (any server set). */
export function isMcpAuthReminder(text: string): boolean {
  return isReminderWithSentinel(text, MCP_AUTH_SENTINELS.status);
}

/** Whether a text block is an auth-state update (delta or full resolution). */
export function isMcpAuthUpdateReminder(text: string): boolean {
  return isReminderWithSentinel(text, MCP_AUTH_SENTINELS.update);
}

/** Whether a text block states which MCP servers need authentication. */
export function isMcpAuthStateReminder(text: string): boolean {
  return isMcpAuthReminder(text) || isMcpAuthUpdateReminder(text);
}
