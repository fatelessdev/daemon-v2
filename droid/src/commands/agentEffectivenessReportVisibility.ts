import { fetch } from '@factory/droid-core/api/fetch';

import { getFactoryApiConfig } from '@/api/config';

interface CurrentUserContextResponse {
  capabilities?: {
    canViewAgentEffectivenessReport?: boolean;
  };
}

export async function getAgentEffectivenessReportVisibility(): Promise<boolean> {
  try {
    const response = await fetch(
      '/api/app/auth/me',
      undefined,
      getFactoryApiConfig()
    );
    const currentUser = (await response.json()) as CurrentUserContextResponse;
    return currentUser.capabilities?.canViewAgentEffectivenessReport ?? false;
  } catch {
    return false;
  }
}
