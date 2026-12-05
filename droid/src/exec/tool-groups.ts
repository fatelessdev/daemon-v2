import {
  executeCliTool,
  exitSpecModeTool,
  generateImageTool,
  dismissHandoffItemsTool,
  endFeatureRunTool,
  HUMAN_INPUT_TOOL_IDS,
  proposeMissionTool,
  scriptCliTool,
  skillTool,
  slackArchiveCodeChannelTool,
  slackCreateOrUpdateCodeChannelTool,
  slackListChannelsTool,
  slackPostFileTool,
  slackPostMessageTool,
  startMissionRunTool,
  taskCliTool,
  toolSearchCliTool,
  upgradeSessionModelCliTool,
  waitForScriptCliTool,
} from '@factory/droid-core/tools/definitions';
import { ToolUIGroupId } from '@factory/droid-core/tools/enums';
import {
  TOOL_LLM_ID_EXECUTE,
  TOOL_LLM_ID_GLOB,
  TOOL_LLM_ID_GREP,
  TOOL_LLM_ID_LS,
  TOOL_LLM_ID_READ,
  TOOL_LLM_ID_SCRIPT,
  TOOL_LLM_ID_TODO_WRITE,
  TOOL_LLM_ID_WAIT_FOR_SCRIPT,
} from '@factory/droid-sdk-core/protocol/tools';

import { getTUIToolRegistry } from '@/tools/registry';

export function buildToolGroups(): {
  readOnlyToolIds: string[];
  editToolIds: string[];
  executeToolIds: string[];
  allToolIds: string[];
} {
  const registry = getTUIToolRegistry();
  const tools = registry.getAllTools();

  const allToolIds = tools.map((t) => t.id);

  const editToolIds = tools
    .filter(
      (t) =>
        t.uiGroupId === ToolUIGroupId.EditFile ||
        t.uiGroupId === ToolUIGroupId.CreateFile
    )
    .map((t) => t.id);

  const executeToolIds = tools
    .filter((t) => t.uiGroupId === ToolUIGroupId.ExecuteTerminalCommand)
    .map((t) => t.id);

  const readOnlyToolIds = tools
    .filter(
      (t) => !editToolIds.includes(t.id) && !executeToolIds.includes(t.id)
    )
    .map((t) => t.id);

  return { readOnlyToolIds, editToolIds, executeToolIds, allToolIds };
}

/**
 * Returns the set of tool IDs available in read-only exec mode (when --auto is not provided).
 * Includes all read-only tools plus Execute (for low-risk commands), the Script
 * carriers, and Skill.
 * Edit tools (Create, Edit, ApplyPatch), Task, and other privileged tools are excluded.
 */
export function getReadOnlyModeToolIds(): Set<string> {
  const { readOnlyToolIds } = buildToolGroups();
  const defaults = new Set(readOnlyToolIds);
  defaults.add(executeCliTool.id);
  // Script is transport, not capability: every nested call it dispatches is
  // gated by this same allowlist and the per-call permission preflight, so a
  // Script-only session keeps a carrier without widening what it may reach.
  defaults.add(scriptCliTool.id);
  defaults.add(waitForScriptCliTool.id);
  defaults.add(toolSearchCliTool.id);
  // Skill tool is always available (filtering happens in generateToolsFromRegistry if no skills exist)
  defaults.add(skillTool.id);
  // Exclude exitSpecMode from defaults - it's added conditionally when --use-spec is used
  defaults.delete(exitSpecModeTool.id);
  // Slack tools require explicit selection via --only-tools or --add-tools
  defaults.delete(slackPostFileTool.id);
  defaults.delete(slackPostMessageTool.id);
  defaults.delete(slackCreateOrUpdateCodeChannelTool.id);
  defaults.delete(slackArchiveCodeChannelTool.id);
  defaults.delete(slackListChannelsTool.id);
  // Human-input tools need someone at the terminal; AskUser also requires
  // askUserToolEnabled=true.
  for (const toolId of HUMAN_INPUT_TOOL_IDS) {
    defaults.delete(toolId);
  }
  // Task tool is disabled by default and should only be added if we are at an allowed depth
  defaults.delete(taskCliTool.id);
  // Exclude tools that mutate session or mission state without an impact gate
  defaults.delete(upgradeSessionModelCliTool.id);
  defaults.delete(generateImageTool.id);
  defaults.delete(proposeMissionTool.id);
  defaults.delete(startMissionRunTool.id);
  defaults.delete(endFeatureRunTool.id);
  defaults.delete(dismissHandoffItemsTool.id);
  return defaults;
}

/**
 * Built-in tools a /btw side chat may dispatch, by LLM name: local reads
 * only. A closed list rather than a subtraction from read-only mode, which is
 * default-in, so a new network or connector-like tool stays out of side chats
 * until someone adds it here. Execute runs only commands the side-chat gate
 * proves read-only, and Script's nested calls each pass that gate.
 */
const SIDE_CHAT_TOOL_LLM_IDS: ReadonlySet<string> = new Set([
  TOOL_LLM_ID_READ,
  TOOL_LLM_ID_GREP,
  TOOL_LLM_ID_GLOB,
  TOOL_LLM_ID_LS,
  TOOL_LLM_ID_EXECUTE,
  TOOL_LLM_ID_SCRIPT,
  TOOL_LLM_ID_WAIT_FOR_SCRIPT,
  TOOL_LLM_ID_TODO_WRITE,
  skillTool.llmId,
]);

/**
 * Whether a /btw side chat may dispatch the tool named `toolName` (its LLM
 * name). The side chat advertises the main session's full catalog so its
 * request prefix stays cache-identical; this is the execution-time boundary.
 * It only narrows read-only mode, which stays the owner of what a read-only
 * session may dispatch.
 */
export function isToolAllowedInSideChat(toolName: string): boolean {
  if (!SIDE_CHAT_TOOL_LLM_IDS.has(toolName)) {
    return false;
  }
  const tool = getTUIToolRegistry().getToolByLlmId(toolName);
  return tool !== undefined && getReadOnlyModeToolIds().has(tool.id);
}
