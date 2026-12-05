import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

import { DESKTOP_CDP_IDENTITY_VALUE } from './constants';
import {
  getAgentBrowserConnection,
  isAgentBrowserCommand,
  readsUrlsOnly,
  withoutSessionDefaultExport,
} from './invocation';

import type { DesktopCdpIdentity } from './types';

const DESKTOP_CDP_SESSION_PREFIX = 'fcdp-';
const DESKTOP_CDP_EXTERNAL_SESSION_SUFFIX = '-ext';
const DESKTOP_CDP_BROWSER_PATH = /^\/devtools\/browser\/[^/]+$/;
const AGENT_BROWSER_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

function getDesktopCdpBrowserUrl(
  cdpPort: string | undefined,
  cdpUrl: string | undefined
): URL | undefined {
  if (!cdpPort || !cdpUrl || !URL.canParse(cdpUrl)) return undefined;
  const url = new URL(cdpUrl);
  if (
    url.protocol !== 'ws:' ||
    url.hostname !== '127.0.0.1' ||
    url.port !== cdpPort ||
    !DESKTOP_CDP_BROWSER_PATH.test(url.pathname)
  )
    return undefined;
  return url;
}

/**
 * Per-session agent-browser settings for the desktop's CDP proxy. Returns
 * undefined unless `cdpUrl` is that proxy's browser URL. The caller gates
 * desktop identity capability before requesting these settings.
 */
export function getDesktopCdpSessionEnv({
  cdpPort,
  cdpUrl,
  identity,
}: {
  cdpPort: string | undefined;
  cdpUrl: string | undefined;
  identity: DesktopCdpIdentity;
}): { AGENT_BROWSER_CDP: string; AGENT_BROWSER_SESSION: string } | undefined {
  const url = getDesktopCdpBrowserUrl(cdpPort, cdpUrl);
  if (!url) return undefined;
  const { sessionId } = identity;
  const agentSessionId =
    identity.agentSessionId === sessionId ? undefined : identity.agentSessionId;
  if (
    !DESKTOP_CDP_IDENTITY_VALUE.test(sessionId) ||
    (agentSessionId !== undefined &&
      !DESKTOP_CDP_IDENTITY_VALUE.test(agentSessionId))
  ) {
    return undefined;
  }
  url.searchParams.set('session', sessionId);
  if (agentSessionId) url.searchParams.set('agent', agentSessionId);
  else url.searchParams.delete('agent');
  // Hash the full identities, leaving room for long home directories in
  // macOS's 104-byte socket path without conflating shared UUID prefixes.
  const name = bytesToHex(
    sha256(JSON.stringify([sessionId, agentSessionId]))
  ).slice(0, 16);
  return {
    AGENT_BROWSER_CDP: url.toString(),
    AGENT_BROWSER_SESSION: `${DESKTOP_CDP_SESSION_PREFIX}${cdpPort}-${name}`,
  };
}

function hasOption(command: string, name: string): boolean {
  return new RegExp(`(?:^|\\s)["']?--["']?${name}["']?(?:=|\\s|$)`).test(
    command
  );
}

