/** Query parameter on `factory-desktop://auth-return` that carries the relay nonce. */
export const DESKTOP_AUTH_RELAY_QUERY_PARAM = 'relay';

/** sessionStorage key prefix (suffix: the authorize URL's `state`) the web tab uses to hand the nonce to the callback page. */
export const DESKTOP_AUTH_RELAY_SESSION_STORAGE_PREFIX =
  'factory:desktop-relay:';

export const DESKTOP_AUTH_RELAY_ENDPOINTS = {
  create: '/api/desktop/auth-handoff',
  receive: '/api/desktop/auth-handoff/receive',
  authorizeUrl: '/api/desktop/auth-handoff/authorize-url',
  decline: '/api/desktop/auth-handoff/decline',
  status: '/api/desktop/auth-handoff/status',
  callback: '/api/desktop/auth-handoff/callback',
  result: '/api/desktop/auth-handoff/result',
} as const;

/** 32 random bytes, base64url without padding. */
export const DESKTOP_AUTH_RELAY_NONCE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const DESKTOP_AUTH_RELAY_AUTHORIZE_URL_MAX_LENGTH = 2048;
export const DESKTOP_AUTH_RELAY_STATE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
export const DESKTOP_AUTH_RELAY_CODE_PATTERN = /^[A-Za-z0-9._~-]{1,512}$/;
