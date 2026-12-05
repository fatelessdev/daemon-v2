import {
  ToolExecutionLocation,
  TOOL_LLM_ID_START_SESSION,
  TOOL_LLM_ID_START_WORKSTREAM,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import {
  StartSessionInputSchema,
  StartedWorkResultSchema,
  StartWorkstreamInputSchema,
} from './schema';

const START_WORK_TOOL_SHARED = {
  uiGroupId: ToolUIGroupId.Planning,
  executionLocation: ToolExecutionLocation.Client,
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: true,
  sideEffects: [SandboxSideEffect.ExternalService],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
} as const;

export const startSessionTool = createTool({
  ...START_WORK_TOOL_SHARED,
  id: 'start-session',
  llmId: TOOL_LLM_ID_START_SESSION,
  displayName: 'Start Session',
  description: `Start a new session for the user and send it its opening prompt. Use it for one focused piece of work that needs a shell, a repository or file changes, which you cannot do yourself.

The session belongs to the user, not to you: it shows up in their own session list like one they started, keeps running after you stop, and is never your child. It runs on this computer unless you name another of the user's computers with \`computerId\`; set \`workingDirectory\` to the repository checkout it should work in.

The prompt is all the session knows, so include the goal, the repository, the constraints and what done looks like. The result is the new session's id. You watch it by default; set \`watch: false\` to skip. Check on it any time with ListSessions and ViewSession. Do not start a second session for the same request when a call fails after naming a created session.`,
  inputSchema: StartSessionInputSchema,
  outputSchemas: { result: StartedWorkResultSchema },
});

export const startWorkstreamTool = createTool({
  ...START_WORK_TOOL_SHARED,
  id: 'start-workstream',
  llmId: TOOL_LLM_ID_START_WORKSTREAM,
  displayName: 'Start Workstream',
  description: `Start a new workstream for the user: an orchestrator session that splits a larger goal into parts and runs an agent for each. Use it for work too big or too spread out for one session; use StartSession for anything one session can finish.

The workstream belongs to the user, not to you: it shows up in their own list like one they started and keeps running after you stop. Its orchestrator runs on this computer unless you name another of the user's computers with \`target.computerId\`; set \`target.workingDirectory\` to the repository checkout it should start in. List \`machines\` only when its agents should also run elsewhere: each machine's target is one of the user's computers or a Factory Environment (\`templateId\`) that gets a fresh computer for each agent.

The brief is the orchestrator's opening message and all it knows, so include the goal, the repositories, the constraints and what done looks like. The user sees the name, computer and brief before it starts, unless their autonomy level lets it start without asking. The result is the orchestrator's session id. You watch it by default; set \`watch: false\` to skip. Check on it any time with ListSessions and ViewSession.`,
  inputSchema: StartWorkstreamInputSchema,
  outputSchemas: { result: StartedWorkResultSchema },
});
