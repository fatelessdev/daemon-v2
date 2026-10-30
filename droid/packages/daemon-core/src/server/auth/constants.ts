import { DaemonAuthenticateFailureReason } from '@factory/droid-sdk-core/protocol/shared';

import type { DaemonIdentityMismatchReason } from './types';

export const DAEMON_PROXY_TOKEN_QUERY_PARAM = 'factorydToken';
export const DAEMON_PROXY_TOKEN_COOKIE_NAME = 'factoryd_proxy';

/**
 * User-facing text for each identity mismatch. Forwarded to clients verbatim,
 * so it must never include either side's identifiers.
 */
export const DAEMON_IDENTITY_MISMATCH_MESSAGES: Record<
  DaemonIdentityMismatchReason,
  string
> = {
  [DaemonAuthenticateFailureReason.UserMismatch]:
    'This computer belongs to a different user.',
  [DaemonAuthenticateFailureReason.OrganizationSelectionMismatch]:
    'This computer belongs to a different organization than the one you have selected. Switch organizations and try again.',
  [DaemonAuthenticateFailureReason.OrganizationAccessDenied]:
    'You do not have access to this computer’s organization.',
};
