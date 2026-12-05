import {
  HttpStatusCode,
  MetaError,
  ResponseError,
} from '@factory/logging/errors';
import { AuthFailureReason } from '@factory/runtime/auth';
import { assertNever } from '@factory/utils/errors';

import { ApiKeyValidationFailureReason } from '@/commands/enums';
import type {
  ApiKeyValidationDiagnosticContext,
  ApiKeyValidationFailure,
  ApiKeyValidationOutcome,
} from '@/commands/types';
import { getRuntimeAuthConfig } from '@/environment';
import { getI18n } from '@/i18n';
import {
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

function classifyStatusFailure(statusCode: number): ApiKeyValidationFailure {
  if (
    statusCode === HttpStatusCode.BadRequest ||
    statusCode === HttpStatusCode.Unauthorized ||
    statusCode === HttpStatusCode.Forbidden
  ) {
    return {
      reason: ApiKeyValidationFailureReason.ApiKeyRejected,
      message: authFailureMessage(AuthFailureReason.InvalidApiKey),
    };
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
 * A bad-request, unauthorized, or forbidden status means the API rejected
 * the key. Server statuses and network failures mean validation was
 * unavailable. Other statuses and response failures (the identity parser
 * reports a malformed identity response as a `ResponseError`) mean
 * validation failed without proving either key rejection or API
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
