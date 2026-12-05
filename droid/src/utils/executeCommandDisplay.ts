import { TOOL_LLM_ID_EXECUTE } from '@factory/droid-sdk-core/protocol/tools';

import { getSubmittedExecuteCommand } from '@/utils/command-utils';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

export function getSanitizedExecuteCommand(
  input: Record<string, unknown>
): string | null {
  const command = getSubmittedExecuteCommand(TOOL_LLM_ID_EXECUTE, input);
  return command
    ? sanitizeTerminalDisplayText(command, { stripSgr: true })
    : null;
}

export function formatExecuteCommand(command: string): string {
  return command.replace(/ (&&|\|\|) /g, '\n$1 ');
}
