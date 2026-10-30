import type { PendingToolExecutionSource } from '@/core/types';
import { getConversationStateManager } from '@/services/ConversationStateManager';

import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

export function loadConversationHistory(
  conversationHistory: FactoryDroidMessage[]
): PendingToolExecutionSource {
  const manager = getConversationStateManager();
  manager.loadConversationHistory(conversationHistory);
  return manager;
}
