import { deriveCliMessages } from '@/utils/deriveCliMessages';
import { getHistoryMessageSourceId } from '@/utils/messageUtils';
import type { DeriveUiRenderCutoffOptions } from '@/utils/types';

import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * Display boundary that hides history summarized by a compaction: the first
 * visible row after the compaction anchor. Only a resolvable anchor may hide
 * history, so a missing anchor yields no boundary and the whole window stays
 * on screen.
 */
export function deriveUiRenderCutoffMessageId(
  messages: FactoryDroidMessage[],
  options?: DeriveUiRenderCutoffOptions
): string | undefined {
  const anchorMessageId = options?.anchorMessageId;
  if (!anchorMessageId) {
    return undefined;
  }
  const anchorIndex = messages.findIndex((msg) => msg.id === anchorMessageId);
  if (anchorIndex < 0) {
    return undefined;
  }

  // Wrapper-only raw messages are absent from the projection and therefore
  // cannot serve as a resolvable display boundary.
  const retainedTail = messages.slice(anchorIndex + 1);
  const firstDerivedRow = deriveCliMessages(retainedTail)[0];
  if (firstDerivedRow) {
    return getHistoryMessageSourceId(firstDerivedRow);
  }

  // An all-filtered tail still needs a durable raw boundary so progressive
  // stores can prune summarized history. deriveCliMessages explicitly resolves
  // a filtered boundary to the end of the visible projection.
  return retainedTail.at(-1)?.id;
}
