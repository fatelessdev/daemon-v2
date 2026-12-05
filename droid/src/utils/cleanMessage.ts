import { StreamingContentBlockType } from '@factory/droid-core/llms/client/enums';

import type { StreamingContentBlock } from '@factory/droid-core/llms/client/types';

const THINKING_TAG_REGEX = /<thinking>[\s\S]*?<\/thinking>/gi;

/**
 * Assistant text with `<thinking>...</thinking>` blocks removed.
 *
 * Use wherever a caller needs the user-facing part of an assistant turn:
 * models replay prior-turn thinking as `<thinking>` text via
 * prepareMessagesWithCaching's signature downgrade, and Gemini preview
 * sometimes returns a final turn whose only content is one of those wrappers
 * (CL-452). Unlike {@link cleanMessage} this leaves system tags and whitespace
 * alone.
 *
 * Only terminated pairs are stripped. A stream truncated mid-block keeps its
 * `<thinking>` tail, so the agent loop still counts it as visible output.
 */
export function getVisibleAssistantText(content: string): string {
  return content.replace(THINKING_TAG_REGEX, '').trim();
}

/**
 * Everything a streamed turn showed the user: its visible text plus any
 * progress updates, which arrive as thinking blocks but are written for the
 * user rather than as reasoning.
 */
export function getVisibleAssistantOutput(result: {
  content: string;
  contentBlocks?: readonly StreamingContentBlock[];
}): string {
  const parts = [getVisibleAssistantText(result.content)];
  for (const block of result.contentBlocks ?? []) {
    if (
      block.type === StreamingContentBlockType.Thinking &&
      block.progressUpdate
    ) {
      parts.push(block.content.trim());
    }
  }
  return parts.filter(Boolean).join('\n\n');
}
