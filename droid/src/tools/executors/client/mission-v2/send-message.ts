import { MissionV2SessionKind } from '@factory/common/session';
import { TOOL_LLM_ID_SEND_MESSAGE } from '@factory/droid-sdk-core/protocol/tools';
import { MetaError } from '@factory/logging/errors';

import {
  resolveMissionRecipient,
  syncMissionAgentArchive,
} from '@/services/mission-v2/archive';
import { MissionMessageDeliveryFailureReason } from '@/services/mission-v2/enums';
import {
  deliverMissionMessage,
  getMissionMessageSender,
} from '@/services/mission-v2/messages';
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
    return runMissionTool(dependencies, {
      allowedKinds: [
        MissionV2SessionKind.Orchestrator,
        MissionV2SessionKind.Agent,
      ],
      recipientSessionId: parameters.sessionId,
      onRecipientRejected: () =>
        reportMissionMessageForbidden(TOOL_LLM_ID_SEND_MESSAGE),
      action: trackMissionMessageDelivery(
        {
          toolName: TOOL_LLM_ID_SEND_MESSAGE,
          signal: dependencies.abortSignal,
        },
        async (identity, delivery) => {
          const { sessionId, computerId, archived } =
            await resolveMissionRecipient(identity, parameters.sessionId);
          delivery.setRecipient({ sessionId, computerId });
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
          const { restored } = await deliverMissionMessage({
            recipientSessionId: sessionId,
            computerId,
            text: parameters.message,
            sender,
            signal: dependencies.abortSignal,
            restoreArchived: toAgent,
          });
          dependencies.onSideEffectCommitted?.();
          // An agent archived only on the server, as from another device
          // while its machine was away, loads without a restore there, so its
          // server record is restored here too.
          if (restored || archived) {
            const sync = await syncMissionAgentArchive(identity, sessionId, {
              archived: false,
            });
            return {
              message: sync.synced
                ? `Agent ${sessionId} was archived; it's been restored and the message delivered.`
                : `Agent ${sessionId} was archived; the message was delivered, but the server refused the restore (${sync.reason}), so the workstream's list may still show it archived.`,
            };
          }
          return {
            message: `Message queued for ${toAgent ? `agent ${sessionId}` : 'the orchestrator'}; it steers a running recipient or starts its next turn.`,
          };
        }
      ),
    });
  }
}
