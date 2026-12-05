import { ViewSessionInputSchema } from '@factory/droid-core/tools/definitions';
import { DROID_TOOL_NAMES } from '@factory/droid-sdk-core/protocol/tools';
import { ToolAbortError } from '@factory/logging/errors';

import { readOwnedWork } from '@/api/missions';
import {
  readPendingPrompts,
  viewSessionTranscript,
  toWorkArtifacts,
  toWorkItem,
} from '@/services/mission-v2/work';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  ViewSessionInput,
  ViewSessionResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

export class ViewSessionExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  ViewSessionResult,
  never,
  ViewSessionInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: ViewSessionInput
  ): AsyncGenerator<DraftToolFeedback<ViewSessionResult>> {
    return runMissionTool(dependencies, {
      toolName: DROID_TOOL_NAMES.ViewSession,
      action: async () => {
        // Input validation passes the raw parameters on, so only this parse
        // applies the schema's trimming.
        const { sessionId, messageLimit, cursor } =
          ViewSessionInputSchema.parse(parameters);
        // Reading the session first is the ownership check: the transcript
        // routes alone would also serve a session shared with the caller.
        const signal = dependencies.abortSignal;
        let row: Awaited<ReturnType<typeof readOwnedWork>>;
        try {
          row = await readOwnedWork(sessionId, { signal });
        } catch (error) {
          if (signal?.aborted) throw new ToolAbortError();
          throw error;
        }
        const [transcript, prompts] = await Promise.all([
          viewSessionTranscript(row, { messageLimit, cursor, signal }),
          readPendingPrompts(row),
        ]);
        return {
          work: toWorkItem(row),
          artifacts: toWorkArtifacts(row),
          ...transcript,
          ...prompts,
          ...(row.drivenDirectly !== undefined && {
            drivenDirectly: row.drivenDirectly,
          }),
        };
      },
    });
  }
}
