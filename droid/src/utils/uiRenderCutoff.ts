import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * Display boundary that hides history summarized by a compaction: the
 * compaction's anchor, when the window holds it. A missing anchor yields no
 * boundary, and the whole window stays on screen.
 *
 * `anchorMessageId` is the last message summarized by the compaction that
 * owns the boundary: the previous LLM compaction, not the latest one, so
 * everything the latest compaction summarized stays on screen until the next
 * one. Reloads read from this anchor onward, and it never moves backwards
 * across compactions (CLI-1124 #6).
 */
export function deriveUiRenderCutoffMessageId(
  messages: FactoryDroidMessage[],
  anchorMessageId: string | undefined
): string | null {
  return anchorMessageId && messages.some((msg) => msg.id === anchorMessageId)
    ? anchorMessageId
    : null;
}
