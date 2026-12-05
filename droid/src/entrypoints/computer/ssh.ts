import * as fs from 'fs';
import path from 'path';

import { DEFAULT_REMOTE_USER } from '@factory/common/api/v0/computers';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { ClientType } from '@factory/common/shared';
import {
  connectWithRetry,
  TunnelConnection,
  createWebSocketDaemonClient,
} from '@factory/daemon-sdk';
import { resolveTrustedIdentityFromComputerResponse } from '@factory/daemon-sdk/session';
import { MachineType } from '@factory/droid-sdk-core/protocol/daemon';
import { RelayCloseCode } from '@factory/droid-sdk-core/protocol/shared';
import { FactoryEnv } from '@factory/environment';
import { logException } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { ClientUiSurface, SpanAttribute } from '@factory/logging/tracing';
import { getAuthTokenOrThrow } from '@factory/runtime/auth';
import { getFactoryHome, resolveDroidCommand } from '@factory/runtime/cli';
import { getFlag } from '@factory/runtime/feature-flags';
import { isByomProvider } from '@factory/utils/computers';
import {
  getFactoryDirName,
  getVSCodeRemoteSSHConfig,
} from '@factory/utils/environment';

import { getComputerById } from '@/api/computer';
import '@/api/init';
import {
  formatComputerCommandError,
  getRelayActiveOrganizationId,
  resolveComputerByName,
  resolveConnectableComputer,
} from '@/entrypoints/computer/connection';
import { getRuntimeAuthConfig, getEnv } from '@/environment';
import { getI18n } from '@/i18n';
import { stripWholeProcessSandboxBridgeEnv } from '@/sandbox/env';
import { ensureComputerRunning } from '@/services/computer/ensureComputerRunning';
import { exitWithCode } from '@/utils/exitWithCode';
import { quoteWindowsArg } from '@/utils/windowsShell';

import type { DroidCommand } from '@factory/runtime/cli';

const DEFAULT_SSH_PORT = 22;

const FACTORY_SSH_DIR = path.join(
  getFactoryHome(),
  getFactoryDirName(),
  '.ssh'
);
const FACTORY_SSH_KEY = path.join(FACTORY_SSH_DIR, 'id_ed25519');
const FACTORY_SSH_KEY_PUB = `${FACTORY_SSH_KEY}.pub`;
const FACTORY_SSH_KNOWN_HOSTS = path.join(FACTORY_SSH_DIR, 'known_hosts');

interface SSHOptions {
  debug?: boolean;
  proxy?: boolean;
  port?: string;
}

/**
 * Get or generate a Factory-specific SSH key pair.
 * This key is separate from the user's ~/.ssh keys to avoid conflicts
 * with other services (e.g., GitHub).
 */
