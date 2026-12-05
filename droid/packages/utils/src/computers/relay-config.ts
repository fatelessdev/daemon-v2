import { MetaError } from '@factory/logging/errors';

import type { ComputerConfig } from './types';

/** Customer Relay credentials may reach only the selected Prem origin. */
export function assertCustomerRelayUrl(
  relayUrl: string,
  customerPremOrigin?: string
): void {
  if (!customerPremOrigin) return;
  let url: URL;
  try {
    url = new URL(relayUrl);
  } catch (error) {
    throw new MetaError('Invalid customer Relay URL.', {
      errorName: error instanceof Error ? error.name : undefined,
    });
  }
  const origin = new URL(customerPremOrigin);
  const protocol =
    origin.protocol === 'https:'
      ? 'wss:'
      : origin.protocol === 'http:' &&
          ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
        ? 'ws:'
        : undefined;
  if (
    url.protocol !== protocol ||
    url.host !== origin.host ||
    url.username ||
    url.password ||
    relayUrl.includes('#') ||
    relayUrl.split('/')[2]?.includes('@') ||
    /[\s\\]/u.test(relayUrl)
  ) {
    throw new MetaError(
      'Relay URL does not belong to the selected customer deployment.'
    );
  }
}

/**
 * Build the shared registration content written to computer.json.
 *
 * @deprecated TODO(FAC-19551): save registrations through HostIdentityService.
 */
export function buildRegisteredComputerConfig(
  computerId: string
): ComputerConfig {
  const config = {
    computerId,
    registeredAt: Date.now(),
  } satisfies ComputerConfig;

  return config;
}
