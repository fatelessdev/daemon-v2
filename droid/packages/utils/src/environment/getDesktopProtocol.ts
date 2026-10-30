import { FACTORY_DESKTOP_PROTOCOLS } from '@factory/common/environment';
import { RESERVED_SESSION_ROUTE_SEGMENTS } from '@factory/common/session';
import { FactoryEnv, getBaseEnv } from '@factory/environment';

const DESKTOP_PROTOCOL_PRODUCTION =
  FACTORY_DESKTOP_PROTOCOLS[FactoryEnv.Production];
const DESKTOP_PROTOCOL_DEV = FACTORY_DESKTOP_PROTOCOLS[FactoryEnv.Development];

/**
 * App pages that each show one item people share links to. Each page's path
 * is its prefix and the item's ID; `notItems` lists the static pages that
 * share the prefix, and `hasSubpages` says whether the item's tabs are pages
 * below it.
 */
const SHARED_LINK_PAGES: ReadonlyArray<{
  prefix: string;
  notItems: ReadonlySet<string>;
  hasSubpages: boolean;
}> = [
  {
    prefix: '/sessions/',
    notItems: RESERVED_SESSION_ROUTE_SEGMENTS,
    hasSubpages: false,
  },
  {
    prefix: '/automations/',
    notItems: new Set(['new', 'templates']),
    hasSubpages: false,
  },
  {
    prefix: '/software-factory/changes/',
    notItems: new Set(),
    hasSubpages: false,
  },
  {
    prefix: '/software-factory/workstreams/',
    notItems: new Set(['create']),
    hasSubpages: true,
  },
  { prefix: '/wiki/', notItems: new Set(), hasSubpages: false },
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
 * Whether `pathname` is an app page for one session, automation, Software
 * Factory change or workstream, or wiki run: the links people share, which
 * the desktop app can open in place of the browser.
 */
export function isSharedLinkPath(pathname: string): boolean {
  return SHARED_LINK_PAGES.some(({ prefix, notItems, hasSubpages }) => {
    if (!pathname.startsWith(prefix)) return false;
    const [item, ...subpages] = pathname.slice(prefix.length).split('/');
    return (
      !!item && !notItems.has(item) && (hasSubpages || subpages.length === 0)
    );
  });
}
