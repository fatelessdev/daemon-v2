import { IntegrationTitles } from '@factory/common/integrations';
import { getModelProviderConnectionForCredentialSource } from '@factory/utils/integrations/modelProviders';
import { CREDENTIAL_SOURCE_BASE_URLS } from '@factory/utils/llm';

import type { CustomModelCredentialSource } from '@factory/droid-sdk-core/protocol/settings';

/** Display name of the account a credential source leases from, such as "ChatGPT". */
export function getCredentialSourceLabel(
  credentialSource: CustomModelCredentialSource
): string {
  const connection =
    getModelProviderConnectionForCredentialSource(credentialSource);
  return connection
    ? IntegrationTitles[connection.integration]
    : credentialSource;
}

/** True when `baseUrl` is exactly the one base URL the credential source's token may be sent to. */
export function isCredentialSourceBaseUrl(
  credentialSource: CustomModelCredentialSource,
  baseUrl: string | undefined
): boolean {
  return baseUrl === CREDENTIAL_SOURCE_BASE_URLS[credentialSource];
}
