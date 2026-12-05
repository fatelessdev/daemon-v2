import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { getSessionService } from '@/services/SessionService';

import type { MessageSender } from '@factory/droid-sdk-core/protocol/sessionV2';
import type { ChatSettingsCatalog } from '@factory/droid-sdk-core/protocol/tools';

/**
 * The settings operations the user's desktop or web client last offered.
 * Only ListSettings shows them to the model, so the request's tools never
 * depend on which message arrived last. A session switched to afterwards,
 * by load or initialize, starts with none.
 */
class ChatSettingsCatalogService {
  private owned?: { sessionGeneration: number; catalog: ChatSettingsCatalog };

  /**
   * Adopt the catalog a message carries. Only a human's client sends one;
   * a message without it (an agent report, a Task completion, a hidden
   * context message) keeps the current catalog, and an explicit `[]`
   * withdraws it.
   */
  adoptFromMessage(message: {
    chatSettingsCatalog?: ChatSettingsCatalog;
    sender?: MessageSender;
  }): void {
    if (message.chatSettingsCatalog === undefined || message.sender) return;
    this.owned = {
      sessionGeneration: getSessionService().getCurrentSessionGeneration(),
      catalog: message.chatSettingsCatalog,
    };
  }

  get(): ChatSettingsCatalog {
    const sessionGeneration = getSessionService().getCurrentSessionGeneration();
    return this.owned?.sessionGeneration === sessionGeneration
      ? this.owned.catalog
      : [];
  }
}

const sharedService = new ChatSettingsCatalogService();
const chatSettingsCatalogServiceDescriptor = createAgentServiceDescriptor({
  name: 'ChatSettingsCatalogService',
  lifecycle: 'agent',
  create: () => new ChatSettingsCatalogService(),
});

export function getChatSettingsCatalogService(): ChatSettingsCatalogService {
  return (
    getAgentScopedService(chatSettingsCatalogServiceDescriptor) ?? sharedService
  );
}
