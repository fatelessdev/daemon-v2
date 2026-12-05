import { ToolConfirmationOutcome } from '@factory/droid-sdk-core/protocol/droid';
import { isNewSessionOutcome } from '@factory/utils';

import type { RequestPermissionResponse } from '@agentclientprotocol/sdk/unstable';

export function permissionResponseToOutcome(
  response: unknown,
  offeredOptionIds?: readonly string[]
): ToolConfirmationOutcome {
  const result = response as RequestPermissionResponse;
  if (result?.outcome?.outcome !== 'selected') {
    return ToolConfirmationOutcome.Cancel;
  }

  const selectedOptionId = result.outcome.optionId;
  const optionId = Object.values(ToolConfirmationOutcome).find(
    (outcome) => outcome === selectedOptionId
  );
  if (optionId === undefined) return ToolConfirmationOutcome.Cancel;
  if (!offeredOptionIds || offeredOptionIds.includes(optionId)) {
    // New-session handoff is TUI-only; reject it from ACP clients
    if (isNewSessionOutcome(optionId)) {
      return ToolConfirmationOutcome.Cancel;
    }
    return optionId;
  }

  return ToolConfirmationOutcome.Cancel;
}
