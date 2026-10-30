import {
  GetUserPreferencesResponseSchema,
  PremUserPreferencesPath,
} from '@factory/common/api/prem';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { DaemonUserPreferencesStateStatus } from '@factory/droid-sdk-core/protocol/daemon';
import { MetaError } from '@factory/logging/errors';
import { getFactoryApiConfig } from '@factory/utils/api';
import { fetch } from '@factory/utils/api/fetch';

import { getFlag } from '../../../feature-flags/src';
import {
  bindCloudTransport,
  getCloudPrincipal,
  waitForCloudOperation,
} from '../cloudSync/CloudSyncAccess';
import { RawSettingsMutationRejection } from '../enums';
import { shouldSyncCloudConfig } from '../SettingsResolver';

import type { RawSettingsMutationCommitCheck } from '../types';
import type {
  UserPreferencesAccess,
  UserPreferencesAccessOptions,
} from './types';
import type { RuntimeAuthConfig } from '../../../auth/src';
import type { GetUserPreferencesResponse } from '@factory/common/api/prem';

/** API keys are org-bound; JWT sessions use the daemon's selected organization. */
export async function getUserPreferencesPrincipal(
  runtimeAuthConfig: RuntimeAuthConfig
): Promise<UserPreferencesAccessOptions['principal'] | undefined> {
  const principal = await getCloudPrincipal(runtimeAuthConfig);
  return principal
    ? { userId: principal.userId, orgId: principal.orgId }
    : undefined;
}

/** Share admission, fresh opt-outs, and outgoing credential binding across UI operations. */
export async function openUserPreferencesAccess(
  params: UserPreferencesAccessOptions,
  deadline: AbortSignal
): Promise<UserPreferencesAccess> {
  const manager = params.settingsManager;
  const { runtimeAuthConfig } = params;
  if (
    !getFlag(FactoryFeatureFlags.UserPreferencesSync) ||
    runtimeAuthConfig.airgapEnabled
  ) {
    return { status: DaemonUserPreferencesStateStatus.Disabled };
  }
  const commitCheck: RawSettingsMutationCommitCheck = () => {
    if (deadline.aborted) return RawSettingsMutationRejection.Deadline;
    if (!manager.isOrgPolicyAuthoritative())
      return RawSettingsMutationRejection.PolicyUnavailable;
    if (
      !params.isCurrent() ||
      !getFlag(FactoryFeatureFlags.UserPreferencesSync)
    ) {
      return RawSettingsMutationRejection.Superseded;
    }
    return true;
  };
  const assertCanCommit = () => {
    if (commitCheck() !== true)
      throw new MetaError('User preference operation was superseded');
  };
  await waitForCloudOperation(manager.waitForOrgSettingsHydration(), deadline);
  if (!manager.isOrgPolicyAuthoritative()) {
    return { status: DaemonUserPreferencesStateStatus.Disabled };
  }
  assertCanCommit();
  const apiConfig = getFactoryApiConfig();
  const premBaseUrl = await waitForCloudOperation(
    apiConfig?.getPremBaseUrl?.(),
    deadline
  );
  assertCanCommit();
  if (!apiConfig || !premBaseUrl)
    return { status: DaemonUserPreferencesStateStatus.Disabled };
  const principal = await waitForCloudOperation(
    getUserPreferencesPrincipal(runtimeAuthConfig),
    deadline
  );
  assertCanCommit();
  if (
    principal?.userId !== params.principal.userId ||
    principal.orgId !== params.principal.orgId
  ) {
    return {
      status: DaemonUserPreferencesStateStatus.Unauthenticated,
    };
  }
  const computer = params.getComputerIdentity
    ? await waitForCloudOperation(params.getComputerIdentity(), deadline)
    : undefined;
  assertCanCommit();
  if (
    computer &&
    (computer.computerRegistration.userId !== principal.userId ||
      computer.computerRegistration.firestoreOrgId !== principal.orgId)
  ) {
    throw new MetaError(
      'Computer preference identity does not match the principal'
    );
  }
  let currentRaw: Record<string, unknown> = {};
  const transport = bindCloudTransport({
    apiConfig,
    authority: premBaseUrl,
    principal: params.principal,
    runtimeAuthConfig,
    signal: deadline,
    assertCanCommit,
    assertAllowed: async () => {
      const currentComputer = params.getComputerIdentity
        ? await waitForCloudOperation(params.getComputerIdentity(), deadline)
        : undefined;
      assertCanCommit();
      const raw = await waitForCloudOperation(
        manager.readUserSettingsJsonRaw(),
        deadline
      );
      manager.invalidateResolvedCache();
      const resolved = await waitForCloudOperation(
        manager.getResolvedSettings(),
        deadline
      );
      if (
        currentComputer?.hostId !== computer?.hostId ||
        currentComputer?.computerRegistration.computerId !==
          computer?.computerRegistration.computerId ||
        (currentComputer !== undefined &&
          (currentComputer.computerRegistration.userId !== principal.userId ||
            currentComputer.computerRegistration.firestoreOrgId !==
              principal.orgId)) ||
        !shouldSyncCloudConfig(
          raw.cloudConfigSync,
          resolved.general?.cloudConfigSync
        ) ||
        commitCheck() !== true
      ) {
        throw new MetaError('User preference scope or sync permission changed');
      }
      currentRaw = raw;
    },
  });
  const assertCurrent = async () => {
    await transport.assertCurrent();
    return currentRaw;
  };
  const { requestConfig } = transport;
  const readSnapshot = async (): Promise<
    GetUserPreferencesResponse | undefined
  > => {
    const response = await waitForCloudOperation(
      fetch(
        PremUserPreferencesPath.Current,
        { method: 'GET', signal: deadline },
        requestConfig
      ),
      deadline
    );
    const parsed = GetUserPreferencesResponseSchema.safeParse(
      await waitForCloudOperation(response.json(), deadline)
    );
    return parsed.success ? parsed.data : undefined;
  };
  return {
    status: DaemonUserPreferencesStateStatus.Ready,
    historyScope: { principal, premBaseUrl, computer, commitCheck },
    requestConfig,
    commitCheck,
    assertCanCommit,
    assertCurrent,
    readSnapshot,
  };
}
