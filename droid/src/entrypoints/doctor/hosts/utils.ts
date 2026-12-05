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

/** The rows of `DROID_HOSTS`, in list order. */
export function droidHostEntries(): Array<[DroidHostId, DroidHost]> {
  return Object.entries(DROID_HOSTS) as Array<[DroidHostId, DroidHost]>;
}

/**
 * The text of `droid-hosts.json`. MCP registry presets are not listed: the
 * registry grows fast, and a customer allowlists the servers its members add.
 */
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
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}
