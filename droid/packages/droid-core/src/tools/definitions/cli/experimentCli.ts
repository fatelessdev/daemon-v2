import { z } from 'zod';

import { ToolExecutionLocation } from '@factory/droid-sdk-core/protocol/tools';

import { experimentCliSchema } from './schema';
import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';

/** Records, concludes, and searches experiments in the organization Experiment Ledger. */
export const experimentCliTool = createTool({
  id: 'experiment-cli',
  llmId: 'Experiment',
  displayName: 'Experiment',
  description: `Record and recall experiments in the organization Experiment Ledger. One tool, three actions: create, conclude, search. Everyone in the organization can read the ledger, so use create and conclude only when the user asked to record experiments there or the session was set up for it, and never ask a subagent to record otherwise; search needs no request.

action "create" — record a hypothesis before testing it, with \`title\` and \`hypothesis\`, plus optional \`buildsOn\` IDs of earlier experiments it reuses ideas from. Returns the experiment ID; retain it to conclude later.

action "conclude" — record the observed outcome for \`experimentId\` with \`resultsText\`, plus optional \`resultsUri\` and \`analysis\`.

action "search" — find prior experiments before starting a new one. Pass \`query\` to match titles, hypotheses, results, and analysis, or an exact experiment ID (for example one from \`buildsOn\`); omit it to list the most recent experiments. When a result includes nextCursor, pass it as \`cursor\` to fetch the next page.`,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: experimentCliSchema,
  outputSchemas: {
    result: z.string(),
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  toolkit: Toolkit.Base,
  deferred: true,
  sideEffects: [SandboxSideEffect.ExternalService],
  isToolEnabled: true,
});
