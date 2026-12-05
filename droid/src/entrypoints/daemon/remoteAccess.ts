import os from 'os';

import { z } from 'zod';

import { ManagedSettingsResponse } from '@factory/common/settings';
import { logWarn } from '@factory/logging';
import {
  AuthenticationError,
  isFetchError,
  MetaError,
} from '@factory/logging/errors';
import {
  assertCustomerPremRelayUrl,
  getActiveOrganizationId,
  getAuthedUser,
  getCredentialAvailability,
  getCustomerPremAuthCredential,
  getCustomerPremOrigin,
  getFreshTokenWithSourceOrThrowTransient,
  TokenSourceType,
} from '@factory/runtime/auth';
import {
  ComputerRegistrationReconcileStatus,
  hasComputerRegistration,
  reconcileComputerRegistration,
  resolveByomRemoteUserUpdate,
  type RegisteredHostIdentity,
} from '@factory/runtime/computer';
import {
  getHostIdentityService,
  getHostIdentityAuthContext,
} from '@factory/runtime/host';
import { getManagedSettings } from '@factory/runtime/settings';
import { CredentialAvailability } from '@factory/utils/api';
import {
  isByomProvider,
  normalizeComputerName,
} from '@factory/utils/computers';
import { assertNever } from '@factory/utils/errors';

import {
  getComputerById,
  registerByomComputer,
  repairComputerHostId,
  updateComputerRemoteUser,
} from '@/api/computer';
import { getRuntimeAuthConfig } from '@/environment';
import { getI18n } from '@/i18n';
import { promptForYesNo, promptLine } from '@/utils/prompt';

import type { AuthCredential } from '@factory/common/api/shared';
import type { Computer } from '@factory/common/api/v0/computers';
import type {
  ResolvedComputerRegistration,
  ResolvedHostIdentity,
} from '@factory/droid-sdk-core/protocol/host';

interface ResolvedRelayConfig {
  relayUrl: string;
  computerId: string;
  computerName: string;
  /**
   * Resolves the relay auth credential. Called once at startup (fail-fast)
   * and again on every relay reconnect so that expired WorkOS access
   * tokens get refreshed instead of being frozen at daemon boot. Resolves
   * null once the daemon has no credential left to offer.
   */
  resolveCredential: () => Promise<AuthCredential | null>;
}

function getRemoteAccessRegistrationRequiredMessage(): string {
  return getI18n().t('commands:daemon.remoteAccessRegistrationRequired');
}

const DisplayableErrorResponseSchema = z.object({
  detail: z.string(),
  displayToUser: z.literal(true),
});

function getDisplayableErrorMessage(error: unknown): string | undefined {
  if (
    !isFetchError(error) ||
    typeof error.metadata?.errorMessage !== 'string'
  ) {
    return undefined;
  }

  try {
    const parsed = DisplayableErrorResponseSchema.safeParse(
      JSON.parse(error.metadata.errorMessage)
    );
    return parsed.success ? parsed.data.detail : undefined;
  } catch {
    return undefined;
  }
}

function getRelayAuthCredentialRequiredMessage(): string {
  return getI18n().t('commands:daemon.relayAuthCredentialRequired');
}

/**
 * If the org admin has set `managedSettings.byomComputersEnabled = false`,
 * refuse to start remote access.
 */
export async function assertByomComputersAdminEnabled(): Promise<void> {
  // Fail closed: any error from getManagedSettings propagates as-is and
  // aborts remote-access startup, so a transient failure can't be used
  // to bypass an admin policy that explicitly disables BYOM computers.
  // With no credential at all the read could only be refused, so it fails
  // the same way unsent.
  if (
    (await getCredentialAvailability(getRuntimeAuthConfig())) ===
    CredentialAvailability.Absent
  ) {
    throw new AuthenticationError(getRelayAuthCredentialRequiredMessage());
  }
  const body: ManagedSettingsResponse = await getManagedSettings();

  if (body.success === true && body.settings?.byomComputersEnabled === false) {
    throw new MetaError(
      getI18n().t('commands:daemon.remoteAccessAdminDisabled')
    );
  }
}

function getRelayConfigResolutionFailedMessage(): string {
  return getI18n().t('commands:daemon.relayConfigResolutionFailed');
}

function writeStdout(message: string): void {
  process.stdout.write(`${message}\n`);
}

async function getHostAuthContext() {
  return getHostIdentityAuthContext(() =>
    getAuthedUser(getRuntimeAuthConfig())
  );
}

