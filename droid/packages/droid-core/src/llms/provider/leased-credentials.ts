import { CustomModelCredentialSource } from '@factory/droid-sdk-core/protocol/settings';
import { GITHUB_COPILOT_INTEGRATION_ID } from '@factory/utils/llm';

import { claudePlanCredentialProvider } from './anthropic/claude-plan/provider';
import { ConnectedAccountCredentialProvider } from './connected-accounts/provider';
import { chatGptPlanCredentialProvider } from './openai/chatgpt-plan/provider';

import type { LeasedCredentialProvider } from '../client/types';
import type { CustomModel } from '@factory/common/settings';

const LEASED_CREDENTIAL_PROVIDERS_BY_SOURCE: Readonly<
  Record<CustomModelCredentialSource, LeasedCredentialProvider>
> = {
  [CustomModelCredentialSource.ChatGptPlan]: chatGptPlanCredentialProvider,
  [CustomModelCredentialSource.OpenRouterAccount]:
    new ConnectedAccountCredentialProvider({
      credentialSource: CustomModelCredentialSource.OpenRouterAccount,
    }),
  // Daemon addition (deviation row 220).
  [CustomModelCredentialSource.ClaudePlan]: claudePlanCredentialProvider,
  [CustomModelCredentialSource.GitHubCopilotPlan]:
    new ConnectedAccountCredentialProvider({
      credentialSource: CustomModelCredentialSource.GitHubCopilotPlan,
      // Copilot does not document the native `tool_search` tool, so Copilot
      // models keep ToolSearch as an ordinary function tool.
      supportsClientToolSearch: false,
      extraHeaders: { 'Copilot-Integration-Id': GITHUB_COPILOT_INTEGRATION_ID },
    }),
  [CustomModelCredentialSource.VercelAiGatewayAccount]:
    new ConnectedAccountCredentialProvider({
      credentialSource: CustomModelCredentialSource.VercelAiGatewayAccount,
      // App attribution: the AI Gateway credits these requests to Factory.
      extraHeaders: {
        'http-referer': 'https://factory.ai',
        'x-title': 'Factory',
      },
      // Sign in with Vercel tokens span every team the person belongs to,
      // and the AI Gateway answers 401 unless a request names the team.
      leaseHeaders: ({ team }): Record<string, string> =>
        team ? { 'x-vercel-ai-gateway-team': team } : {},
    }),
};

const LEASED_CREDENTIAL_PROVIDERS = Object.values(
  LEASED_CREDENTIAL_PROVIDERS_BY_SOURCE
);

/** The provider whose host-leased credential authenticates the model, if any. */
export function getLeasedCredentialProvider(
  customModel: CustomModel | null | undefined
): LeasedCredentialProvider | undefined {
  if (!customModel) return undefined;
  return LEASED_CREDENTIAL_PROVIDERS.find((provider) =>
    provider.appliesTo(customModel)
  );
}

/**
 * True for any leased-credential provider's refusal, which resending cannot
 * fix. Refusal codes are provider-specific, so this does not need the model
 * the failed request used.
 */
export function isLeasedCredentialRefusal(error: unknown): boolean {
  return LEASED_CREDENTIAL_PROVIDERS.some((provider) =>
    provider.isRefusal(error)
  );
}

/**
 * True when any leased-credential provider failed to produce a credential.
 * Hosts surface these with the provider's credential guidance even when the
 * underlying cause is a timeout or dropped connection.
 */
export function isLeasedCredentialFailure(error: unknown): boolean {
  return LEASED_CREDENTIAL_PROVIDERS.some((provider) =>
    provider.isCredentialFailure(error)
  );
}
