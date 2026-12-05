import {
  CUSTOM_MODEL_PROVIDER_PRESETS,
  CustomModelConfigurationSchema,
} from '@factory/common/settings';
import { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';
import {
  ModelProviderAuthoringSchema,
  ByokProviderType,
} from '@factory/droid-sdk-core/protocol/settings';

import { isConnectedModelProvider } from '../integrations/modelProviders';
import { PROVIDER_ID_PATTERN } from './constants';

import type { ConnectedModelProviderType } from '@factory/common/integrations';
import type { z } from 'zod';

/**
 * The `azure` custom model every row of an Azure provider derives from, for
 * checking a provider against the canonical Azure authoring rules.
 */
export function getAzureProviderModelCandidate(
  provider: Pick<
    Extract<
      z.infer<typeof ModelProviderAuthoringSchema>,
      { type: ByokProviderType.Azure }
    >,
    'azure' | 'apiKey' | 'apiKeyHelper' | 'apiKeyHelperTtlMs' | 'extraHeaders'
  >
) {
  const { azure, apiKey, apiKeyHelper, apiKeyHelperTtlMs, extraHeaders } =
    provider;
  return {
    model: 'provider',
    provider: ModelProvider.ANTHROPIC,
    azure,
    apiKey,
    apiKeyHelper,
    apiKeyHelperTtlMs,
    extraHeaders,
  };
}

export const ModelProviderEditorSchema = ModelProviderAuthoringSchema.refine(
  (provider) => PROVIDER_ID_PATTERN.test(provider.id),
  { path: ['id'] }
)
  .superRefine((provider, ctx) => {
    const shape = CustomModelConfigurationSchema.innerType().shape;
    const report = (
      result:
        | { success: true }
        | { success: false; error: { issues: z.ZodIssue[] } },
      path: (string | number)[]
    ) => {
      if (result.success) return;
      const issue = result.error.issues[0];
      if (issue) ctx.addIssue({ ...issue, path: [...path, ...issue.path] });
    };
    for (const [id, override] of Object.entries(provider.modelOverrides ?? {}))
      report(shape.model.optional().safeParse(override.model), [
        'modelOverrides',
        id,
        'model',
      ]);
    if (
      provider.type === ByokProviderType.Bedrock ||
      isConnectedModelProvider(provider)
    )
      return;
    if (provider.type === ByokProviderType.Azure) {
      // The rows it derives must be valid Azure custom models.
      report(
        CustomModelConfigurationSchema.safeParse(
          getAzureProviderModelCandidate(provider)
        ),
        []
      );
      return;
    }
    for (const field of [
      'apiKey',
      'apiKeyHelper',
      'apiKeyHelperTtlMs',
      'baseUrl',
      'extraHeaders',
    ] as const)
      report(shape[field].safeParse(provider[field]), [field]);
    const preset = CUSTOM_MODEL_PROVIDER_PRESETS.find(
      (candidate) => candidate.id === provider.type
    );
    // Reuse the canonical cross-field auth rules with valid validation-only context.
    report(
      CustomModelConfigurationSchema.safeParse({
        model: 'provider',
        provider: preset && 'provider' in preset ? preset.provider : undefined,
        baseUrl: 'https://provider.invalid',
        authMode: provider.authMode,
      }),
      []
    );
  })
  .refine(
    // Connected account providers are written by the connection sync with a
    // fixed endpoint and credential; the editor never authors them.
    (
      provider
    ): provider is Exclude<
      z.infer<typeof ModelProviderAuthoringSchema>,
      { type: ConnectedModelProviderType }
    > => !isConnectedModelProvider(provider),
    { path: ['type'] }
  );
