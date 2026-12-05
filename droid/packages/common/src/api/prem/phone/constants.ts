import { FactoryRegion } from '../../../shared/enums';

export const PHONE_ACCOUNT_LINK_API_PATH = '/api/integrations/phone';

/** The word that opens the text a member sends to link a phone from the app. */
export const PHONE_LINK_CODE_KEYWORD = 'LINK';

/** The longest code a `LINK <code>` text may carry, as typed. */
export const PHONE_LINK_CODE_MAX_LENGTH = 64;

/** Service-authenticated: only a transport that verified the sender calls it. */
export const PHONE_LINK_CHALLENGE_API_PATH =
  '/api/internal/phone-account-links/challenge';

/** Service-authenticated: asks whether a link the challenge route returned still stands. */
export const PHONE_LINK_VERIFY_API_PATH =
  '/api/internal/phone-account-links/verify';

// One authoritative region for the first provider number, not a fallback.
export const PHONE_LINKING_REGION = FactoryRegion.Global;
