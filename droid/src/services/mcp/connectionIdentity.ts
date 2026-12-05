import _ from 'lodash';

import { McpCredentialMode } from '@/services/mcp/credentials/enums';
import type { McpConnectionIdentity } from '@/services/mcp/types';

import type { McpServerConfig } from '@factory/common/settings';

type McpServerConfigKey = McpServerConfig extends infer Config
  ? Config extends unknown
    ? keyof Config
    : never
  : never;

/**
 * Whether each config field decides the connection. A change to a field that
 * does not, such as a tool list or a timeout, keeps the connection and its
 * credentials. A field added to the schema does not compile until it is
 * classified here.
 */
const DECIDES_CONNECTION = {
  type: true,
  command: true,
  args: true,
  env: true,
  url: true,
  headers: true,
  oauth: true,
  // The paths the variables in `env` and `headers` resolve to.
  plugin: true,
  disabled: false,
  enabledTools: false,
  disabledTools: false,
  timeout: false,
  connectTimeout: false,
} as const satisfies Record<McpServerConfigKey, boolean>;

type ServingKey = {
  [Key in McpServerConfigKey]: (typeof DECIDES_CONNECTION)[Key] extends false
    ? Key
    : never;
}[McpServerConfigKey];

function isServingKey(key: string): key is ServingKey {
  return Object.entries(DECIDES_CONNECTION).some(
    ([field, decides]) => field === key && !decides
  );
}

const SERVING_KEYS = Object.keys(DECIDES_CONNECTION).filter(isServingKey);

/**
 * The identity of a connection built from `config` under `mode`. Identities
 * are compared whole, so a field added to one takes part in deciding whether
 * a connection is replaced.
 */
export function connectionIdentityOf(
  config: McpServerConfig,
  mode: McpCredentialMode | undefined
): McpConnectionIdentity {
  // A clone, so a later edit of the settings object cannot change an
  // identity already recorded.
  const connection = structuredClone(config);
  for (const key of SERVING_KEYS) {
    delete connection[key];
  }
  return { config: connection, mode: mode ?? McpCredentialMode.Device };
}

/** The identity of each of `servers` under its mode in `modes`. */
export function connectionIdentitiesOf(
  servers: Record<string, McpServerConfig>,
  modes: Record<string, McpCredentialMode>
): Record<string, McpConnectionIdentity> {
  return Object.fromEntries(
    Object.entries(servers).map(([name, config]) => [
      name,
      connectionIdentityOf(config, modes[name]),
    ])
  );
}

/**
 * Whether two server configs are equal. The hub keeps a stored config while
 * this holds and identities compare the same way, so the hub and the service
 * agree on which configs are the same whatever prototypes each copy has.
 */
export function isSameMcpServerConfig(
  a: McpServerConfig | undefined,
  b: McpServerConfig | undefined
): boolean {
  return _.isEqual(a, b);
}

/**
 * Whether a reload keeps the running connection of the user server `name`:
 * the server is still configured, with the same config, and the hub still
 * holds the identity object the connection was built under.
 */
export function keepsUserConnection(
  name: string,
  running: { config: McpServerConfig; identity?: McpConnectionIdentity },
  configs: Readonly<Record<string, McpServerConfig>>,
  identities: Readonly<Record<string, McpConnectionIdentity>>
): boolean {
  return (
    Object.hasOwn(configs, name) &&
    isSameMcpServerConfig(running.config, configs[name]) &&
    running.identity === identities[name]
  );
}
/** Whether two identities describe the same connection. */
export function isSameConnectionIdentity(
  a: McpConnectionIdentity,
  b: McpConnectionIdentity
): boolean {
  return _.isEqual(a, b);
}