export async function readHostIdentity(): Promise<ResolvedHostIdentity> {
  return getHostIdentityService().getHostIdentity(await getHostAuthContext());
}

async function promptForRegistrationConfirmation(): Promise<boolean> {
  return promptForYesNo(getI18n().t('commands:daemon.promptRegisterNow'), {
    invalidAnswerMessage: getI18n().t('commands:daemon.promptInvalidYesNo'),
  });
}

async function promptForComputerName(): Promise<string> {
  const defaultName = normalizeComputerName(os.hostname());
  const answer = await promptLine(
    getI18n().t('commands:daemon.promptComputerName', { defaultName })
  );
  return answer || defaultName;
}

interface EnsureRegisteredHostIdentityForRemoteAccessParams {
  getHostIdentity: () => Promise<ResolvedHostIdentity | null>;
}

interface EnsuredRegisteredHostIdentity {
  hostIdentity: RegisteredHostIdentity;
  /**
   * Backend computer fetched while validating the registration. Threaded to
   * resolveRelayConfig so it doesn't refetch.
   */
  computer: Computer;
}

export async function ensureRegisteredHostIdentityForRemoteAccess({
  getHostIdentity,
}: EnsureRegisteredHostIdentityForRemoteAccessParams): Promise<EnsuredRegisteredHostIdentity> {
  const startupHostIdentity = await getHostIdentity();
  const initialAuthContext = await getHostAuthContext();
  const customerPrem = !!getCustomerPremOrigin(getRuntimeAuthConfig());
  // Customer startup resolves the host identity without auth, so it cannot
  // carry the provisioned registration that only an auth context unlocks.
  const hostIdentity =
    initialAuthContext &&
    !hasComputerRegistration(startupHostIdentity) &&
    customerPrem
      ? await getHostIdentityService().getHostIdentity(initialAuthContext)
      : startupHostIdentity;
  // The customer provisioner binds the host; the daemon never repairs it.
  const customerHostBindingRequired = new MetaError(
    'This computer is not bound to its host on the selected customer deployment. Reprovision it.'
  );

  if (initialAuthContext) {
    const reconciliation = await reconcileComputerRegistration({
      authContext: initialAuthContext,
      hostIdentity,
      backend: {
        getComputerById,
        repairComputerHostId: customerPrem
          ? () => Promise.reject(customerHostBindingRequired)
          : repairComputerHostId,
      },
      // A provisioned customer registration is never cleared locally.
      clearStaleRegistration: !customerPrem,
    });
    if (reconciliation.status === ComputerRegistrationReconcileStatus.Error) {
      if (reconciliation.error === customerHostBindingRequired) {
        throw customerHostBindingRequired;
      }
      const displayableMessage = getDisplayableErrorMessage(
        reconciliation.error
      );
      if (displayableMessage) {
        throw new MetaError(displayableMessage, {
          cause: reconciliation.error,
        });
      }
      throw new MetaError(getRelayConfigResolutionFailedMessage(), {
        computerId: reconciliation.previousComputerId,
        cause: reconciliation.error,
      });
    }
    if (
      reconciliation.status === ComputerRegistrationReconcileStatus.Registered
    ) {
      // The org BYOM admin policy governs user-registered machines only;
      // Factory-managed computers are provisioned by the backend. A customer
      // daemon refuses any non-OpenCompute computer after this read.
      if (
        !customerPrem &&
        isByomProvider(reconciliation.computer.providerType)
      ) {
        await assertByomComputersAdminEnabled();
      }
      return {
        hostIdentity: reconciliation.hostIdentity,
        computer: reconciliation.computer,
      };
    }
    // Missing/NotRegistered: fall through to interactive registration.
  } else if (!customerPrem && hasComputerRegistration(hostIdentity)) {
    // No org-scoped auth context (getAuthedUser returned no orgId), but the
    // machine is already registered and may still hold a valid relay
    // credential (e.g. a baked-in FACTORY_API_KEY). Fetch the backend computer
    // with the configured token and proceed, preserving the prior behavior
    // where resolveRelayConfig performed this lookup itself.
    const computer = await getComputerById(
      hostIdentity.computerRegistration.computerId
    );
    if (computer) {
      if (isByomProvider(computer.providerType)) {
        await assertByomComputersAdminEnabled();
      }
      return { hostIdentity, computer };
    }
    // Computer no longer resolvable: fall through to interactive registration.
  }

  // Customer computers are provisioned, never registered here as BYOM.
  if (customerPrem) {
    throw new MetaError(
      'This computer has no provisioned registration for the selected customer deployment and its owner. Reprovision it.'
    );
  }

  // Not registered (or unresolved): fall through to interactive registration,
  // which always creates a BYOM computer, so the admin policy applies
  // unconditionally.
  await assertByomComputersAdminEnabled();

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new MetaError(getRemoteAccessRegistrationRequiredMessage());
  }

  const confirmed = await promptForRegistrationConfirmation();
  if (!confirmed) {
    throw new MetaError(getRemoteAccessRegistrationRequiredMessage());
  }

  const name = await promptForComputerName();
  const authContext = await getHostAuthContext();
  if (!authContext) {
    throw new MetaError(getRelayAuthCredentialRequiredMessage());
  }

  const hostIdentityService = getHostIdentityService();
  const { hostId } = await hostIdentityService.getHostIdentity(authContext);
  const computer = await registerByomComputer({ name, hostId });
  await hostIdentityService.saveComputerRegistration({
    computerId: computer.id,
    authContext,
  });
  writeStdout(
    getI18n().t('commands:daemon.registeredComputer', {
      name: computer.name,
      id: computer.id,
    })
  );

  const updatedHostIdentity = await getHostIdentity();
  if (hasComputerRegistration(updatedHostIdentity)) {
    return { hostIdentity: updatedHostIdentity, computer };
  }

  throw new MetaError(getRemoteAccessRegistrationRequiredMessage());
}

