import {
  REGISTRY_SERVERS,
  type RegistryServer,
} from '@factory/common/settings';
import { MetaError } from '@factory/logging/errors';

import { DROID_HOSTS } from '@/entrypoints/doctor/hosts/constants';
import type {
  DroidHost,
  DroidHostId,
  DroidHostsDocument,
} from '@/entrypoints/doctor/hosts/types';

const DEFAULT_PORTS: Readonly<Record<string, number>> = {
  'http:': 80,
  'ws:': 80,
  'https:': 443,
  'wss:': 443,
  'ssh:': 22,
};

/** The port a URL connects to: the one it names, or its scheme's default. */
export function portOf(url: URL): number {
  if (url.port) return Number(url.port);
  const port = DEFAULT_PORTS[url.protocol];
  if (port === undefined) {
    throw new MetaError('No default port for this URL scheme');
  }
  return port;
}

/**
 * The values of a registry preset's connection settings, and whether the
 * server reaches each only in a configuration other than its default. No
 * other field is read, so a URL that describes a preset, such as a docs
 * link in an environment variable, is never published as a host it
 * connects to; a host the server reaches on its own is in `endpoints`.
 */
function connectionSettings(
  server: RegistryServer
): Array<{ value: string; alternative: boolean }> {
  const { defaults, alternates } =
    'command' in server
      ? {
          defaults: [...(server.args ?? []), ...(server.endpoints ?? [])],
          alternates: server.alternateEndpoints ?? [],
        }
      : { defaults: [server.url], alternates: [] };
  return [
    ...defaults.map((value) => ({ value, alternative: false })),
    ...alternates.map((value) => ({ value, alternative: true })),
  ];
}

/**
 * The hosts a registry preset connects to, as its connection settings name
 * them: an HTTP preset's `url`, a URL a stdio preset hands the server it
 * starts, as `mcp-remote` takes one in `args`, and the `endpoints` and
 * `alternateEndpoints` that server reaches on its own. A host named both
 * ways is a default one, since the defaults come first.
 */
function presetHosts(
  server: RegistryServer
): Array<{ url: URL; alternative: boolean }> {
  const hosts = new Map<string, { url: URL; alternative: boolean }>();
  for (const { value, alternative } of connectionSettings(server)) {
    if (!URL.canParse(value)) continue;
    const url = new URL(value);
    if (!(url.protocol in DEFAULT_PORTS)) continue;
    const key = `${url.hostname}:${portOf(url)}`;
    if (!hosts.has(key)) hosts.set(key, { url, alternative });
  }
  return [...hosts.values()];
}

/** The rows of `DROID_HOSTS`, in list order. */
export function droidHostEntries(): Array<[DroidHostId, DroidHost]> {
  return Object.entries(DROID_HOSTS) as Array<[DroidHostId, DroidHost]>;
}

/** The text of `droid-hosts.json`. */
export function renderDroidHostsDocument(): string {
  const document: DroidHostsDocument = {
    hosts: droidHostEntries().map(([id, row]) => {
      const url = new URL(row.origin);
      return {
        id,
        host: url.hostname,
        port: portOf(url),
        required: row.required,
        region: row.region ?? null,
        sends: row.sends,
        off: row.off,
      };
    }),
    mcpPresets: REGISTRY_SERVERS.flatMap((server) =>
      presetHosts(server).map(({ url, alternative }) => ({
        id: server.name,
        name: server.displayName,
        host: url.hostname,
        port: portOf(url),
        alternative,
      }))
    ),
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}
