import { CUSTOM_MODEL_PROVIDER_PRESETS } from '@factory/common/settings';
import {
  CustomModelConfigurationSchema,
  ModelProviderAuthoringSchema,
  ByokProviderType,
} from '@factory/droid-sdk-core/protocol/settings';

import { PROVIDER_ID_PATTERN } from './constants';
import { isConnectedModelProvider } from '../integrations/modelProviders';

import type { ConnectedModelProviderType } from '@factory/common/integrations';
import type { z } from 'zod';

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
