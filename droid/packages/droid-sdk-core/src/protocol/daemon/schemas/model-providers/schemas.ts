import { z } from 'zod';

import { ModelInfoSchema } from '../../../models';
import {
  CustomModelSecretPathSchema,
  ModelProviderConfigurationSchema,
} from '../../../settings';
import { JsonRpcBaseRequestSchema } from '../../../shared';
import { filterInvalidArrayEntries } from '../../../shared/schemas';
import { DaemonSettingsMethod } from '../enums';
import { DaemonListCustomModelsResultSchema } from '../settings';

export const DaemonListModelProvidersRequestParamsSchema = z.object({});
export const DaemonUpsertModelProviderRequestParamsSchema = z.object({
  configuration: z.record(z.unknown()),
  preservedSecrets: z.array(CustomModelSecretPathSchema).optional(),
  expectedRevision: z.string(),
});
export { DaemonUpsertModelProviderRequestParamsSchema as DaemonPreviewModelProviderRequestParamsSchema };
export const DaemonDeleteModelProviderRequestParamsSchema = z.object({
  id: z.string(),
  expectedRevision: z.string(),
});
export const DaemonDeleteModelProviderEntryRequestParamsSchema = z.object({
  index: z.number().int().nonnegative(),
  expectedRevision: z.string(),
  expectedEntryFingerprint: z.string(),
});

function providerRequest<
  M extends DaemonSettingsMethod,
  S extends z.ZodTypeAny,
>(method: M, params: S) {
  return JsonRpcBaseRequestSchema.extend({ method: z.literal(method), params });
}
export const DaemonListModelProvidersRequestSchema = providerRequest(
  DaemonSettingsMethod.LIST_MODEL_PROVIDERS,
  DaemonListModelProvidersRequestParamsSchema
);
export const DaemonPreviewModelProviderRequestSchema = providerRequest(
  DaemonSettingsMethod.PREVIEW_MODEL_PROVIDER,
  DaemonUpsertModelProviderRequestParamsSchema
);
export const DaemonUpsertModelProviderRequestSchema = providerRequest(
  DaemonSettingsMethod.UPSERT_MODEL_PROVIDER,
  DaemonUpsertModelProviderRequestParamsSchema
);
export const DaemonDeleteModelProviderRequestSchema = providerRequest(
  DaemonSettingsMethod.DELETE_MODEL_PROVIDER,
  DaemonDeleteModelProviderRequestParamsSchema
);
export const DaemonDeleteModelProviderEntryRequestSchema = providerRequest(
  DaemonSettingsMethod.DELETE_MODEL_PROVIDER_ENTRY,
  DaemonDeleteModelProviderEntryRequestParamsSchema
);
export const DaemonModelProviderRequestSchema = z.discriminatedUnion('method', [
  DaemonListModelProvidersRequestSchema,
  DaemonPreviewModelProviderRequestSchema,
  DaemonUpsertModelProviderRequestSchema,
  DaemonDeleteModelProviderRequestSchema,
  DaemonDeleteModelProviderEntryRequestSchema,
]);

const [
  AnthropicProviderSchema,
  OpenAIProviderSchema,
  OpenRouterProviderSchema,
  BedrockProviderSchema,
  ChatGptProviderSchema,
  OpenRouterAccountProviderSchema,
  GitHubCopilotProviderSchema,
  AzureProviderSchema,
  VercelAiGatewayAccountProviderSchema,
] = ModelProviderConfigurationSchema.options;
export const DaemonListModelProvidersResultSchema = z.object({
  invalidProviders: z
    .array(
      z.object({
        index: z.number(),
        reason: z
          .string()
          .transform((reason) =>
            reason === 'duplicate' ? 'duplicate' : 'invalid'
          ),
        entryFingerprint: z.string(),
      })
    )
    .optional(),
  providers: filterInvalidArrayEntries(
    z
      .discriminatedUnion('type', [
        AnthropicProviderSchema,
        OpenAIProviderSchema,
        OpenRouterProviderSchema,
        BedrockProviderSchema.extend({
          bedrock: BedrockProviderSchema.shape.bedrock.extend({
            awsRegion: z.string().optional(),
            bedrockBaseUrl: z.string().optional(),
          }),
        }),
        ChatGptProviderSchema,
        OpenRouterAccountProviderSchema,
        GitHubCopilotProviderSchema,
        AzureProviderSchema,
        VercelAiGatewayAccountProviderSchema,
      ])
      .and(
        z.object({
          redactedSecrets: z
            .array(
              z.array(z.string()).transform((path, context) => {
                const parsed = CustomModelSecretPathSchema.safeParse(path);
                if (parsed.success) return parsed.data;
                context.addIssue({
                  code: z.ZodIssueCode.invalid_enum_value,
                  options: [],
                  received: 'unsupported credential path',
                });
                return z.NEVER;
              })
            )
            .optional(),
        })
      )
  ),
  revision: DaemonListCustomModelsResultSchema.shape.revision,
});
export const DaemonPreviewModelProviderResultSchema = filterInvalidArrayEntries(
  z
    .object({
      disabled: z.boolean().optional(),
      modelProvider: z.string(),
      defaultReasoningEffort: z.string(),
    })
    .and(z.discriminatedUnion('disabled', ModelInfoSchema.options))
);
export const DaemonUpsertModelProviderResultSchema =
  DaemonListModelProvidersResultSchema.extend({ success: z.boolean() });
export { DaemonUpsertModelProviderResultSchema as DaemonDeleteModelProviderResultSchema };
export { DaemonUpsertModelProviderResultSchema as DaemonDeleteModelProviderEntryResultSchema };
