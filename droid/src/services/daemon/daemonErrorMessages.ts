import {
  classifyRequestFailure,
  ConnectionClosedError,
  isRetryableCloseCode,
  JsonRpcRequestError,
  RequestFailureKind,
  RequestTimeoutError,
} from '@factory/daemon-sdk';
import {
  ConnectionFailureError,
  ConnectionFailureReason,
} from '@factory/daemon-sdk/session';
import { isAuthenticationError } from '@factory/droid-core/llms/errors';
import {
  CredentialRefusalErrorDataSchema,
  InternalErrorDataSchema,
  JsonRpcErrorCode,
  JsonRpcInternalErrorReason,
} from '@factory/droid-sdk-core/protocol/shared';
import { EnvironmentVariable } from '@factory/environment';
import { assertNever, findErrorCause } from '@factory/utils/errors';
import {
  getSessionInUseRefusal,
  isDaemonSessionLimitRefusal,
} from '@factory/utils/session';

import { getI18n } from '@/i18n';
import {
  credentialRefusalMessage,
  expiredLoginMessage,
  invalidApiKeyMessage,
  notAuthenticatedMessage,
} from '@/i18n/authMessages';
import { DiskAdmissionRefusedError } from '@/runtime/agent/errors';
import { FailedSendState } from '@/services/daemon/enums';
import { sessionInUseMessage } from '@/services/daemon/sessionHostExclusion';
import {
  MachineKind,
  MachineReadinessFailureReason,
} from '@/services/machines/enums';
import { MachineReadinessError } from '@/services/machines/errors';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

function appMessage(key: string, fallback: string): string {
  return getI18n().t(`common:appMessages.${key}`) || fallback;
}

/**
 * Auth copy for a failure that is an authentication problem, or null when the
 * failure has nothing to do with credentials.
 *
 * A connection attempt reports its own reason, but once the daemon connection
 * is already established the auth check happens on the token lookup instead and
 * surfaces as a bare `AuthenticationError` (CLI-1483). A session worker that
 * refused the credential it started on says why in `error.data.reason`. The
 * text is written here from that reason: the worker's own message is in the
 * worker's language, which can differ from this TUI's (project or runtime
 * settings, another machine).
 */
export function getAuthenticationFailureMessage(error: unknown): string | null {
  if (error instanceof ConnectionFailureError) {
    switch (error.reason) {
      case ConnectionFailureReason.NoToken:
        return notAuthenticatedMessage();
      case ConnectionFailureReason.AuthRejected:
        return process.env[EnvironmentVariable.FACTORY_API_KEY]?.trim()
          ? invalidApiKeyMessage()
          : expiredLoginMessage();
      default:
        return null;
    }
  }

  if (
    error instanceof JsonRpcRequestError &&
    error.error.code === JsonRpcErrorCode.AUTHENTICATION_ERROR
  ) {
    const reason = CredentialRefusalErrorDataSchema.safeParse(error.error.data)
      .data?.reason;
    if (reason) return credentialRefusalMessage(reason);
  }

  return isAuthenticationError(error) ? notAuthenticatedMessage() : null;
}

/**
 * Copy for a daemon we could not reach, or null when the daemon is not the
 * problem. Retryable, so it reads differently from the terminal fallbacks.
 */
function getDaemonUnavailableMessage(error: unknown): string | null {
  if (
    error instanceof ConnectionFailureError &&
    (error.reason === ConnectionFailureReason.DaemonUnreachable ||
      error.reason === ConnectionFailureReason.DaemonTimeout)
  ) {
    return appMessage(
      'daemonUnavailable',
      'Could not reach the daemon. It may still be starting; try again in a moment.'
    );
  }

  return null;
}

/**
 * Why a machine that didn't come online can't be reached. `displayName` is
 * raw; `cause` is why its dial or wake failed.
 */
export function getMachineOfflineMessage(
  kind: MachineKind | undefined,
  displayName: string,
  cause: unknown
): string {
  const t = getI18n().t;
  const machine = sanitizeTerminalDisplayText(displayName, { stripSgr: true });
  // A lasting refusal, such as a compute limit, says what to do; a transport
  // error, such as a timeout, says nothing the user can act on.
  if (cause instanceof ConnectionFailureError && !cause.retryable) {
    return t('common:droidsView.machineCannotConnect', {
      machine,
      reason: sanitizeTerminalDisplayText(cause.message, { stripSgr: true }),
    });
  }
  return kind === MachineKind.Byom
    ? t('common:droidsView.machineStillOffline', { machine })
    : t('common:droidsView.machineCannotReach', { machine });
}

/** Chat and the Droids view use the same failure reasons and localized copy. */
export function getMachineReadinessErrorMessage(
  error: MachineReadinessError,
  displayName = error.machine?.name ?? error.machineId
): string {
  const auth = getAuthenticationFailureMessage(error.cause);
  if (auth) return auth;
  const t = getI18n().t;
  const machine = sanitizeTerminalDisplayText(displayName, { stripSgr: true });
  switch (error.reason) {
    case MachineReadinessFailureReason.Missing:
      return t('common:droidsView.machineMissing');
    case MachineReadinessFailureReason.Provisioning:
    case MachineReadinessFailureReason.Unavailable:
      return t('common:droidsView.machineCannotConnect', {
        machine,
        // A retryable failure, such as an unreachable daemon, says nothing
        // the user can act on.
        reason:
          error.machine?.error && !error.machine.error.retryable
            ? sanitizeTerminalDisplayText(error.machine.error.message, {
                stripSgr: true,
              })
            : t(
                error.reason === MachineReadinessFailureReason.Provisioning
                  ? 'common:droidsView.machineStateProvisioning'
                  : 'common:droidsView.machineStateUnavailable'
              ),
      });
    case MachineReadinessFailureReason.Deleted:
      return t('common:droidsView.machineCannotConnect', {
        machine,
        reason: t('common:droidsView.computerDeleted'),
      });
    case MachineReadinessFailureReason.Offline:
      return getMachineOfflineMessage(
        error.machine?.kind,
        displayName,
        error.cause
      );
    default:
      return assertNever(error.reason);
  }
}

