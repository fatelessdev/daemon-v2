import {
  SLACK_ARCHIVE_CODE_CHANNEL_TOOL_ID,
  SLACK_CREATE_OR_UPDATE_CODE_CHANNEL_TOOL_ID,
  SLACK_LIST_CHANNELS_TOOL_ID,
  SLACK_POST_FILE_TOOL_ID,
  SLACK_POST_MESSAGE_TOOL_ID,
} from '../definitions/slack/schema';
import { IsNativeToolEnabledParams } from '../types';

// The native Slack tools: they act through the org's Slack app rather than a
// user-credentialed connector.
const SLACK_TOOL_IDS = new Set([
  SLACK_POST_FILE_TOOL_ID,
  SLACK_POST_MESSAGE_TOOL_ID,
  SLACK_CREATE_OR_UPDATE_CODE_CHANNEL_TOOL_ID,
  SLACK_ARCHIVE_CODE_CHANNEL_TOOL_ID,
  SLACK_LIST_CHANNELS_TOOL_ID,
]);

/**
 * Whether the agent is offered one of the native Slack tools, which post
 * messages and files as the Factory bot and bind Slack code channels. A
 * session gets one only when it was started with that tool in
 * `enabledToolIds`; the org having Slack connected is not enough. The backend
 * lists them there for Slack-delegated sessions and for automation runs that
 * post as the Factory app; `droid exec --add-tools` / `--only-tools` put
 * them there for a headless run. Interactive sessions therefore see none of
 * them (they reach Slack through the user-credentialed connector). A Task
 * child whose droid lists a tool (by model-facing name or legacy id) gets
 * it only when its parent session holds the grant for it.
 *
 * This is a client-side tool-enablement gate: it decides which tools the
 * agent is offered, and it is not an authorization boundary. The backend
 * `/api/tools/slack/*` routes these tools call check the grant on the
 * caller's key.
 */
export function isSlackBotToolAvailable(
  params: IsNativeToolEnabledParams,
  toolId: string
): boolean {
  return (
    SLACK_TOOL_IDS.has(toolId) &&
    (params.enabledToolIds?.includes(toolId) ?? false)
  );
}
