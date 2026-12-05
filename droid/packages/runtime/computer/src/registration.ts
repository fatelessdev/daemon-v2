import os from 'os';

import { UpdateComputerRequestSchema } from '@factory/common/api/v0/computers';
import { logException, logWarn } from '@factory/logging';
import { isByomProvider } from '@factory/utils/computers';

import { getHostIdentityService } from '../../host/src';
import {
  ComputerRegistrationClearedReason,
  ComputerRegistrationReconcileStatus,
} from './enums';

import type { HostIdentityAuthContext } from '../../host/src';
import type {
  ReconcileComputerRegistrationParams,
  ReconcileComputerRegistrationResult,
  RegisteredHostIdentity,
} from './types';
import type { Computer } from '@factory/common/api/v0/computers';
import type { ResolvedHostIdentity } from '@factory/droid-sdk-core/protocol/host';

/** Return true when a resolved host identity includes an active local computer registration. */
export function hasComputerRegistration(
  hostIdentity: ResolvedHostIdentity | null
): hostIdentity is RegisteredHostIdentity {
  return hostIdentity?.computerRegistration !== undefined;
}

/**
 * Whether the backend binds a computer to a host other than `hostId`. A
 * computer the backend binds to no host is not in conflict with any.
 */
export function hasHostConflict(
  computer: Pick<Computer, 'hostId'>,
  hostId: string
): boolean {
  return Boolean(computer.hostId) && computer.hostId !== hostId;
}

/** Clear local computer registration while preserving the stable host identity. */
export async function clearLocalComputerRegistration(
  authContext: HostIdentityAuthContext
): Promise<void> {
  await getHostIdentityService().removeComputerRegistration(authContext);
}

/**
 * Returns the daemon's current OS username when a BYOM computer's stored
 * `remoteUser` is missing or stale. Returns undefined for non-BYOM computers,
 * when the stored username already matches, or when the local username cannot
 * be resolved or fails request validation.
 */
export function resolveByomRemoteUserUpdate(
  computer: Pick<Computer, 'providerType' | 'remoteUser'>
): string | undefined {
  if (!isByomProvider(computer.providerType)) {
    return undefined;
  }

  let currentUser: string;
  try {
    currentUser = os.userInfo().username;
  } catch (error) {
    logWarn(
      '[computer] Failed to resolve current OS username for remoteUser sync',
      { cause: error }
    );
    return undefined;
  }

  if (computer.remoteUser === currentUser) {
    return undefined;
  }

  const parsed = UpdateComputerRequestSchema.safeParse({
    remoteUser: currentUser,
  });
  if (!parsed.success) {
    logWarn('[computer] Current OS username is invalid for remoteUser sync', {
      reason: currentUser.length === 0 ? 'empty' : 'too_long',
    });
    return undefined;
  }

  return parsed.data.remoteUser;
}

/**
 * Reconcile local computer registration against backend Computer state.
 *
 * Definitive stale states clear the local registration unless caller
 * confirmation is requested. Uncertain backend lookup failures return `Error`
 * and preserve local state.
 */
export async function reconcileComputerRegistration({
  authContext,
  hostIdentity,
  backend,
  clearStaleRegistration = true,
}: ReconcileComputerRegistrationParams): Promise<ReconcileComputerRegistrationResult> {
  if (!hasComputerRegistration(hostIdentity)) {
    return { status: ComputerRegistrationReconcileStatus.Missing };
  }

  const { computerRegistration } = hostIdentity;
  const computerId = computerRegistration.computerId;
  let computer: Computer | null;
  try {
    computer = await backend.getComputerById(computerId);
  } catch (error) {
    logException(
      error,
      'Failed to verify local computer registration on backend',
      {
        computerId,
      }
    );
    return {
      status: ComputerRegistrationReconcileStatus.Error,
      previousComputerId: computerId,
      error,
      hostIdentity,
    };
  }

  if (!computer) {
    logWarn(
      'Local computer registration no longer exists on backend; clearing local registration',
      { computerId }
    );
    if (clearStaleRegistration) {
      await clearLocalComputerRegistration(authContext);
    }
    return {
      status: clearStaleRegistration
        ? ComputerRegistrationReconcileStatus.Cleared
        : ComputerRegistrationReconcileStatus.Stale,
      previousComputerId: computerId,
      reason: ComputerRegistrationClearedReason.BackendMissing,
    };
  }

  if (!computer.hostId) {
    try {
      await backend.repairComputerHostId({
        computerId,
        hostId: hostIdentity.hostId,
      });
    } catch (error) {
      logException(
        error,
        '[computer] Failed to repair backend computer hostId',
        {
          computerId,
        }
      );
      return {
        status: ComputerRegistrationReconcileStatus.Error,
        previousComputerId: computerId,
        error,
        hostIdentity,
      };
    }
  } else if (hasHostConflict(computer, hostIdentity.hostId)) {
    logWarn('Backend computer hostId conflicts with local host identity', {
      computerId,
    });
    if (clearStaleRegistration) {
      await clearLocalComputerRegistration(authContext);
    }
    return {
      status: clearStaleRegistration
        ? ComputerRegistrationReconcileStatus.Cleared
        : ComputerRegistrationReconcileStatus.Stale,
      previousComputerId: computerId,
      reason: ComputerRegistrationClearedReason.HostConflict,
    };
  }

  return {
    status: ComputerRegistrationReconcileStatus.Registered,
    computer,
    hostIdentity,
  };
}