/** The daemon's own reason for failing a request, sanitized for the terminal. */
function getDaemonErrorReason(message: string): string {
  return sanitizeTerminalDisplayText(message, { stripSgr: true }).trim();
}

/**
 * Whether the daemon refused a request for a reason written for the user,
 * such as a checkout being removed or the daemon being at its session limit.
 * A refusal lasts only as long as its cause.
 */
export function isDaemonRefusal(error: unknown): error is JsonRpcRequestError {
  return (
    error instanceof JsonRpcRequestError &&
    (classifyRequestFailure(error).kind === RequestFailureKind.Conflict ||
      isDaemonSessionLimitRefusal(error))
  );
}

/**
 * The host's own diagnosis of a request it lacked the resources for, or ''
 * when the failure is something else. A full disk's refusal says which disk is
 * full and what to do about it. A session this process hosts is refused by the
 * error itself; a daemon's failure arrives as an RPC error whose reason also
 * covers other host failures, such as a read-only filesystem, whose own
 * message it shows.
 */
export function getHostResourceFailureMessage(error: unknown): string {
  const refusal = findErrorCause(
    error,
    (cause) => cause instanceof DiskAdmissionRefusedError
  );
  if (refusal instanceof DiskAdmissionRefusedError) {
    return getDaemonErrorReason(refusal.message);
  }
  return error instanceof JsonRpcRequestError &&
    InternalErrorDataSchema.safeParse(error.error.data).data?.reason ===
      JsonRpcInternalErrorReason.HostResourcesExhausted
    ? getDaemonErrorReason(error.error.message)
    : '';
}

export function getSessionCreationErrorMessage(error: unknown): string {
  if (error instanceof MachineReadinessError) {
    return getMachineReadinessErrorMessage(error);
  }
  const refusal = isDaemonRefusal(error)
    ? getDaemonErrorReason(error.error.message)
    : '';
  if (refusal) return refusal;
  const hostResources = getHostResourceFailureMessage(error);
  if (hostResources) return hostResources;
  return (
    getAuthenticationFailureMessage(error) ??
    getDaemonUnavailableMessage(error) ??
    appMessage(
      'sessionCreationFailedUnknown',
      'Failed to create session. Check the logs for details.'
    )
  );
}

/**
 * What the user is told about a daemon's refusal of a session another
 * process on its machine hosts: which process that is. Undefined for any
 * other error.
 */
export function getSessionInUseMessage(error: unknown): string | undefined {
  const refusal = getSessionInUseRefusal(error);
  return refusal ? sessionInUseMessage(refusal.holder) : undefined;
}

/** Why a settings change did not land, such as the organization's model policy. */
export function getSettingsUpdateErrorMessage(error: unknown): string {
  if (error instanceof MachineReadinessError) {
    return getMachineReadinessErrorMessage(error);
  }
  const refusal =
    error instanceof JsonRpcRequestError
      ? getDaemonErrorReason(error.error.message)
      : '';
  if (refusal) return refusal;
  return (
    getAuthenticationFailureMessage(error) ??
    getDaemonUnavailableMessage(error) ??
    appMessage('settingsUpdateFailed', "Couldn't change the session settings.")
  );
}

export function getMessageSendErrorMessage(
  error: unknown,
  state = FailedSendState.Unconfirmed
): string {
  if (error instanceof MachineReadinessError) {
    return getMachineReadinessErrorMessage(error);
  }
  // The daemon turned the message away, so its own sentence is the reason.
  const refusal = isDaemonSessionLimitRefusal(error)
    ? getDaemonErrorReason(error.error.message)
    : '';
  if (refusal) return refusal;
  // A timeout alone does not show the link dropped: the daemon may be slow.
  if (error instanceof RequestTimeoutError) {
    switch (state) {
      case FailedSendState.Delivered:
        return appMessage(
          'messageSendTimedOutDelivered',
          'The daemon took too long to answer, but it received your message.'
        );
      case FailedSendState.Unconfirmed:
        return appMessage(
          'messageSendTimedOut',
          'The daemon took too long to answer. Your message may not have been sent.'
        );
      case FailedSendState.BackInInput:
        return appMessage(
          'messageSendTimedOutRestored',
          "The daemon took too long to answer. Your message may not have been sent. It's back in the input."
        );
      default:
        return assertNever(state);
    }
  }
  if (
    error instanceof ConnectionClosedError &&
    isRetryableCloseCode(error.closeCode)
  ) {
    // Unless the daemon confirmed it, it may still have received the message
    // before the connection closed.
    switch (state) {
      case FailedSendState.Delivered:
        return appMessage(
          'messageSendConnectionReconnecting',
          'The connection dropped. Reconnecting…'
        );
      case FailedSendState.Unconfirmed:
        return appMessage(
          'messageSendConnectionClosed',
          'The connection dropped. Your message may not have been sent.'
        );
      case FailedSendState.BackInInput:
        return appMessage(
          'messageSendConnectionClosedRestored',
          "The connection dropped. Your message may not have been sent. It's back in the input."
        );
      default:
        return assertNever(state);
    }
  }
  return (
    getAuthenticationFailureMessage(error) ??
    getDaemonUnavailableMessage(error) ??
    appMessage('messageSendFailed', 'Failed to send message to daemon.')
  );
}
