import { ToolExecutionLocation } from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { isSlackBotToolAvailable } from '../../utils/get-toolkit-status';
import {
  SLACK_POST_FILE_LLM_TOOL_ID,
  SLACK_POST_FILE_TOOL_ID,
  slackPostFileResultSchema,
  slackPostFileSchema,
  slackPostFileUpdateSchema,
} from './schema';

export const slackPostFileTool = createTool({
  id: SLACK_POST_FILE_TOOL_ID,
  llmId: SLACK_POST_FILE_LLM_TOOL_ID,
  backendOnly: true,
  uiGroupId: ToolUIGroupId.SlackPostFile,
  displayName: 'Post File',
  description:
    'Upload a local file to a Slack channel, thread, or DM. The filePath must point to a file on the machine running Droid.\n' +
    '\n' +
    'To DM the user directly, set `dmUser: true` and omit `channel`.\n' +
    '\n' +
    'If you include `initialComment`, it MUST ALREADY be valid Slack mrkdwn. Do NOT send GitHub-style Markdown, Mermaid Diagrams, etc.\n' +
    '\n' +
    'Quick mrkdwn cheat-sheet:\n' +
    '• Bold / emphasis ‑  *text* - DO NOT use **text** as it will not transfer.\n' +
    '• Italic ‑  _text_\n - DO NOT use __text__ as it will not transfer.\n' +
    '• Strikethrough ‑  ~text~\n - DO NOT use ~~text~~ as it will not transfer.\n' +
    '• Inline code ‑  `code`\n' +
    '• Code block ‑  ```lang\\ncode\\n```\n' +
    '• Block quote ‑  line starting with >\n' +
    '• List item ‑  • item   or   1. item - DO NOT use dashes like - as it will not transfer.\n' +
    '• Link ‑  <https://example.com|label>\n' +
    '\n' +
    'Returns Slack’s acknowledgement with channel, file id, filename, and title.',
  executionLocation: ToolExecutionLocation.Server,
  inputSchema: slackPostFileSchema,
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [
    SandboxSideEffect.FilesystemRead,
    SandboxSideEffect.ExternalService,
  ],
  outputSchemas: {
    updates: slackPostFileUpdateSchema,
    result: slackPostFileResultSchema,
  },
  toolkit: Toolkit.Slack,
  deferred: true,
  isToolEnabled: (params) =>
    isSlackBotToolAvailable(params, SLACK_POST_FILE_TOOL_ID),
});
