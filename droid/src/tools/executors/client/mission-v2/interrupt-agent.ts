import { MissionV2SessionKind } from '@factory/common/session';
import { DroidWorkingState } from '@factory/droid-sdk-core/protocol/droid';
import { TOOL_LLM_ID_INTERRUPT_AGENT } from '@factory/droid-sdk-core/protocol/tools';
import { MetaError } from '@factory/logging/errors';

import { DelegationCore } from '@/services/delegation/DelegationCore';
import { getOpenedSessionParentId } from '@/services/mission-v2/agents';
import { resolveMissionRecipient } from '@/services/mission-v2/archive';
import { MissionMessageDeliveryFailureReason } from '@/services/mission-v2/enums';
import { getMissionDelegationTarget } from '@/services/mission-v2/machines';
import { trackMissionMessageDelivery } from '@/services/mission-v2/telemetry';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  InterruptAgentInput,
  InterruptAgentResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

export class InterruptAgentExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  InterruptAgentResult,
  never,
  InterruptAgentInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: InterruptAgentInput
  ): AsyncGenerator<DraftToolFeedback<InterruptAgentResult>> {
    return runMissionTool(dependencies, {
      allowedKinds: [MissionV2SessionKind.Orchestrator],
      action: trackMissionMessageDelivery(
        {
          toolName: TOOL_LLM_ID_INTERRUPT_AGENT,
          signal: dependencies.abortSignal,
        },
        async (identity, delivery) => {
          const { sessionId, computerId } = await resolveMissionRecipient(
            identity,
            parameters.sessionId
          );
          delivery.setRecipient({ sessionId, computerId });
          if (sessionId === identity.missionId) {
            throw new MetaError(
              'InterruptAgent targets agents; the orchestrator cannot interrupt itself.',
              { reason: MissionMessageDeliveryFailureReason.InvalidRecipient }
            );
          }
          const core = new DelegationCore(
            await getMissionDelegationTarget(computerId)
          );
          const alreadyIdle = {
            sessionId,
            message: `Agent ${sessionId} is already idle; there was nothing to interrupt.`,
          };
          // An agent with no worker, such as one not reloaded since its
          // machine restarted, runs nothing; the daemon would refuse the
          // interrupt as a missing session. An archived agent can still have
          // one, as after an archive with `force`.
          const opened = await core.withController((controller) =>
            controller.listOpenedSessions({ includeArchived: true })
          );
          const own = opened.find((session) => session.sessionId === sessionId);
          if (!own) return alreadyIdle;
          const busy =
            own.workingState !== DroidWorkingState.Idle ||
            // A Script the agent released runs on after its turn, and the
            // interrupt stops it. A daemon that predates the count may hold
            // one too.
            own.backgroundWorkCount !== 0 ||
            // A subagent the agent started counts as its work, as in ListAgents.
            opened.some(
              (session) =>
                getOpenedSessionParentId(session) === sessionId &&
                session.workingState !== DroidWorkingState.Idle
            );
          if (!busy) return alreadyIdle;
          await core.interruptSession(sessionId, { waitForCompletion: false });
          dependencies.onSideEffectCommitted?.();
          return { sessionId };
        }
      ),
    });
  }
}