// Assigning an agent-browser variable (inline, export, `$env:`, Set-Item,
// SetEnvironmentVariable) can point it elsewhere; unsetting one cannot.
const AGENT_BROWSER_ENV_WRITE =
  /AGENT_BROWSER_\w+['"]?\s*[=,]|Set-Item\b.*AGENT_BROWSER_/i;
const AMBIENT_CDP_REFERENCE =
  /^"?\$(?:\{(?:env:)?AGENT_BROWSER_CDP\}|(?:env:)?AGENT_BROWSER_CDP)"?$/;

/**
 * Whether the command may attach to a browser other than the desktop proxy.
 * agent-browser exempts user-attached browsers from its default idle expiry,
 * but an explicit timeout applies to every browser, so these get none.
 */
function attachesElsewhere(
  command: string,
  env: Record<string, string | undefined>
): boolean {
  if (
    AGENT_BROWSER_ENV_WRITE.test(command) ||
    ['auto-connect', 'config', 'profile'].some((name) =>
      hasOption(command, name)
    )
  )
    return true;
  const desktopCdpUrl = getDesktopCdpBrowserUrl(
    env.FACTORY_DESKTOP_CDP_PORT,
    env.AGENT_BROWSER_CDP
  )
    ? env.AGENT_BROWSER_CDP
    : undefined;
  for (const [, value = ''] of command.matchAll(
    /(?:^|\s)["']?--["']?cdp["']?(?:=|\s+|$)(\S*)/g
  )) {
    const isDesktopCdp =
      desktopCdpUrl !== undefined &&
      (AMBIENT_CDP_REFERENCE.test(value) ||
        value.replace(/^(["'])(.*)\1$/, '$2') === desktopCdpUrl);
    if (!isDesktopCdp) return true;
  }
  return false;
}

/**
 * Idle expiry shared by foreground and background shells. Desktop CDP
 * daemons count as user-attached to agent-browser and would otherwise never
 * expire; external browsers and the user's own ambient session are exempt.
 */
export function getAgentBrowserIdleTimeout(
  command: string,
  env: Record<string, string | undefined>
): string | undefined {
  if (
    !isAgentBrowserCommand(command) ||
    env.AGENT_BROWSER_IDLE_TIMEOUT_MS !== undefined ||
    hasOption(command, 'idle-timeout') ||
    attachesElsewhere(command, env)
  )
    return undefined;
  const ownsAmbientSession =
    env.AGENT_BROWSER_SESSION !== undefined &&
    !hasOption(command, 'session') &&
    !(
      env.AGENT_BROWSER_SESSION.startsWith(
        `${DESKTOP_CDP_SESSION_PREFIX}${env.FACTORY_DESKTOP_CDP_PORT}-`
      ) &&
      getDesktopCdpBrowserUrl(
        env.FACTORY_DESKTOP_CDP_PORT,
        env.AGENT_BROWSER_CDP
      ) !== undefined
    );
  return ownsAmbientSession ? undefined : String(AGENT_BROWSER_IDLE_TIMEOUT_MS);
}

/**
 * Discover live tab readiness only for Factory's exact per-session defaults.
 * A capability snapshot at daemon startup cannot represent renderer opt-in.
 * A command that names another browser gets `externalSession`, a sibling
 * daemon name, so it cannot rebind the session's pinned desktop tab.
 * `urlReadsOnly` marks a command that only runs `read <url>` and never names
 * AGENT_BROWSER_CDP, so it can run without the desktop endpoint.
 */
export function getDesktopCdpPinningDiscovery(
  command: string,
  env: Record<string, string | undefined>
):
  | { url: string; externalSession: string | undefined; urlReadsOnly: boolean }
  | undefined {
  const cdpUrl = env.AGENT_BROWSER_CDP;
  if (
    !cdpUrl ||
    env.FACTORY_DESKTOP_CDP_IDENTITY !== '1' ||
    env.AGENT_BROWSER_PIN_TAB !== undefined ||
    [
      'AGENT_BROWSER_PROVIDER',
      'AGENT_BROWSER_PROFILE',
      'AGENT_BROWSER_AUTO_CONNECT',
      'AGENT_BROWSER_ENGINE',
      'AGENT_BROWSER_CONFIG',
    ].some((key) => env[key] !== undefined) ||
    !URL.canParse(cdpUrl)
  )
    return undefined;
  const sessionCommand = withoutSessionDefaultExport(
    command,
    env.AGENT_BROWSER_SESSION
  );
  const connection = getAgentBrowserConnection(sessionCommand, cdpUrl);
  if (!connection) return undefined;
  const url = new URL(cdpUrl);
  if (url.username || url.password || url.hash) return undefined;
  const expected = getDesktopCdpSessionEnv({
    cdpPort: env.FACTORY_DESKTOP_CDP_PORT,
    cdpUrl,
    identity: {
      sessionId: url.searchParams.get('session') ?? '',
      agentSessionId: url.searchParams.get('agent') ?? undefined,
    },
  });
  if (
    !expected ||
    expected.AGENT_BROWSER_SESSION !== env.AGENT_BROWSER_SESSION ||
    expected.AGENT_BROWSER_CDP !== cdpUrl
  )
    return undefined;
  url.protocol = 'http:';
  url.searchParams.set(
    'token',
    url.pathname.slice('/devtools/browser/'.length)
  );
  url.pathname = '/json/version';
  return {
    url: url.toString(),
    externalSession:
      connection === 'external'
        ? `${expected.AGENT_BROWSER_SESSION}${DESKTOP_CDP_EXTERNAL_SESSION_SUFFIX}`
        : undefined,
    urlReadsOnly:
      readsUrlsOnly(sessionCommand) &&
      !/AGENT_BROWSER_CDP/i.test(sessionCommand),
  };
}
