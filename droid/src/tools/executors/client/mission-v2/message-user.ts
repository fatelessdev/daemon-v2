import { TOOL_LLM_ID_MESSAGE_USER } from '@factory/droid-sdk-core/protocol/tools';
import { MetaError } from '@factory/logging/errors';
import { readToolThreadIdInput } from '@factory/utils/session';

import { CHAT_THREAD_ID_SOURCES } from '@/services/mission-v2/constants';
import { resolveChatThreadOf } from '@/services/mission-v2/messages';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  MessageUserInput,
  MessageUserResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

async function messageUser(
  dependencies: CliClientToolDependencies,
  parameters: MessageUserInput
): Promise<MessageUserResult> {
  const messageId = dependencies.toolCallId;
  const named = readToolThreadIdInput(parameters);
  if (named === undefined) return { messageId };
  const threadId = await resolveChatThreadOf(dependencies.sessionId, named);
  if (threadId === undefined) {
    throw new MetaError(
      `${named} is not a thread or a message in this chat. Set threadId to ${CHAT_THREAD_ID_SOURCES}; omit it to post a top-level message.`,
      { reason: 'unknown_thread' }
    );
  }
  return { messageId, threadId };
}

/**
 * Posts the orchestrator's message to the human. The call itself is the
 * message: its tool call id is the message id, and its input and result are
 * what the workstream chat shows.
 */
export class MessageUserExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  MessageUserResult,
  never,
  MessageUserInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: MessageUserInput
  ): AsyncGenerator<DraftToolFeedback<MessageUserResult>> {
    return runMissionTool(dependencies, {
      toolName: TOOL_LLM_ID_MESSAGE_USER,
      action: () => messageUser(dependencies, parameters),
    });
  }
}
