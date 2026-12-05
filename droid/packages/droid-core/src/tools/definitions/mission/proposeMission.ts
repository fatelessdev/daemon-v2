import {
  ToolExecutionLocation,
  TOOL_LLM_ID_PROPOSE_MISSION,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { proposeMissionSchema, proposeMissionResultSchema } from './schema';

export const proposeMissionTool = createTool({
  id: 'propose-mission',
  llmId: TOOL_LLM_ID_PROPOSE_MISSION,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'Propose Mission',
  description: `Present a mission plan for user review.

The proposal is the document the user reads to finalize the mission, so write it for a human reader.

The proposal should include:
1. **Plan Overview**: High-level description of what the mission will accomplish
2. **Expected Functionality**: Milestones and features, structured for readability
3. **Architecture**: A section conveying the approved high-level design.
4. **Environment Setup**: Any setup steps needed (dependencies, configuration, etc.)
5. **Infrastructure**: Services, processes, ports, and boundaries (what's allowed/off-limits)
6. **Testing Strategy**: How the mission will be tested, covering which levels apply (unit, component, integration, e2e)
7. **User Testing Strategy**: How manual user testing will work (surfaces to test, tools to use, any setup needed)
8. **Mission Readiness**: The verified dependencies/tools/SDKs the mission will use, and confirmation that the validation path is executable
9. **Non-functional Requirements**`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: proposeMissionSchema,
  outputSchemas: {
    result: proposeMissionResultSchema,
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: true,
  sideEffects: [
    SandboxSideEffect.FilesystemWrite,
    SandboxSideEffect.FilesystemRead,
  ],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});
