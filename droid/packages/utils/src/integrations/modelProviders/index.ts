import { MODEL_PROVIDER_CONNECTIONS } from '@factory/common/integrations';

import type {
  ConnectedModelProviderType,
  ModelProviderConnection,
  ModelProviderIntegrationType,
} from '@factory/common/integrations';
import type {
  ByokProviderType,
  CustomModelCredentialSource,
} from '@factory/droid-sdk-core/protocol/settings';

export function isModelProviderIntegrationType(
  integration: unknown
): integration is ModelProviderIntegrationType {
  return (
    typeof integration === 'string' &&
    Object.hasOwn(MODEL_PROVIDER_CONNECTIONS, integration)
  );
}

/** The connected account a custom model's `credentialSource` leases from. */
export function getModelProviderConnectionForCredentialSource(
  credentialSource: CustomModelCredentialSource
): ModelProviderConnection | undefined {
  return Object.values(MODEL_PROVIDER_CONNECTIONS).find(
    (connection) => connection.credentialSource === credentialSource
  );
}

/** The connected account a model provider entry of this type stands for, if any. */
function getModelProviderConnectionForProviderType(
  providerType: ByokProviderType
): ModelProviderConnection | undefined {
  return Object.values(MODEL_PROVIDER_CONNECTIONS).find(
    (connection) => connection.providerType === providerType
  );
}

/**
 * True for a model provider entry that stands for a connected account: the
 * connection sync writes it with a fixed endpoint and credential, and editors
 * never author it.
 */
export function isConnectedModelProvider<T extends { type: ByokProviderType }>(
  provider: T
): provider is Extract<T, { type: ConnectedModelProviderType }> {
  return getModelProviderConnectionForProviderType(provider.type) !== undefined;
}
