import { TOOL_LLM_ID_ARCHIVE_AGENT } from '@factory/droid-sdk-core/protocol/tools';

import { archiveAndSyncMissionAgent } from '@/services/mission-v2/agentActions';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  ArchiveAgentResult,
  InterruptAgentInput,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

export class ArchiveAgentExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  ArchiveAgentResult,
  never,
  InterruptAgentInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: InterruptAgentInput
  ): AsyncGenerator<DraftToolFeedback<ArchiveAgentResult>> {
    return runMissionTool(dependencies, {
      toolName: TOOL_LLM_ID_ARCHIVE_AGENT,
      action: (identity) =>
        archiveAndSyncMissionAgent(identity, parameters.sessionId, {
          onSideEffectCommitted: dependencies.onSideEffectCommitted,
        }),
    });
  }
}
