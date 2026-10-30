import { convertMessageEventToFactoryDroidMessage } from '@factory/common/session';

import type { DroidMessageEvent } from '@/services/types';

import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

type LoadRewindHistoryParams = {
  sessionId: string | null;
  getStoreMessages: (sessionId: string) => FactoryDroidMessage[];
  getPersistedMessageEvents: (
    sessionId: string
  ) => Promise<DroidMessageEvent[]>;
  onPersistedReadError?: (error: unknown) => void;
};

export async function loadRewindHistory({
  sessionId,
  getStoreMessages,
  getPersistedMessageEvents,
  onPersistedReadError,
}: LoadRewindHistoryParams): Promise<FactoryDroidMessage[]> {
  if (!sessionId) {
    return [];
  }

  const storeMessages = getStoreMessages(sessionId);

  try {
    const persistedMessages = (await getPersistedMessageEvents(sessionId)).map(
      convertMessageEventToFactoryDroidMessage
    );

    return persistedMessages.length >= storeMessages.length
      ? persistedMessages
      : storeMessages;
  } catch (error) {
    onPersistedReadError?.(error);
    return storeMessages;
  }
}
