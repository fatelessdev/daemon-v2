import { ListSessionsInputSchema } from '@factory/droid-core/tools/definitions';
import { DROID_TOOL_NAMES } from '@factory/droid-sdk-core/protocol/tools';

import { listOwnedWork } from '@/api/missions';
import { toWorkItem } from '@/services/mission-v2/work';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  ListSessionsInput,
  ListSessionsResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

export class ListSessionsExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  ListSessionsResult,
  never,
  ListSessionsInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: ListSessionsInput
  ): AsyncGenerator<DraftToolFeedback<ListSessionsResult>> {
    return runMissionTool(dependencies, {
      toolName: DROID_TOOL_NAMES.ListSessions,
      action: async (identity) => {
        // Input validation passes the raw parameters on, so only this parse
        // applies the schema's trimming.
        const { cursor, watching } = ListSessionsInputSchema.parse(parameters);
        const { rows, nextCursor } = await listOwnedWork({
          cursor,
          ...(watching && { watchedBy: identity.missionId }),
        });
        return { items: rows.map(toWorkItem), nextCursor };
      },
    });
  }
}
