import { DaemonClientMetaError } from '@factory/daemon-sdk';
import {
  AuthenticationError,
  HttpStatusCode,
  isFetchError,
  MetaError,
} from '@factory/logging/errors';
import {
  getActiveOrganizationId,
  getCustomerPremOrigin,
  getFreshTokenWithSource,
  TokenSourceType,
} from '@factory/runtime/auth';
import { isByomProvider } from '@factory/utils/computers';

import { getComputerByName } from '@/api/computer';
import { getAuthErrorMessage } from '@/commands/authHelpers';
import { ConnectableComputer } from '@/entrypoints/computer/types';
import { getRuntimeAuthConfig } from '@/environment';
import { getI18n } from '@/i18n';

import type { Computer } from '@factory/common/api/v0/computers';

/**
 * Resolve a computer by the name passed to a `droid computer` subcommand.
 *
 * The name is looked up verbatim first so computers whose real name begins with
 * `factory-` (e.g. `factory-droid-computer-qa-1`) are reachable by their exact
 * name. Only when no exact match exists do we fall back to stripping a current
 * `factory-`/`factorydev-` prefix or the legacy `factory-dev-` prefix, which is
 * how the VS Code ProxyCommand forwards the hostname.
 */
export async function resolveComputerByName(
  name: string
): Promise<Computer | null> {
  const exact = await getComputerByName(name);
  if (exact) {
    return exact;
  }
  const match = name.match(/^(?:factorydev-|factory(?:-dev)?-)(.+)$/);
  if (match) {
    return getComputerByName(match[1]);
  }
  return null;
}

/**
 * Resolve a computer name to a connectable computer, throwing a localized
 * {@link MetaError} when the computer is missing or not yet provisioned with a
 * relay URL.
 */
export async function resolveConnectableComputer(
  name: string
): Promise<ConnectableComputer> {
  const t = getI18n().t;
  const computer = await resolveComputerByName(name);
  if (!computer) {
    throw new MetaError(t('commands:ssh.computerNotFound', { name }));
  }
  if (!computer.relayClientUrl) {
    throw new MetaError(t('commands:ssh.computerNotReady', { name }));
  }
  return {
    id: computer.id,
    name: computer.name,
    relayClientUrl: computer.relayClientUrl,
    computerIdentity: computer.computerIdentity,
    providerType: computer.providerType,
    isManaged: !isByomProvider(computer.providerType),
  };
}

/**
 * Resolve the active (sub-)organization id to send with relay.authenticate.
 * Only JWT sessions need it (the relay's backend ownership check must run in
 * the caller's sub-org scope); API keys carry their org context already, so
 * mirror the daemon's relay auth and send nothing for them.
 */
export async function getRelayActiveOrganizationId(): Promise<string | null> {
  const config = getRuntimeAuthConfig();
  if (getCustomerPremOrigin(config)) {
    throw new MetaError('Relay access is unavailable on customer deployments.');
  }
  const freshToken = await getFreshTokenWithSource(config);
  if (freshToken?.type !== TokenSourceType.WorkOS) {
    return null;
  }
  return getActiveOrganizationId(config);
}

/**
 * Map an error thrown by a computer command to a user-facing message:
 * auth failures and {@link MetaError}s become their canonical text, and any
 * other error is passed to the caller-supplied localized fallback.
 */
export function formatComputerCommandError(
  error: unknown,
  fallback: (message: string) => string
): string {
  if (
    error instanceof AuthenticationError ||
    (isFetchError(error) &&
      error.response.status === HttpStatusCode.Unauthorized)
  ) {
    return getAuthErrorMessage();
  }
  if (error instanceof MetaError || error instanceof DaemonClientMetaError) {
    return error.message;
  }
  return fallback(String(error));
}