function getOrCreateFactorySshKey(): string {
  // Create directory if needed
  if (!fs.existsSync(FACTORY_SSH_DIR)) {
    fs.mkdirSync(FACTORY_SSH_DIR, { recursive: true, mode: 0o700 });
  }

  // Generate key if it doesn't exist
  if (!fs.existsSync(FACTORY_SSH_KEY)) {
    const result = Bun.spawnSync(
      [
        'ssh-keygen',
        '-t',
        'ed25519',
        '-f',
        FACTORY_SSH_KEY,
        '-N',
        '',
        '-C',
        'factory-computer-access',
      ],
      {
        env: stripWholeProcessSandboxBridgeEnv({ ...process.env }),
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );

    if (result.exitCode !== 0) {
      const stderr = result.stderr?.toString() ?? '';
      throw new MetaError('Failed to generate SSH key', { stderr });
    }
  }

  return fs.readFileSync(FACTORY_SSH_KEY_PUB, 'utf-8').trim();
}

/**
 * Proxy mode: Forward stdin/stdout through a relay tunnel via DaemonClient.
 * Used for VS Code Remote-SSH ProxyCommand.
 */
async function runProxyMode(
  computerName: string,
  port: number,
  debug: boolean
): Promise<void> {
  const log = debug
    ? (msg: string) => process.stderr.write(`[ssh-proxy] ${msg}\n`)
    : () => {};
  const status = (msg: string) => process.stderr.write(`${msg}\n`);

  const t = getI18n().t;
  status(t('commands:ssh.fetchingComputerInfo'));
  const computer = await resolveConnectableComputer(computerName);

  log(`Computer: ${computer.name} (${computer.relayClientUrl})`);

  const publicKey = getOrCreateFactorySshKey();

  const isManaged = computer.isManaged;
  const resolvedIdentity = resolveTrustedIdentityFromComputerResponse(
    computer,
    () => getComputerById(computer.id),
    {
      encryptedRelayTransportEnabled: getFlag(
        FactoryFeatureFlags.EncryptedRelayTransport
      ),
    }
  );
  const client = createWebSocketDaemonClient({
    clientSurface: ClientUiSurface.CliExec,
    machineType: MachineType.Computer,
    providerType: computer.providerType,
    getAccessToken: () => getAuthTokenOrThrow(getRuntimeAuthConfig()),
    getActiveOrganizationId: getRelayActiveOrganizationId,
    computerId: computer.id,
    trustedIdentity: resolvedIdentity.trustedIdentity ?? undefined,
    plaintextTransportReason: resolvedIdentity.plaintextTransportReason,
  });

  // connectWithRetry wakes the sandbox (ensureRunning) and retries
  // connect+authenticate until the daemon is ready after cold start.
  const token = await getAuthTokenOrThrow(getRuntimeAuthConfig());
  if (!isManaged) {
    status(t('commands:ssh.connectingToDaemon', { name: computer.name }));
  }
  await connectWithRetry({
    client,
    url: computer.relayClientUrl,
    authParams: { token, caller: ClientType.CLI },
    providerType: computer.providerType,
    ensureRunningAttributes: {
      [SpanAttribute.FACTORY_COMPUTER_ID]: computer.id,
    },
    ensureRunning: isManaged
      ? async () => {
          status(t('commands:ssh.wakingComputer', { name: computer.name }));
          await ensureComputerRunning(computer.id);
          status(t('commands:ssh.connectingToDaemon', { name: computer.name }));
        }
      : undefined,
  });
  try {
    status(t('commands:ssh.installingSshKey'));
    const installResult = await client.installSshKey(publicKey);
    if (!installResult.installed) {
      throw new MetaError('Remote daemon rejected SSH key installation');
    }
  } finally {
    client.disconnect();
  }

  const tunnel = new TunnelConnection({
    // The tunnel URL builder keeps a path prefix and replaces the route.
    relayUrl: computer.relayClientUrl,
    computerId: computer.id,
    port,
    getAccessToken: () => getAuthTokenOrThrow(getRuntimeAuthConfig()),
    getActiveOrganizationId: getRelayActiveOrganizationId,
  });

  status(t('commands:ssh.openingTunnel'));
  await tunnel.connect();
  status(t('commands:ssh.waitingForSshHandshake'));
  log('Starting proxy mode (stdin/stdout <-> tunnel)');

  tunnel.on('data', (data: ArrayBuffer) => {
    process.stdout.write(Buffer.from(data));
  });

  tunnel.on('close', () => {
    log('Tunnel closed');
    void exitWithCode(0);
  });

  tunnel.on('error', (err) => {
    process.stderr.write(
      `${t('commands:ssh.webSocketError', { message: err.message })}\n`
    );
    void exitWithCode(1);
  });

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
  }
  process.stdin.on('data', (chunk: Buffer<ArrayBuffer>) => {
    tunnel.send(chunk);
  });

  process.stdin.on('end', () => {
    log('stdin closed');
    // ssh closed the pipe because the session ended, so the client's stream is
    // complete and the target may be finished cleanly.
    tunnel.close(RelayCloseCode.TunnelStreamEnded);
  });

  return new Promise(() => {});
}

/**
 * Shell mode: Spawn ssh with ProxyCommand pointing back to droid computer ssh --proxy.
 */
function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function prependWindowsPath(env: NodeJS.ProcessEnv, directory: string): void {
  const pathKey =
    Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const currentPath = env[pathKey];
  env[pathKey] = currentPath ? `${directory};${currentPath}` : directory;
}

interface BuildProxyCommandOptions {
  droidCommand: DroidCommand;
  args: string[];
  env: NodeJS.ProcessEnv;
}

function buildProxyCommand({
  droidCommand: { execPath, prefixArgs },
  args,
  env,
}: BuildProxyCommandOptions): string {
  if (process.platform !== 'win32') {
    return [execPath, ...prefixArgs, ...args].map(shellQuote).join(' ');
  }

  // Native Win32 OpenSSH passes ProxyCommand to CreateProcessW; Git for Windows also accepts the bare executable form.
  let proxyExecutable = execPath;
  if (path.win32.isAbsolute(execPath)) {
    prependWindowsPath(env, path.win32.dirname(execPath));
    proxyExecutable = path.win32.basename(execPath);
  }
  return [proxyExecutable, ...prefixArgs.map(quoteWindowsArg), ...args].join(
    ' '
  );
}

