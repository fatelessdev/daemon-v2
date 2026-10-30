import { SessionTypeFilter } from '@factory/common/api/sessions';
import { AgentTurnCompletionReason } from '@factory/droid-sdk-core/protocol/droid';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import {
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { assertNever } from '@factory/utils/errors';
import {
  hasExecSessionTag,
  matchesSessionManagementTypeFilter,
} from '@factory/utils/session';

import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * Classifies a committed prompt, not a role alone. Integration/API/ACP inputs
 * remain unknown without a trusted human-trigger fact; exec may be scripted.
 */
export function classifyOnboardingPrompt({
  message,
  principalKind,
  tags,
  callingSessionId,
  isUserSubmission,
  evaluationSessionsEnabled,
}: {
  message: FactoryDroidMessage;
  principalKind?: 'human' | 'service';
  tags?: SessionTag[];
  callingSessionId?: string;
  /** Set only at the submitted-turn owner, never inferred from message role. */
  isUserSubmission?: boolean;
  evaluationSessionsEnabled: boolean;
}): 'human' | 'excluded' | 'unknown' {
  if (
    message.role !== MessageRole.User ||
    (message.visibility !== undefined &&
      message.visibility !== MessageVisibility.Both) ||
    !message.content.some(
      (block) =>
        (block.type === MessageContentBlockType.Text &&
          block.text.trim().length > 0) ||
        block.type === MessageContentBlockType.Image ||
        block.type === MessageContentBlockType.Document
    ) ||
    principalKind === 'service' ||
    message.hiddenFromUserViews ||
    message.hookEventName !== undefined ||
    message.userMessageSource === SessionOrigin.Automation ||
    message.userMessageSource === SessionOrigin.ReadinessRemediation ||
    message.userMessageSource === SessionOrigin.ReadinessEvaluation ||
    message.userMessageSource === SessionOrigin.WikiGeneration ||
    message.userMessageSource === SessionOrigin.WikiCiSetup
  )
    return 'excluded';
  if (
    hasExecSessionTag(tags) ||
    message.userMessageSource === SessionOrigin.CliExec
  )
    return 'unknown';
  if (
    !matchesSessionManagementTypeFilter({
      sessionType: SessionTypeFilter.Sessions,
      callingSessionId,
      evaluationSessionsEnabled,
      tags,
    })
  )
    return 'excluded';
  if (principalKind !== 'human' || !isUserSubmission) return 'unknown';
  switch (message.userMessageSource) {
    case SessionOrigin.CliTui:
    case SessionOrigin.Desktop:
    case SessionOrigin.Web:
      return 'human';
    default:
      return 'unknown';
  }
}

/** An observed turn ending is not necessarily a product failure. */
export function getOnboardingResponseEndOutcome(
  reason: AgentTurnCompletionReason
):
  | 'completed-without-text'
  | 'cancelled'
  | 'permission-rejected'
  | 'handoff'
  | 'interrupted'
  | 'failed' {
  switch (reason) {
    case AgentTurnCompletionReason.Completed:
      return 'completed-without-text';
    case AgentTurnCompletionReason.Cancelled:
      return 'cancelled';
    case AgentTurnCompletionReason.PermissionRejected:
      return 'permission-rejected';
    case AgentTurnCompletionReason.SpecHandoff:
      return 'handoff';
    case AgentTurnCompletionReason.ProcessExit:
      return 'interrupted';
    case AgentTurnCompletionReason.Error:
    case AgentTurnCompletionReason.StructuredOutputMissing:
    case AgentTurnCompletionReason.StructuredOutputInvalid:
    case AgentTurnCompletionReason.StructuredOutputSchemaInvalid:
    case AgentTurnCompletionReason.ModelUsageExhausted:
    case AgentTurnCompletionReason.ModelAuthenticationFailed:
    case AgentTurnCompletionReason.ModelRequestRejected:
    case AgentTurnCompletionReason.ModelProviderUnreachable:
    case AgentTurnCompletionReason.ModelProviderUnavailable:
    case AgentTurnCompletionReason.ModelRateLimited:
    case AgentTurnCompletionReason.PromptRejected:
    case AgentTurnCompletionReason.CompletionPersistenceFailed:
    case AgentTurnCompletionReason.NoApproverAvailable:
      return 'failed';
    default:
      return assertNever(reason);
  }
}
