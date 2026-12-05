import {
  DESKTOP_NEW_WINDOW_SEARCH_PARAM,
  FACTORY_DESKTOP_PROTOCOLS,
} from '@factory/common/environment';
import { RESERVED_SESSION_ROUTE_SEGMENTS } from '@factory/common/session';
import { FactoryEnv, getBaseEnv } from '@factory/environment';

const DESKTOP_PROTOCOL_PRODUCTION =
  FACTORY_DESKTOP_PROTOCOLS[FactoryEnv.Production];
const DESKTOP_PROTOCOL_DEV = FACTORY_DESKTOP_PROTOCOLS[FactoryEnv.Development];

/**
 * App pages that each show one item people share links to. Each page's path
 * is its prefix and the item's ID; `notItems` lists the static pages that
 * share the prefix.
 */
const SHARED_LINK_PAGES: ReadonlyArray<{
  prefix: string;
  notItems: ReadonlySet<string>;
}> = [
  { prefix: '/sessions/', notItems: RESERVED_SESSION_ROUTE_SEGMENTS },
  { prefix: '/automations/', notItems: new Set(['new', 'templates']) },
  { prefix: '/wiki/', notItems: new Set() },
];

/**
 * Deep-link / OAuth redirect protocol for the Factory desktop app.
 *
 * Returns `factory-desktop` for production-tier builds (includes staging and
 * preprod, which share the production protocol) and `factory-desktop-dev`
 * otherwise.
 *
 * Keyed off `env.env` (FactoryEnv), not `deploymentEnv`, because staging/
 * preprod desktop builds ship with FACTORY_ENV=production and match the
 * production protocol at the OS level.
 *
 * Callers may pass an explicit override (used by backend callback routes
 * that inspect the incoming request's origin); otherwise the current
 * process's base env is consulted.
 */
export function getDesktopProtocol(factoryEnv?: string): string {
  const effective = factoryEnv ?? getBaseEnv().env;
  return effective === FactoryEnv.Production
    ? DESKTOP_PROTOCOL_PRODUCTION
    : DESKTOP_PROTOCOL_DEV;
}

/**
 * Whether a URL scheme is one of the desktop app's deep-link protocols.
 *
 * Accepts a scheme with or without its trailing colon (`URL.protocol` includes
 * one). Both protocols are accepted regardless of the current process env: a
 * backend validating a desktop callback URL runs in one env while the client
 * that produced it may be a differently-tiered build.
 */
export function isDesktopProtocol(scheme: string): boolean {
  const normalized = scheme.endsWith(':') ? scheme.slice(0, -1) : scheme;
  return (
    normalized === DESKTOP_PROTOCOL_PRODUCTION ||
    normalized === DESKTOP_PROTOCOL_DEV
  );
}

/**
 * Desktop deep-link hosts that finish a sign-in or OAuth flow in the desktop
 * main process instead of opening an app route.
 */
const DESKTOP_CALLBACK_HOSTS: ReadonlySet<string> = new Set([
  'auth-return',
  'callback',
  'mcp-callback',
]);

/**
 * The app route a link on this build's desktop protocol opens in the window
 * it is clicked in. The link's host is the route's first segment, so
 * `factory-desktop://review/a/b/pull/1?tab=files` opens
 * `/review/a/b/pull/1?tab=files`. `newWindow` is dropped, since the link opens
 * where it is. Undefined for another build's protocol and for the hosts that
 * finish a sign-in or OAuth flow, which only the main process may handle.
 */
export function getDesktopDeepLinkRoute(url: URL): string | undefined {
  if (
    url.protocol !== `${getDesktopProtocol()}:` ||
    !url.host ||
    DESKTOP_CALLBACK_HOSTS.has(url.host)
  ) {
    return undefined;
  }
  const params = new URLSearchParams(url.search);
  params.delete(DESKTOP_NEW_WINDOW_SEARCH_PARAM);
  const query = params.toString();
  return `/${url.host}${url.pathname}${query ? `?${query}` : ''}`;
}

/**
 * Whether a URL is a desktop deep link. Both desktop protocols count whatever
 * the caller's own tier is, since a dev desktop build can talk to a
 * production-tier backend and the reverse.
 */
export function isDesktopDeepLink(url: string): boolean {
  // `URL.canParse` is missing from browsers the web app still renders in.
  try {
    return isDesktopProtocol(new URL(url).protocol);
  } catch (error) {
    // `new URL` rejects an unparseable value with a TypeError.
    if (error instanceof TypeError) return false;
    throw error;
  }
}

/**
 * A desktop deep link to an app route, such as
 * `factory-desktop://settings/organization?oauth=1`. `origin` is a desktop
 * protocol root (`factory-desktop://`) and defaults to this build's own;
 * `path` is the app path, with or without its leading slash.
 */
export function buildDesktopRouteLink({
  path,
  query,
  origin = `${getDesktopProtocol()}://`,
}: {
  path: string;
  query?: string;
  origin?: string;
}): string {
  const link = `${origin}${path.replace(/^\//, '')}`;
  return query ? `${link}?${query}` : link;
}

/**
 * Whether `pathname` is an app page for one session, automation, or wiki
 * run: the links people share, which the desktop app can open in place of the
 * browser.
 */
export function isSharedLinkPath(pathname: string): boolean {
  return SHARED_LINK_PAGES.some(({ prefix, notItems }) => {
    if (!pathname.startsWith(prefix)) return false;
    const [item, ...subpages] = pathname.slice(prefix.length).split('/');
    return !!item && !notItems.has(item) && subpages.length === 0;
  });
}
