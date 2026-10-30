import { DEFAULT_REMOTE_USER } from '@factory/common/api/v0/computers';
import { FactoryEnv } from '@factory/common/environment';

/**
 * Builds the `~/.ssh/config` block for connecting to Factory computers via
 * VS Code Remote SSH. Single source of truth shared by the setup
 * instructions shown in the UI and the block the desktop app auto-writes on
 * startup, so the two can never drift.
 *
 * `%h` expands to the environment-specific host alias used by the `vscode://`
 * deeplinks. Production uses `factory-{computer}` and development uses the
 * disjoint `factorydev-{computer}` namespace, so both managed blocks can
 * coexist without depending on Include order. Host keys are recorded on first
 * use (`accept-new`) in a Factory-owned known_hosts file, so a changed key
 * surfaces an SSH error instead of being silently accepted.
 */
export function getVSCodeRemoteSSHConfig(env: FactoryEnv): {
  cliName: string;
  factoryDirName: string;
  hostPattern: string;
  hostPrefix: string;
  configBlock: string;
} {
  const isDev = env === FactoryEnv.Development;
  const cliName = isDev ? 'droid-dev' : 'droid';
  const factoryDirName = isDev ? '.factory-dev' : '.factory';
  const hostPattern = isDev ? 'factorydev-*' : 'factory-*';
  const hostPrefix = isDev ? 'factorydev-' : 'factory-';

  const configBlock = `Host ${hostPattern}
  ProxyCommand ${cliName} computer ssh %h --proxy
  User ${DEFAULT_REMOTE_USER}
  StrictHostKeyChecking accept-new
  UserKnownHostsFile ~/${factoryDirName}/.ssh/known_hosts
  IdentityFile ~/${factoryDirName}/.ssh/id_ed25519
  IdentitiesOnly yes`;

  return { cliName, factoryDirName, hostPattern, hostPrefix, configBlock };
}