function runShellMode(
  computerName: string,
  port: number,
  debug: boolean,
  remoteUser: string,
  hostKeyAlias: string,
  command: string[]
): Promise<number> {
  // Ensure SSH key exists before spawning ssh
  getOrCreateFactorySshKey();

  const sshBin = process.platform === 'win32' ? Bun.which('ssh') : 'ssh';
  if (!sshBin) {
    throw new MetaError('SSH executable not found on PATH');
  }

  const droidCommand = resolveDroidCommand(
    getEnv().env === FactoryEnv.Development
  );
  const proxyArgs = [
    'computer',
    'ssh',
    computerName,
    '--proxy',
    '--port',
    String(port),
    ...(debug ? ['--debug'] : []),
  ];
  const spawnEnv = stripWholeProcessSandboxBridgeEnv({ ...process.env });
  const proxyCmd = buildProxyCommand({
    droidCommand,
    args: proxyArgs,
    env: spawnEnv,
  });

  // Use Factory-specific key (-i) and disable other identity files to avoid conflicts.
  // The ssh target is always `localhost` behind the ProxyCommand tunnel, so host
  // keys are pinned per computer via HostKeyAlias, under the same
  // `factory-{name}` alias and Factory-owned known_hosts file the VS Code
  // Remote-SSH config uses. Keys are recorded on first use (accept-new); a
  // changed key surfaces an SSH error instead of being silently accepted.
  const sshArgs = [
    '-i',
    FACTORY_SSH_KEY,
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    `ProxyCommand=${proxyCmd}`,
    '-o',
    `HostKeyAlias=${hostKeyAlias}`,
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    `UserKnownHostsFile=${FACTORY_SSH_KNOWN_HOSTS}`,
    '-o',
    'LogLevel=ERROR',
    `${remoteUser}@localhost`,
    ...command,
  ];

  if (debug) {
    process.stderr.write(
      `[ssh] Running: ssh ${sshArgs.map(shellQuote).join(' ')}\n`
    );
  }

  const result = Bun.spawnSync([sshBin, ...sshArgs], {
    stdio: ['inherit', 'inherit', 'inherit'],
    env: spawnEnv,
  });

  if (debug) {
    process.stderr.write(`[ssh] Exit code: ${result.exitCode}\n`);
  }

  return Promise.resolve(result.exitCode ?? 0);
}

export async function runSshAction(
  computerName: string,
  options: SSHOptions,
  command: string[] = []
): Promise<void> {
  try {
    const debug = options.debug ?? false;
    const port = parseInt(options.port ?? String(DEFAULT_SSH_PORT), 10);

    if (options.proxy) {
      await runProxyMode(computerName, port, debug);
      // runProxyMode only returns when it failed before establishing a tunnel;
      // a successful proxy keeps the promise pending until tunnel close handlers exit.
      await exitWithCode(1);
      return;
    }

    // Fetch computer to determine remote user for shell mode
    const computer = await resolveComputerByName(computerName);
    if (!computer) {
      const t = getI18n().t;
      throw new MetaError(
        t('commands:ssh.computerNotFound', { name: computerName })
      );
    }
    if (!computer.remoteUser && isByomProvider(computer.providerType)) {
      throw new MetaError(
        'This computer is missing remote user configuration. Please update and restart the daemon on the remote machine to fix this automatically.'
      );
    }
    const remoteUser = computer.remoteUser ?? DEFAULT_REMOTE_USER;

    // Alias built from the canonical computer name so key pinning is stable
    // regardless of whether the user passed the factory- prefixed form.
    const { hostPrefix } = getVSCodeRemoteSSHConfig(getEnv().env);
    const exitCode = await runShellMode(
      computerName,
      port,
      debug,
      remoteUser,
      `${hostPrefix}${computer.name}`,
      command
    );
    await exitWithCode(exitCode);
  } catch (error) {
    logException(error, 'SSH command failed');
    const t = getI18n().t;
    const errorMessage = formatComputerCommandError(error, (message) =>
      t('commands:ssh.connectionFailed', { message })
    );
    process.stderr.write(`${errorMessage}\n`);
    await exitWithCode(1);
  }
}
