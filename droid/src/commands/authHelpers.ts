import { CredentialRefusalReason } from '@factory/droid-sdk-core/protocol/shared';
import {
  HttpStatusCode,
  MetaError,
  ResponseError,
} from '@factory/logging/errors';
import { AuthFailureReason, TokenSourceType } from '@factory/runtime/auth';
import { assertNever } from '@factory/utils/errors';

import { ApiKeyValidationFailureReason } from '@/commands/enums';
import type {
  ApiKeyValidationDiagnosticContext,
  ApiKeyValidationFailure,
  ApiKeyValidationOutcome,
  FactoryCredential,
} from '@/commands/types';
import { getRuntimeAuthConfig } from '@/environment';
import { getI18n } from '@/i18n';
import {
  credentialRefusalMessage,
  customerLoginRequiredMessage,
  factoryApiUnavailableMessage,
  factoryApiValidationFailedMessage,
  invalidApiKeyMessage,
} from '@/i18n/authMessages';

import type { LogMetadata } from '@factory/logging';

export function getApiKeyValidationLogMetadata(
  context: ApiKeyValidationDiagnosticContext
): LogMetadata {
  if (context.kind === 'cause') {
    return { cause: context.cause };
  }

  const metadata: LogMetadata = { errorName: context.errorName };
  if (context.statusCode !== undefined) {
    metadata.statusCode = context.statusCode;
  }
  return metadata;
}

/**
 * Localize an auth failure. This is the one place that turns the runtime auth
 * package's machine-readable {@link AuthFailureReason} into user-facing copy,
 * so entrypoints never re-implement the message logic. The copy itself lives in
 * the shared auth-message module so it stays in sync across surfaces.
 */
export function authFailureMessage(
  reason: AuthFailureReason,
  loginRequired?: string
): string {
  switch (reason) {
    case AuthFailureReason.InvalidApiKey:
      return loginRequired ?? invalidApiKeyMessage();
    case AuthFailureReason.ValidationFailed:
      return factoryApiValidationFailedMessage();
    case AuthFailureReason.FactoryUnavailable:
      return factoryApiUnavailableMessage();
    case AuthFailureReason.Unauthenticated:
      if (loginRequired) return loginRequired;
      return getRuntimeAuthConfig().deployment?.kind === 'customer-prem'
        ? customerLoginRequiredMessage()
        : getI18n().t('commands:authError');
    default:
      return assertNever(reason);
  }
}

export function getAuthErrorMessage(): string {
  // Callers here only know auth was rejected (e.g. a 401), not the precise
  // reason, so infer it from whether a key is configured.
  const config = getRuntimeAuthConfig();
  const hasApiKey = !!config.apiKey?.trim();
  return authFailureMessage(
    hasApiKey
      ? AuthFailureReason.InvalidApiKey
      : AuthFailureReason.Unauthenticated
  );
}

const REJECTION_REASON = {
  [TokenSourceType.ApiKey]: CredentialRefusalReason.ApiKeyRejected,
  [TokenSourceType.WorkOS]: CredentialRefusalReason.LoginRejected,
} satisfies Record<FactoryCredential, CredentialRefusalReason>;

/**
 * What a status on the identity request says about the credential that sent
 * it, or undefined when the status is no verdict on it. Bad request and
 * unauthorized mean Factory did not accept the credential. Forbidden does not:
 * an organization policy denies a valid credential the same way.
 */
export function credentialRefusalReason<Credential extends FactoryCredential>(
  credential: Credential,
  statusCode: number
):
  | (typeof REJECTION_REASON)[Credential]
  | CredentialRefusalReason.AccessDenied
  | undefined {
  switch (statusCode) {
    case HttpStatusCode.BadRequest:
    case HttpStatusCode.Unauthorized:
      return REJECTION_REASON[credential];
    case HttpStatusCode.Forbidden:
      return CredentialRefusalReason.AccessDenied;
    default:
      return undefined;
  }
}

function classifyStatusFailure(statusCode: number): ApiKeyValidationFailure {
  const refusal = credentialRefusalReason(TokenSourceType.ApiKey, statusCode);
  if (refusal) {
    return { reason: refusal, message: credentialRefusalMessage(refusal) };
  }
  const diagnosticContext: ApiKeyValidationDiagnosticContext = {
    kind: 'summary',
    errorName: 'IdentityStatus',
    statusCode,
  };
  if (statusCode >= HttpStatusCode.InternalServerError) {
    return {
      reason: ApiKeyValidationFailureReason.FactoryApiUnavailable,
      message: factoryApiUnavailableMessage(),
      diagnosticContext,
    };
  }
  return {
    reason: ApiKeyValidationFailureReason.FactoryApiValidationFailed,
    message: factoryApiValidationFailedMessage(),
    diagnosticContext,
  };
}

/**
 * Classify why the daemon's own FACTORY_API_KEY did not verify, from the
 * identity outcome the startup bootstrap observed.
 *
 * A bad-request or unauthorized status means the API rejected the key, and a
 * forbidden one that it denied access. Server statuses and network failures
 * mean validation was unavailable. Other statuses and response failures (the
 * identity parser reports a malformed identity response as a `ResponseError`)
 * mean validation failed without proving either key rejection or API
 * unavailability.
 */
export function classifyApiKeyValidationFailure(
  outcome: ApiKeyValidationOutcome
): ApiKeyValidationFailure {
  if ('statusCode' in outcome) {
    return classifyStatusFailure(outcome.statusCode);
  }

  const { cause } = outcome;
  // The identity parser's 502 is its own status for a malformed 200, not the
  // server's answer, so it is not reported as one.
  if (cause instanceof ResponseError || cause instanceof MetaError) {
    return {
      reason: ApiKeyValidationFailureReason.FactoryApiValidationFailed,
      message: factoryApiValidationFailedMessage(),
      diagnosticContext: { kind: 'summary', errorName: cause.name },
    };
  }

  if (!(cause instanceof Error)) {
    return {
      reason: ApiKeyValidationFailureReason.FactoryApiValidationFailed,
      message: factoryApiValidationFailedMessage(),
      diagnosticContext: {
        kind: 'summary',
        errorName: 'UnknownError',
      },
    };
  }

  return {
    reason: ApiKeyValidationFailureReason.FactoryApiUnavailable,
    message: factoryApiUnavailableMessage(),
    diagnosticContext: {
      kind: 'cause',
      cause,
    },
  };
}
