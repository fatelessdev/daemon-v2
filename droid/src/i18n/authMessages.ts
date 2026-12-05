import { CredentialRefusalReason } from '@factory/droid-sdk-core/protocol/shared';
import { assertNever } from '@factory/utils/errors';

import { getI18n } from '@/i18n';

/**
 * User-facing copy for authentication failures, centralized so a wording or
 * fallback change happens once instead of drifting across the CLI, daemon, and
 * TUI surfaces that report auth errors.
 */
function appMessage(key: string, fallback: string): string {
  return getI18n().t(`common:appMessages.${key}`) || fallback;
}

/** Customer integrations reuse the CLI login and its shared credential store. */
export function customerLoginRequiredMessage(): string {
  return getI18n().t('common:deploymentLogin.authRequired');
}

/** Shown when no usable credentials are available at all. */
export function notAuthenticatedMessage(): string {
  return appMessage(
    'noToken',
    'Not authenticated. Please log in using /login or set a valid FACTORY_API_KEY environment variable.'
  );
}

/** Shown when a configured FACTORY_API_KEY is rejected or otherwise unusable. */
export function invalidApiKeyMessage(): string {
  return appMessage(
    'authRejectedApiKey',
    'Authentication failed. FACTORY_API_KEY is set but appears to be invalid. Unset it or replace it with a valid key.'
  );
}

/** Shown when a configured FACTORY_API_KEY cannot be validated. */
export function factoryApiUnavailableMessage(): string {
  return appMessage(
    'factoryApiUnavailable',
    'FACTORY_API_KEY could not be validated because the Factory API is not accessible. Check network or proxy access and try again.'
  );
}

/** Shown when a configured FACTORY_API_KEY validation request fails. */
export function factoryApiValidationFailedMessage(): string {
  return appMessage(
    'factoryApiValidationFailed',
    'FACTORY_API_KEY validation failed. Try again or contact support if the problem continues.'
  );
}

/** Shown after a macOS login that was saved to disk because the Keychain was unusable. */
export function loginSavedToDiskMessage(): string {
  return appMessage(
    'loginSavedToDisk',
    'The macOS Keychain was unavailable in this session, so your login was saved to disk instead. To keep logins in the Keychain, run `security unlock-keychain` before starting droid.'
  );
}

/** Shown when an interactive login session is expired or required. */
export function expiredLoginMessage(): string {
  return appMessage(
    'authRejectedLogin',
    'Authentication failed. Your login session may have expired. Please log in again using /login.'
  );
}

/** Why a droid process will not run on its credential, in this process's language. */
export function credentialRefusalMessage(
  reason: CredentialRefusalReason
): string {
  switch (reason) {
    case CredentialRefusalReason.ApiKeyRejected:
      return invalidApiKeyMessage();
    case CredentialRefusalReason.LoginRejected:
      return expiredLoginMessage();
    case CredentialRefusalReason.AccessDenied:
      return appMessage(
        'authAccessDenied',
        "Factory denied access for this credential. An organization policy, such as an IP allowlist or your role, may be the cause. Contact your organization's administrator."
      );
    default:
      return assertNever(reason);
  }
}
