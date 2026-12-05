import {
  DESKTOP_AUTH_RELAY_AUTHORIZE_URL_MAX_LENGTH,
  DESKTOP_AUTH_RELAY_STATE_PATTERN,
  DesktopAuthorizeUrlRejection,
  type DesktopAuthorizeUrlCheck,
  type DesktopAuthorizeUrlPolicy,
} from '@factory/common/api/desktop-auth-handoff';
import { DESKTOP_AUTH_CALLBACK_PATH } from '@factory/common/workos';

// A prefix match on the raw string, not just the parsed URL, because the URL
// parser normalizes away a default `:443` port, letter case and an empty
// fragment, all of which the contract rejects.
const AUTHORIZE_URL_PREFIX =
  'https://api.workos.com/user_management/authorize?';
const AUTHORIZE_URL_HOST = 'api.workos.com';
const AUTHORIZE_URL_PATH = '/user_management/authorize';
const CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const LOGIN_HINT_MAX_LENGTH = 320;
const SCREEN_HINTS = new Set(['sign-in', 'sign-up']);
/** Deployments in Factory's own Vercel team, such as `web-git-<branch>-factory-ai.vercel.app`. */
const VERCEL_PREVIEW_ORIGIN_PATTERN =
  /^https:\/\/[a-z0-9-]+-factory-ai\.vercel\.app$/;

const REQUIRED_PARAMS = [
  'client_id',
  'redirect_uri',
  'response_type',
  'provider',
  'state',
  'code_challenge',
  'code_challenge_method',
] as const;
const OPTIONAL_PARAMS = ['screen_hint', 'login_hint'] as const;
const ALLOWED_PARAMS = new Set<string>([
  ...REQUIRED_PARAMS,
  ...OPTIONAL_PARAMS,
]);

function isAllowedRedirectOrigin(
  origin: string,
  policy: DesktopAuthorizeUrlPolicy
): boolean {
  return (
    origin === policy.appOrigin ||
    (policy.allowVercelPreviewOrigins &&
      VERCEL_PREVIEW_ORIGIN_PATTERN.test(origin))
  );
}

function checkRedirectUri(
  value: string,
  policy: DesktopAuthorizeUrlPolicy
): DesktopAuthorizeUrlRejection | undefined {
  if (!URL.canParse(value))
    return DesktopAuthorizeUrlRejection.RedirectUriUnparseable;
  const redirect = new URL(value);
  if (redirect.username !== '' || redirect.password !== '') {
    return DesktopAuthorizeUrlRejection.RedirectUriUserinfo;
  }
  if (value.includes('?') || value.includes('#')) {
    return DesktopAuthorizeUrlRejection.RedirectUriQueryOrFragment;
  }
  if (redirect.pathname !== DESKTOP_AUTH_CALLBACK_PATH)
    return DesktopAuthorizeUrlRejection.RedirectUriPath;
  if (!isAllowedRedirectOrigin(redirect.origin, policy)) {
    return DesktopAuthorizeUrlRejection.RedirectUriOrigin;
  }
  return undefined;
}

function findRejection(
  raw: string,
  policy: DesktopAuthorizeUrlPolicy
): DesktopAuthorizeUrlRejection | { state: string } {
  if (raw.length > DESKTOP_AUTH_RELAY_AUTHORIZE_URL_MAX_LENGTH) {
    return DesktopAuthorizeUrlRejection.TooLong;
  }
  if (!URL.canParse(raw)) return DesktopAuthorizeUrlRejection.Unparseable;
  const url = new URL(raw);
  if (
    url.protocol !== 'https:' ||
    url.host !== AUTHORIZE_URL_HOST ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    return DesktopAuthorizeUrlRejection.Origin;
  }
  if (url.pathname !== AUTHORIZE_URL_PATH)
    return DesktopAuthorizeUrlRejection.Path;
  if (raw.includes('#')) return DesktopAuthorizeUrlRejection.Fragment;
  if (!raw.startsWith(AUTHORIZE_URL_PREFIX))
    return DesktopAuthorizeUrlRejection.Origin;

  const params = new Map<string, string>();
  for (const [name, value] of url.searchParams) {
    if (!ALLOWED_PARAMS.has(name))
      return DesktopAuthorizeUrlRejection.UnknownParam;
    if (params.has(name)) return DesktopAuthorizeUrlRejection.DuplicateParam;
    params.set(name, value);
  }
  if (REQUIRED_PARAMS.some((name) => !params.has(name))) {
    return DesktopAuthorizeUrlRejection.MissingParam;
  }
  const param = (name: string) => params.get(name) ?? '';

  if (!policy.clientIds.includes(param('client_id')))
    return DesktopAuthorizeUrlRejection.ClientId;
  if (param('response_type') !== 'code')
    return DesktopAuthorizeUrlRejection.ResponseType;
  if (param('provider') !== 'authkit')
    return DesktopAuthorizeUrlRejection.Provider;
  if (param('code_challenge_method') !== 'S256') {
    return DesktopAuthorizeUrlRejection.CodeChallengeMethod;
  }
  if (!CODE_CHALLENGE_PATTERN.test(param('code_challenge'))) {
    return DesktopAuthorizeUrlRejection.CodeChallenge;
  }
  const state = param('state');
  if (!DESKTOP_AUTH_RELAY_STATE_PATTERN.test(state))
    return DesktopAuthorizeUrlRejection.State;
  const screenHint = params.get('screen_hint');
  if (screenHint !== undefined && !SCREEN_HINTS.has(screenHint)) {
    return DesktopAuthorizeUrlRejection.ScreenHint;
  }
  const loginHint = params.get('login_hint');
  if (loginHint !== undefined && loginHint.length > LOGIN_HINT_MAX_LENGTH) {
    return DesktopAuthorizeUrlRejection.LoginHint;
  }
  return checkRedirectUri(param('redirect_uri'), policy) ?? { state };
}

/**
 * Fail-closed check that `raw` is a WorkOS AuthKit PKCE authorize URL for one
 * of the policy's clients and for the callback page, so a signed-in web tab
 * is never sent to an open redirect, another WorkOS client or another
 * callback. Shared by the backend relay and the web pages that navigate to a
 * desktop authorize URL, so both apply the same rules.
 */
export function checkDesktopAuthorizeUrl(
  raw: string,
  policy: DesktopAuthorizeUrlPolicy
): DesktopAuthorizeUrlCheck {
  const result = findRejection(raw, policy);
  return typeof result === 'string'
    ? { ok: false, reason: result }
    : { ok: true, state: result.state };
}
