import { expect, mock, test } from 'bun:test';

import { BackendTargetType } from '@factory/common/api/backend';
import { AirgapBlockedError } from '@factory/utils/api';

import { FactoryApiClient } from './ApiClient';

test('airgap rejects Global and Prem backend requests without calling fetch', async () => {
  const originalFetch = globalThis.fetch;
  const fetchSpy = mock(async () => new Response('{}', { status: 200 }));
  globalThis.fetch = fetchSpy as unknown as typeof fetch;

  try {
    const client = new FactoryApiClient({
      apiBaseUrl: 'https://api.factory.ai',
      airgapEnabled: true,
    });

    await expect(
      client.request('/api/daemon/status', {
        target: BackendTargetType.Global,
      })
    ).rejects.toBeInstanceOf(AirgapBlockedError);

    await expect(
      client.request('/api/daemon/status', {
        target: BackendTargetType.Prem,
      })
    ).rejects.toBeInstanceOf(AirgapBlockedError);

    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
