import { describe, expect, test } from 'bun:test';
import fc from 'fast-check';

import { CACHE_PIN_BLOCK_ID } from '@factory/droid-core/llms/client/constants';
import {
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  type ContentBlock,
  type FactoryDroidMessage,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { assembleRequestHistory } from '@/agent/requestAssembly';
import { isMessageReactionNoteText } from '@/services/messageReactionNote';
import {
  isPromptContextRow,
  promptContextMessageId,
} from '@/utils/messageUtils';
import { isStandaloneWorkspaceStateReminder } from '@/utils/systemInfo';
import {
  isCurrentDateReminderText,
  isIdeContextReminderText,
} from '@/utils/systemReminderUtils';

const isVolatileText = (text: string): boolean =>
  isCurrentDateReminderText(text) ||
  isStandaloneWorkspaceStateReminder(text) ||
  isMessageReactionNoteText(text) ||
  isIdeContextReminderText(text);

const token = fc.stringMatching(/^[A-Za-z0-9_-]{1,12}$/);

const stableBlockText = token.map((s) => `stable-context-${s}`);

const volatileBlockText = fc.oneof(
  fc
    .tuple(
      fc.integer({ min: 2024, max: 2030 }),
      fc.integer({ min: 1, max: 12 }),
      fc.integer({ min: 1, max: 28 })
    )
    .map(
      ([y, m, d]) =>
        `${SYSTEM_REMINDER_START}Current date: ${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}. Use it for time-sensitive web searches.${SYSTEM_REMINDER_END}`
    ),
  token.map(
    (d) =>
      `${SYSTEM_REMINDER_START}IMPORTANT - Current date for web search relevance: Today's date is ${d}.${SYSTEM_REMINDER_END}`
  ),
  token.map(
    (entry) =>
      `${SYSTEM_REMINDER_START}\n# The commands below ran once at session start to capture the workspace state\n$ ls\n${entry}\n${SYSTEM_REMINDER_END}`
  ),
  token.map(
    (ev) =>
      `${SYSTEM_REMINDER_START}\nPeople reacted to messages since your last turn. [${ev}]\n- thumbs up\n${SYSTEM_REMINDER_END}`
  ),
  token.map(
    (file) =>
      `${SYSTEM_REMINDER_START}\nThe user opened the file /tmp/${file}.ts in the IDE.\n${SYSTEM_REMINDER_END}`
  )
);

interface ContextRowSpec {
  promptId: string;
  revision: number;
  stable: string[];
  volatile: string[];
}

const contextRowSpec: fc.Arbitrary<ContextRowSpec> = fc
  .record({
    promptId: token,
    revision: fc.integer({ min: 1, max: 3 }),
    stable: fc.array(stableBlockText, { minLength: 0, maxLength: 3 }),
    volatile: fc.array(volatileBlockText, { minLength: 0, maxLength: 3 }),
  })
  .filter((row) => row.stable.length + row.volatile.length > 0);

const turnSpec = fc.record({
  userText: token.map((s) => `user-${s}`),
  assistantText: token.map((s) => `assistant-${s}`),
  withLaterContext: fc.boolean(),
});

function makeContextMessage(
  spec: ContextRowSpec,
  pinLastStable: boolean
): FactoryDroidMessage {
  const content: ContentBlock[] = [
    ...spec.stable.map((text, index) => ({
      type: MessageContentBlockType.Text as const,
      text,
      ...(pinLastStable && index === spec.stable.length - 1
        ? { id: CACHE_PIN_BLOCK_ID }
        : {}),
    })),
    ...spec.volatile.map((text) => ({
      type: MessageContentBlockType.Text as const,
      text,
    })),
  ];
  return {
    id: promptContextMessageId(spec.promptId, spec.revision),
    role: MessageRole.User,
    visibility: MessageVisibility.LLMOnly,
    content,
    createdAt: 1,
    updatedAt: 1,
  };
}

function stripBlockIds(
  messages: readonly FactoryDroidMessage[]
): FactoryDroidMessage[] {
  return messages.map((message) => ({
    ...message,
    content: message.content.map((block) => {
      const { id: _dropped, ...rest } = block;
      return rest;
    }),
  }));
}

describe('prompt-cache prefix pin re-derivation', () => {
  test('reloaded history with dropped block ids re-derives the same pin and never places a volatile block before it', () => {
    fc.assert(
      fc.property(
        fc
          .array(contextRowSpec, { minLength: 1, maxLength: 4 })
          .filter((rows) => rows.some((row) => row.stable.length > 0)),
        fc.array(turnSpec, { minLength: 1, maxLength: 4 }),
        (contextRows, turns) => {
          const lastStableRowIndex = contextRows.findLastIndex(
            (row) => row.stable.length > 0
          );

          const sessionStartMessages = contextRows.map((row, index) => {
            const msg = makeContextMessage(row, index === lastStableRowIndex);
            expect(isPromptContextRow(msg)).toBe(true);
            return msg;
          });

          const conversationMessages: FactoryDroidMessage[] = [];
          turns.forEach((turn, index) => {
            conversationMessages.push({
              id: `u-${index}`,
              role: MessageRole.User,
              visibility: MessageVisibility.Both,
              content: [
                { type: MessageContentBlockType.Text, text: turn.userText },
              ],
              createdAt: 10 + index * 3,
              updatedAt: 10 + index * 3,
            });
            if (turn.withLaterContext) {
              conversationMessages.push(
                makeContextMessage(
                  {
                    promptId: `later-${index}`,
                    revision: 1,
                    stable: [`later-stable-${index}`],
                    volatile: [],
                  },
                  false
                )
              );
            }
            conversationMessages.push({
              id: `a-${index}`,
              role: MessageRole.Assistant,
              visibility: MessageVisibility.Both,
              content: [
                {
                  type: MessageContentBlockType.Text,
                  text: turn.assistantText,
                },
              ],
              createdAt: 11 + index * 3,
              updatedAt: 11 + index * 3,
            });
          });

          const inMemory = [...sessionStartMessages, ...conversationMessages];
          const reloaded = stripBlockIds(inMemory);

          const assembledInMemory = assembleRequestHistory({
            rawHistory: inMemory,
            reminders: [],
            preserveTrailingAssistantMessages: true,
          });
          const assembledReloaded = assembleRequestHistory({
            rawHistory: reloaded,
            reminders: [],
            preserveTrailingAssistantMessages: true,
          });

          expect(assembledReloaded).toEqual(assembledInMemory);

          const pins: Array<{ messageIndex: number; blockIndex: number }> = [];
          assembledReloaded.forEach((message, messageIndex) => {
            message.content.forEach((block, blockIndex) => {
              if (block.id === CACHE_PIN_BLOCK_ID) {
                pins.push({ messageIndex, blockIndex });
              }
            });
          });

          expect(pins).toHaveLength(1);
          const { messageIndex, blockIndex } = pins[0]!;
          expect(messageIndex).toBe(lastStableRowIndex);

          const pinnedBlocks = assembledReloaded[messageIndex]!.content;
          for (let i = 0; i <= blockIndex; i++) {
            const block = pinnedBlocks[i]!;
            expect(block.type).toBe(MessageContentBlockType.Text);
            if (block.type === MessageContentBlockType.Text) {
              expect(isVolatileText(block.text)).toBe(false);
            }
          }
        }
      ),
      { numRuns: 200 }
    );
  });
});
