import { DEFAULT_SESSION_SEARCH_SESSIONS } from '@factory/common/session';
import {
  DROID_TOOL_NAMES,
  ToolExecutionLocation,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import {
  searchSessionsCliToolSchema,
  searchSessionsResultSchema,
} from './schema';

/** Registration must apply the live tool/index gate; this descriptor alone does not. */
export const searchSessionsCliTool = createTool({
  id: 'search_sessions_cli',
  llmId: DROID_TOOL_NAMES.SearchSessions,
  uiGroupId: ToolUIGroupId.GrepTool,
  displayName: 'SearchSessions',
  description: `Search past Droid sessions locally and in the cloud by regex for earlier work absent from this conversation, not current source.
Defaults: all history, interactive top-level sessions, ${DEFAULT_SESSION_SEARCH_SESSIONS} results.
Alternate only distinctive IDs/names/rare words (term1|term2); avoid common words. Set since only for user-given time.
Sessions matching more alternatives rank first.
Compact hits retain line/message anchors.`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: searchSessionsCliToolSchema,
  outputSchemas: { result: searchSessionsResultSchema },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.FilesystemRead, SandboxSideEffect.Network],
  toolkit: Toolkit.CodeSearch,
  deferred: true,
  isToolEnabled: true,
});
