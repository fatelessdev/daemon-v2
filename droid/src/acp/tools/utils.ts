import { toolSearchCliTool } from '@factory/droid-core/tools/definitions/cli';
import {
  TOOL_LLM_ID_APPLY_PATCH,
  TOOL_LLM_ID_CREATE,
  TOOL_LLM_ID_EDIT,
  TOOL_LLM_ID_EXECUTE,
  TOOL_LLM_ID_EXIT_SPEC_MODE,
  TOOL_LLM_ID_FETCH_URL,
  TOOL_LLM_ID_GLOB,
  TOOL_LLM_ID_GREP,
  TOOL_LLM_ID_LS,
  TOOL_LLM_ID_READ,
  TOOL_LLM_ID_TODO_WRITE,
  TOOL_LLM_ID_WEB_SEARCH,
} from '@factory/droid-sdk-core/protocol/tools';

import type { ToolKind } from '@agentclientprotocol/sdk/unstable';

const BUILT_IN_TOOL_KINDS = new Map<string, ToolKind>([
  [TOOL_LLM_ID_READ, 'read'],
  [TOOL_LLM_ID_LS, 'read'],
  [TOOL_LLM_ID_CREATE, 'edit'],
  [TOOL_LLM_ID_EDIT, 'edit'],
  [TOOL_LLM_ID_APPLY_PATCH, 'edit'],
  [TOOL_LLM_ID_GREP, 'search'],
  [TOOL_LLM_ID_GLOB, 'search'],
  [toolSearchCliTool.llmId, 'search'],
  [TOOL_LLM_ID_EXECUTE, 'execute'],
  [TOOL_LLM_ID_FETCH_URL, 'fetch'],
  [TOOL_LLM_ID_WEB_SEARCH, 'fetch'],
  [TOOL_LLM_ID_TODO_WRITE, 'think'],
  [TOOL_LLM_ID_EXIT_SPEC_MODE, 'switch_mode'],
]);

/** MCP, connector, and unlisted tools have no reliable kind, so they use other. */
export function getToolKind(toolName: string): ToolKind {
  return BUILT_IN_TOOL_KINDS.get(toolName) ?? 'other';
}
