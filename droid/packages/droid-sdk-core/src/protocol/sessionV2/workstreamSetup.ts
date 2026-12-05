import { z } from 'zod';

import { jsonEncodedTagValueSchema } from '../session/tags/schema';
import {
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
} from './messages/enums';

import type { FactoryDroidMessage } from './messages/types';
import type { WorkstreamSetupSummary } from './types';

const WorkstreamSetupSummarySchema: z.ZodType<WorkstreamSetupSummary> =
  z.object({
    version: z.literal(1),
    starter: z
      .object({ kind: z.string().min(1), role: z.string().min(1) })
      .optional(),
    name: z.string(),
    goal: z.string(),
    machine: z.string(),
    runAs: z.string().optional(),
  });

const WorkstreamSetupSummaryFromTextSchema = jsonEncodedTagValueSchema(
  'setup'
).pipe(WorkstreamSetupSummarySchema);

const WORKSTREAM_SETUP_MESSAGE_ID_PREFIX = 'workstream-setup:';

/**
 * Id of the user-only transcript row that keeps a workstream's setup. The
 * daemon ignores a second row under an id it already holds, so the first
 * setup stays. A fork copies the row under its source's id.
 */
export function getWorkstreamSetupMessageId(sessionId: string): string {
  return `${WORKSTREAM_SETUP_MESSAGE_ID_PREFIX}${sessionId}`;
}

/**
 * Whether a message is the row that keeps a workstream's setup. It is a user
 * message only so the agent never sees it; readers that treat user messages
 * as something the user said leave it out.
 */
export function isWorkstreamSetupMessage(
  message: Pick<FactoryDroidMessage, 'id' | 'role' | 'visibility'>
): boolean {
  return (
    message.id.startsWith(WORKSTREAM_SETUP_MESSAGE_ID_PREFIX) &&
    message.role === MessageRole.User &&
    message.visibility === MessageVisibility.UserOnly
  );
}

/**
 * The setup row a launch adds, ahead of the first message, without starting
 * a turn. Its text holds no `<`, so a goal cannot close the wrapper of a
 * reader that puts messages in markup, such as search results; JSON reads
 * the escape back as the same character.
 */
export function buildWorkstreamSetupMessage(
  sessionId: string,
  setup: WorkstreamSetupSummary
) {
  return {
    messageId: getWorkstreamSetupMessageId(sessionId),
    role: MessageRole.User,
    visibility: MessageVisibility.UserOnly,
    skipAgentLoop: true,
    text: JSON.stringify(setup).replaceAll('<', '\\u003c'),
  } as const;
}

/**
 * The setup a workstream's setup row keeps. Undefined for any other message,
 * and for a setup this build cannot read, such as a newer version.
 */
export function parseWorkstreamSetupMessage(
  message: Pick<FactoryDroidMessage, 'id' | 'role' | 'visibility' | 'content'>
): WorkstreamSetupSummary | undefined {
  if (!isWorkstreamSetupMessage(message)) return undefined;
  const [block] = message.content;
  if (block?.type !== MessageContentBlockType.Text) return undefined;
  const parsed = WorkstreamSetupSummaryFromTextSchema.safeParse(block.text);
  return parsed.success ? parsed.data : undefined;
}
