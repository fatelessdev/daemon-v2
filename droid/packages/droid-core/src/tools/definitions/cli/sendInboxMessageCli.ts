import { z } from 'zod';

import { INBOX_MESSAGE_SELF_RECIPIENT } from '@factory/common/api/inbox';
import {
  DROID_TOOL_NAMES,
  ToolExecutionLocation,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { sendInboxMessageCliSchema } from './schema';

const SEND_INBOX_MESSAGE_CLI_TOOL_ID = 'send-inbox-message-cli';
const SEND_INBOX_MESSAGE_LLM_TOOL_ID = DROID_TOOL_NAMES.SendInboxMessage;

/**
 * Sends a message the agent composed to the user's Factory Inbox, or to
 * other members' inboxes. The runtime decides per call whether to ask the
 * user first: a message to anyone but the requesting user is high impact.
 */
export const sendInboxMessageCliTool = createTool({
  id: SEND_INBOX_MESSAGE_CLI_TOOL_ID,
  llmId: SEND_INBOX_MESSAGE_LLM_TOOL_ID,
  displayName: 'Send Inbox Message',
  description: `Send a message to the Factory Inbox of the user you are working for, or of other members of their organization. The recipient sees it in their inbox and, under their own notification preferences, is told of it by email and desktop notification; it is not a reply in this conversation and not a way to talk to other agents.

Use it when the user asks to be notified, emailed, alerted, or told about something ("send me a mail when it's done", "notify alice@example.com if the deploy fails"), unless they name another channel (Slack, Teams, a connector), and on your own initiative when you have something the user should see and may not be watching for: a long or background task finished or failed, a finding that changes what they would do next, something time-sensitive or blocking, or a result they would otherwise have to come back for. Do not send one for a routine reply while the user is present in the conversation, and do not duplicate what already reaches the inbox on its own: a question you ask with AskUser, a permission request, a session or workstream finishing, or a review request. Send one message per event, once the work is done, rather than progress notes or repeated reminders unless asked. A reported delivery is final: do not send the same message again, since every call writes its own copy.

\`title\` is what happened, in one line. \`body\` is the Markdown the reader needs to act, with links, complete on its own. \`recipients\` is "${INBOX_MESSAGE_SELF_RECIPIENT}" for the user you are working for, the usual choice, and/or the email addresses of members of their organization when the information is for them (the owner of the affected code, a reviewer, whoever asked); say in your reply who you messaged. In a session run by a service account, such as an automation run, "${INBOX_MESSAGE_SELF_RECIPIENT}" reaches every member of the session. A message to anyone other than "${INBOX_MESSAGE_SELF_RECIPIENT}" may be held for the user's approval first; a declined send is their decision, not an error to retry. The result names who received it and who did not; an address that was not reached is not a member with the inbox turned on, so do not retry it.`,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: sendInboxMessageCliSchema,
  outputSchemas: {
    result: z.string(),
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: true,
  toolkit: Toolkit.Base,
  deferred: true,
  sideEffects: [SandboxSideEffect.ExternalService],
  isToolEnabled: true,
});
