import { MissionV2SessionKind } from '@factory/common/session';
import { SendMessageOrchestratorInputSchema } from '@factory/droid-core/tools/definitions';
import { TOOL_LLM_ID_SEND_MESSAGE } from '@factory/droid-sdk-core/protocol/tools';
import {
  HttpStatusCode,
  isFetchErrorWithStatus,
  MetaError,
  ToolAbortError,
} from '@factory/logging/errors';
import { retry } from '@factory/utils/function';
import { buildProfileInstructionsMessage } from '@factory/utils/session';

import {
  readOwedProfileInstructions,
  settleOwedProfileInstructions,
} from '@/services/mission-v2/agentTitles';
import {
  resolveMissionRecipient,
  syncMissionAgentArchive,
} from '@/services/mission-v2/archive';
import { MissionMessageDeliveryFailureReason } from '@/services/mission-v2/enums';
import { MissionToolInputError } from '@/services/mission-v2/errors';
import {
  deliverMissionMessage,
  getMissionMessageSender,
} from '@/services/mission-v2/messages';
import {
  linkTaskHandOff,
  prependTaskBlock,
  readTaskForHandOff,
} from '@/services/mission-v2/tasks';
import {
  reportMissionMessageForbidden,
  trackMissionMessageDelivery,
} from '@/services/mission-v2/telemetry';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  SendMessageInput,
  SendMessageResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

export class SendMessageExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  SendMessageResult,
  never,
  SendMessageInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: SendMessageInput
  ): AsyncGenerator<DraftToolFeedback<SendMessageResult>> {
    // Input validation passes the raw parameters on, so only this parse
    // applies the schema's trimming.
    const { taskId } = SendMessageOrchestratorInputSchema.parse(parameters);
    return runMissionTool(dependencies, {
      toolName: TOOL_LLM_ID_SEND_MESSAGE,
      recipientSessionId: parameters.sessionId,
      onRecipientRejected: () =>
        reportMissionMessageForbidden(TOOL_LLM_ID_SEND_MESSAGE),
      action: trackMissionMessageDelivery(
        {
          toolName: TOOL_LLM_ID_SEND_MESSAGE,
          signal: dependencies.abortSignal,
          hasTaskId: taskId !== undefined,
        },
        async (identity, delivery) => {
          if (
            taskId !== undefined &&
            identity.kind !== MissionV2SessionKind.Orchestrator
          ) {
            throw MissionToolInputError.taskIdUnavailable(identity.missionId);
          }
          const signal = dependencies.abortSignal;
          // Recipient discovery is read-only and has not dispatched a message.
          // Never use this retry for delivery, where an error can follow receipt.
          const recipient = await retry(
            () => {
              if (signal?.aborted) throw new ToolAbortError();
              return resolveMissionRecipient(identity, parameters.sessionId);
            },
            {
              retries: 2,
              delay: 250,
              jitter: true,
              signal,
              logRetryWarnings: false,
              isRetryableError: (error) =>
                isFetchErrorWithStatus(error, [
                  HttpStatusCode.ServiceUnavailable,
                ]),
            }
          )().catch((error: unknown) => {
            if (signal?.aborted) throw new ToolAbortError();
            throw error;
          });
          const { sessionId, archived } = recipient;
          delivery.setRecipient(recipient);
          if (sessionId === dependencies.sessionId) {
            throw new MetaError(
              'The recipient is this session; pick an agent or the orchestrator.',
              { reason: MissionMessageDeliveryFailureReason.InvalidRecipient }
            );
          }
          const sender = getMissionMessageSender(
            identity,
            dependencies.sessionId
          );
          const toAgent = sessionId !== identity.missionId;
          const handOff =
            taskId === undefined
              ? undefined
              : await readTaskForHandOff(identity.missionId, taskId);
          // A spawn that stopped before the agent profile's instructions
          // were stored on the agent told the model to send its prompt here,
          // so they go ahead of it.
          const owedProfileInstructions = toAgent
            ? readOwedProfileInstructions(identity.missionId, sessionId)
            : undefined;
          const { restored } = await deliverMissionMessage({
            recipient,
            profileInstructions: buildProfileInstructionsMessage(
              sessionId,
              owedProfileInstructions
            ),
            text: handOff
              ? prependTaskBlock(
                  handOff,
                  {
                    missionId: identity.missionId,
                    recipientSessionId: sessionId,
                  },
                  parameters.message
                )
              : parameters.message,
            sender,
            signal,
            restoreArchived: toAgent,
            enforcementIdentity: identity,
          });
          if (owedProfileInstructions !== undefined) {
            settleOwedProfileInstructions(identity.missionId, sessionId);
          }
          dependencies.onSideEffectCommitted?.();
          // The schema's result is strict and model-facing, so a failed link
          // is told in its message rather than a field of its own.
          const linkNote = handOff
            ? await linkTaskHandOff(handOff, sessionId)
            : undefined;
          const withLinkNote = (message: string): SendMessageResult => ({
            sessionId,
            message: linkNote ? `${message}\n\n${linkNote}` : message,
          });
          // An agent archived only on the server, as from another device
          // while its machine was away, takes the message without a restore
          // there, so its server record is restored here too.
          if (restored || archived !== undefined) {
            const sync = await syncMissionAgentArchive(identity, sessionId, {
              archived: false,
            });
            return withLinkNote(
              sync.synced
                ? `Agent ${sessionId} was archived; it's been restored and the message delivered.`
                : `Agent ${sessionId} was archived; the message was delivered, but the server refused the restore (${sync.reason}), so the workstream's list may still show it archived.`
            );
          }
          return withLinkNote(
            `Message queued for ${toAgent ? `agent ${sessionId}` : 'the orchestrator'}; it steers a running recipient or starts its next turn.`
          );
        }
      ),
    });
  }
}
