import {
  executeCliTool,
  exitSpecModeTool,
  getAgentEffectivenessUsageTool,
  generateImageTool,
  dismissHandoffItemsTool,
  endFeatureRunTool,
  HUMAN_INPUT_TOOL_IDS,
  proposeMissionTool,
  renderAgentEffectivenessReportTool,
  scriptCliTool,
  skillTool,
  slackArchiveCodeChannelTool,
  slackCreateOrUpdateCodeChannelTool,
  slackListChannelsTool,
  slackPostFileTool,
  slackPostMessageTool,
  startMissionRunTool,
  storeAgentReadinessReportRemoteTool,
  taskCliTool,
  toolSearchCliTool,
  upgradeSessionModelCliTool,
  waitForScriptCliTool,
} from '@factory/droid-core/tools/definitions';
import { ToolUIGroupId } from '@factory/droid-core/tools/enums';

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
  // Readiness tool is disabled by default, enabled via /readiness-report command
  defaults.delete(storeAgentReadinessReportRemoteTool.id);
  // Agent effectiveness usage tool is disabled by default, enabled via /agent-effectiveness-report command
  defaults.delete(getAgentEffectivenessUsageTool.id);
  defaults.delete(renderAgentEffectivenessReportTool.id);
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
