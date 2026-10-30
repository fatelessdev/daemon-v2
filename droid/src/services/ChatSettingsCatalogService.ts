import type { InputJSONSchema } from '@factory/droid-core/tools/types';
import type { ChatSettingsCatalog } from '@factory/droid-sdk-core/protocol/tools';

export function buildStageSettingsChangesInputSchema(
  catalog: ChatSettingsCatalog
): InputJSONSchema {
  return {
    type: 'object',
    properties: {
      summary: {
        type: 'string',
        maxLength: 500,
        description: 'Optional concise summary of the requested changes.',
      },
      changes: {
        type: 'array',
        minItems: 1,
        maxItems: 20,
        items: {
          oneOf: catalog.map((operation) => ({
            type: 'object',
            properties: {
              operationId: {
                type: 'string',
                const: operation.operationId,
                description: `${operation.label}: ${operation.description}`,
              },
              arguments: operation.inputSchema,
            },
            required: ['operationId', 'arguments'],
            additionalProperties: false,
          })),
        },
      },
    },
    required: ['changes'],
    additionalProperties: false,
  };
}

class ChatSettingsCatalogService {
  private catalog: ChatSettingsCatalog = [];

  replace(catalog: ChatSettingsCatalog | undefined): void {
    this.catalog = catalog ?? [];
  }

  get(): ChatSettingsCatalog {
    return this.catalog;
  }
}

export const chatSettingsCatalogService = new ChatSettingsCatalogService();
