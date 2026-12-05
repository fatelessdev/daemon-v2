import { TOOL_LLM_ID_LIST_AGENTS } from '@factory/droid-sdk-core/protocol/tools';

import { MISSION_AGENT_TOOL_NAMES } from './constants';

import type { MissionAgentToolName, MissionToolName } from './types';

export function isMissionAgentToolName(
  toolName: string
): toolName is MissionAgentToolName {
  return MISSION_AGENT_TOOL_NAMES.has(toolName);
}

export function isMissionToolName(
  toolName: string
): toolName is MissionToolName {
  return (
    toolName === TOOL_LLM_ID_LIST_AGENTS || isMissionAgentToolName(toolName)
  );
}
