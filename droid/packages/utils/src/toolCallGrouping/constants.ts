import {
  DROID_COMMAND_NAMES,
  DROID_TOOL_NAMES,
  droidCommandLlmId,
  TOOL_LLM_ID_APPLY_PATCH,
  TOOL_LLM_ID_ARCHIVE_AGENT,
  TOOL_LLM_ID_ASK_USER,
  TOOL_LLM_ID_CONNECT_APP,
  TOOL_LLM_ID_CREATE,
  TOOL_LLM_ID_EDIT,
  TOOL_LLM_ID_EXIT_SPEC_MODE,
  TOOL_LLM_ID_GENERATE_IMAGE,
  TOOL_LLM_ID_INTERRUPT_AGENT,
  TOOL_LLM_ID_PROPOSE_MISSION,
  TOOL_LLM_ID_RENAME_AGENT,
  TOOL_LLM_ID_SEND_MESSAGE,
  TOOL_LLM_ID_SPAWN_AGENT,
  TOOL_LLM_ID_STAGE_SETTINGS_CHANGES,
  TOOL_LLM_ID_START_MISSION_RUN,
} from '@factory/droid-sdk-core/protocol/tools';

import { ToolFamily } from './enums';

/** Planning tools never render a row and never split a group. */
export const PLAN_TOOL_NAMES: ReadonlySet<string> = new Set([
  'planning',
  'TodoWrite',
]);

/**
 * Tools whose rows carry something the user acts on or receives (a question,
 * an approval, a proposal, an auth link, an image), so they never join a
 * Script step or fold into an activity row.
 */
export const USER_FACING_TOOL_NAMES: ReadonlySet<string> = new Set([
  TOOL_LLM_ID_ASK_USER,
  TOOL_LLM_ID_CONNECT_APP,
  TOOL_LLM_ID_EXIT_SPEC_MODE,
  TOOL_LLM_ID_GENERATE_IMAGE,
  TOOL_LLM_ID_PROPOSE_MISSION,
  TOOL_LLM_ID_STAGE_SETTINGS_CHANGES,
  TOOL_LLM_ID_START_MISSION_RUN,
]);

/** File-changing tools that fold into one row when edit grouping is on. */
export const FILE_EDIT_TOOL_NAMES: ReadonlySet<string> = new Set([
  TOOL_LLM_ID_EDIT,
  TOOL_LLM_ID_CREATE,
  TOOL_LLM_ID_APPLY_PATCH,
]);

/** Back-to-back Task calls at or above this count render as one group. */
export const TASK_GROUP_MIN_SIZE = 5;

/** Longer Execute summary cycles stay as rows; this also keeps loop detection linear. */
export const MAX_EXECUTE_LOOP_SUMMARIES = 8;

/** Beyond this many providers a connector label counts them instead of naming them. */
export const PROVIDER_NAME_LIST_MAX = 2;

/**
 * The family of each action tool that agents call many times in a row. Only
 * tools that change something are here: read-only lookups group as searches,
 * and a dataset review only checks local files, so it changes nothing.
 */
export const TOOL_FAMILY_BY_NAME: ReadonlyMap<string, ToolFamily> = new Map([
  [DROID_TOOL_NAMES.CreateTask, ToolFamily.Tasks],
  [DROID_TOOL_NAMES.UpdateTask, ToolFamily.Tasks],
  [DROID_TOOL_NAMES.DeleteTask, ToolFamily.Tasks],
  [DROID_TOOL_NAMES.DecisionModel, ToolFamily.DecisionModel],
  [
    droidCommandLlmId(DROID_COMMAND_NAMES.AnalyticsReadinessStore),
    ToolFamily.ReadinessReports,
  ],
  [
    droidCommandLlmId(DROID_COMMAND_NAMES.EvalsDatasetsPublish),
    ToolFamily.EvalDatasets,
  ],
  [droidCommandLlmId(DROID_COMMAND_NAMES.LoopCreate), ToolFamily.Loops],
  [droidCommandLlmId(DROID_COMMAND_NAMES.LoopCancel), ToolFamily.Loops],
  [droidCommandLlmId(DROID_COMMAND_NAMES.LoopPause), ToolFamily.Loops],
  [droidCommandLlmId(DROID_COMMAND_NAMES.LoopResume), ToolFamily.Loops],
]);

/** Mission tools that act on one named agent. */
export const MISSION_AGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  TOOL_LLM_ID_SPAWN_AGENT,
  TOOL_LLM_ID_SEND_MESSAGE,
  TOOL_LLM_ID_INTERRUPT_AGENT,
  TOOL_LLM_ID_RENAME_AGENT,
  TOOL_LLM_ID_ARCHIVE_AGENT,
]);
