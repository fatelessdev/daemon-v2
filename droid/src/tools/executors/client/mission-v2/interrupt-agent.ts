import { TOOL_LLM_ID_INTERRUPT_AGENT } from '@factory/droid-sdk-core/protocol/tools';

import { interruptMissionAgent } from '@/services/mission-v2/agentActions';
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
      toolName: TOOL_LLM_ID_INTERRUPT_AGENT,
      action: trackMissionMessageDelivery(
        {
          toolName: TOOL_LLM_ID_INTERRUPT_AGENT,
          signal: dependencies.abortSignal,
        },
        (identity, delivery) =>
          interruptMissionAgent(identity, parameters.sessionId, {
            delivery,
            onSideEffectCommitted: dependencies.onSideEffectCommitted,
          })
      ),
    });
  }
}
