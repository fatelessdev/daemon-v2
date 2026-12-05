import { FactoryDroidSession } from '@factory/common/sessionV2';

import { fetch } from './fetch';
import { UpdateDroidStatusApiParams } from './types';

import type { CloudSyncUpdateDroidStatusResponse } from '@factory/common/api/prem';
import type { UpdateDroidStatusRequestBody } from '@factory/common/api/sessions';

async function fetchSession(sessionId: string): Promise<FactoryDroidSession> {
  const response = await fetch(`/api/sessions/${sessionId}`);
  return (await response.json()) as FactoryDroidSession;
}

async function updateDroidStatus({
  sessionId,
  droidStatus,
  droidProcessId,
  metadata,
  droidRequestId,
}: UpdateDroidStatusApiParams): Promise<CloudSyncUpdateDroidStatusResponse> {
  const response = await fetch(`/api/sessions/${sessionId}/droid-status`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      droidStatus,
      droidProcessId,
      metadata,
      ...(droidRequestId && { droidRequestId }),
    } satisfies UpdateDroidStatusRequestBody),
  });

  return (await response.json()) as CloudSyncUpdateDroidStatusResponse;
}

export const droidApi = {
  fetchSession,
  updateDroidStatus,
};