export async function resolveRelayConfig(
  computerRegistration: ResolvedComputerRegistration,
  computer: Computer
): Promise<ResolvedRelayConfig | null> {
  try {
    if (!computer.relayAgentUrl) {
      logWarn('No relay URL available for computer', {
        computerId: computerRegistration.computerId,
      });
      return null;
    }

    const relayUrl = computer.relayAgentUrl;
    const resolveFreshCredential = async (): Promise<AuthCredential | null> => {
      const config = getRuntimeAuthConfig();
      if (getCustomerPremOrigin(config)) {
        await assertCustomerPremRelayUrl(relayUrl, config);
        return await getCustomerPremAuthCredential(config);
      }
      // A configured FACTORY_API_KEY always takes priority over WorkOS, so the
      // baked-in machine key can't be shadowed by a stored WorkOS session that
      // later expires/revokes and strands the computer. A WorkOS outage
      // rejects instead of resolving null, so the relay retries it rather
      // than failing as signed out.
      const tokenWithSource =
        await getFreshTokenWithSourceOrThrowTransient(config);
      if (!tokenWithSource) {
        return null;
      }
      switch (tokenWithSource.type) {
        case TokenSourceType.ApiKey:
          return { apiKey: tokenWithSource.token };
        case TokenSourceType.WorkOS:
          return {
            token: tokenWithSource.token,
            activeOrganizationId:
              (await getActiveOrganizationId(config)) ?? undefined,
          };
        case TokenSourceType.Prem:
          throw new MetaError(
            'Remote Control is unavailable on customer deployments.'
          );
        default:
          return assertNever(tokenWithSource.type);
      }
    };

    // Resolve once at startup so missing credentials fail fast. Reuse that
    // result for the initial relay dial, then refresh on every reconnect.
    const startupCredential = await resolveFreshCredential();
    if (!startupCredential) {
      throw new MetaError(getRelayAuthCredentialRequiredMessage(), {
        computerId: computerRegistration.computerId,
      });
    }

    if (!getCustomerPremOrigin(getRuntimeAuthConfig())) {
      const remoteUser = resolveByomRemoteUserUpdate(computer);
      if (remoteUser) {
        try {
          await updateComputerRemoteUser({
            computerId: computerRegistration.computerId,
            remoteUser,
          });
        } catch (error) {
          logWarn(
            'Failed to sync remoteUser on computer while resolving relay config',
            {
              computerId: computerRegistration.computerId,
              cause: error,
            }
          );
        }
      }
    }

    let initialCredential: AuthCredential | undefined = startupCredential;
    const resolveCredential = async (): Promise<AuthCredential | null> => {
      if (initialCredential) {
        const credential = initialCredential;
        initialCredential = undefined;
        return credential;
      }
      return resolveFreshCredential();
    };

    return {
      relayUrl,
      computerId: computerRegistration.computerId,
      computerName: computer.name,
      resolveCredential,
    };
  } catch (error) {
    if (error instanceof MetaError) {
      throw error;
    }

    throw new MetaError(getRelayConfigResolutionFailedMessage(), {
      computerId: computerRegistration.computerId,
      cause: error,
    });
  }
}
