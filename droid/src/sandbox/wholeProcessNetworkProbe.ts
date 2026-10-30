/**
 * Descendant-network probe for the whole-process sandbox.
 *
 * The child-runtime validation must prove that a denied network target is
 * unreachable not just from the sandboxed process itself but from processes it
 * spawns. Packaged release builds are Bun-compiled, so `process.execPath` is the
 * `droid` binary and does not evaluate `-e <script>` (it launches the TUI). This
 * module instead re-invokes the droid binary through a dedicated entrypoint,
 * signalled by DROID_WHOLE_PROCESS_NET_PROBE_ENV, which works identically in dev
 * (bun + source entry) and in packaged builds.
 */
import { spawn } from 'child_process';

import {
  DROID_WHOLE_PROCESS_NET_PROBE_ENV,
  WHOLE_PROCESS_NET_PROBE_BLOCKED_EXIT,
  WHOLE_PROCESS_NET_PROBE_LEAKED_EXIT,
} from '@/sandbox/constants';
import { stripWholeProcessSandboxBridgeEnv } from '@/sandbox/env';
import type {
  WholeProcessNetworkProbeSpawnCommand,
  WholeProcessNetworkProbeSpec,
} from '@/sandbox/types';

const DIRECT_CONNECT_TIMEOUT_MS = 1_000;
const GRANDCHILD_PROBE_TIMEOUT_MS = 8_000;
const OUTER_PROBE_TIMEOUT_MS = 15_000;

interface ProbeSocket {
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  destroy(): void;
}

interface ProbeNetModule {
  createConnection(options: { host: string; port: number }): ProbeSocket;
}

function isProbeSpec(value: unknown): value is WholeProcessNetworkProbeSpec {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const spec = value as Partial<WholeProcessNetworkProbeSpec>;
  return (
    (spec.mode === 'direct' || spec.mode === 'descendant') &&
    typeof spec.host === 'string' &&
    typeof spec.port === 'number'
  );
}

function buildProbeChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  spec: WholeProcessNetworkProbeSpec
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    // A proxy could otherwise turn a direct-connect denial into an allowed
    // proxied connection and mask a leak, so strip proxy configuration.
    if (key === 'HTTP_PROXY' || key === 'HTTPS_PROXY' || key === 'ALL_PROXY') {
      continue;
    }
    env[key] = value;
  }
  env[DROID_WHOLE_PROCESS_NET_PROBE_ENV] = JSON.stringify(spec);
  return stripWholeProcessSandboxBridgeEnv(env);
}

async function probeConnectExitCode(
  host: string,
  port: number,
  netModule?: ProbeNetModule
): Promise<number> {
  const net =
    netModule ?? ((await import('node:net')) as unknown as ProbeNetModule);
  return new Promise((resolve) => {
    let socket: ProbeSocket;
    try {
      socket = net.createConnection({ host, port });
    } catch {
      resolve(WHOLE_PROCESS_NET_PROBE_BLOCKED_EXIT);
      return;
    }
    const timeout = setTimeout(() => {
      socket.destroy();
      resolve(WHOLE_PROCESS_NET_PROBE_BLOCKED_EXIT);
    }, DIRECT_CONNECT_TIMEOUT_MS);
    socket.once('connect', () => {
      clearTimeout(timeout);
      socket.destroy();
      resolve(WHOLE_PROCESS_NET_PROBE_LEAKED_EXIT);
    });
    socket.once('error', () => {
      clearTimeout(timeout);
      resolve(WHOLE_PROCESS_NET_PROBE_BLOCKED_EXIT);
    });
  });
}

function spawnGrandchildProbe(
  host: string,
  port: number,
  command: WholeProcessNetworkProbeSpawnCommand,
  spawnFn: typeof spawn = spawn
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawnFn(command.execPath, [...command.prefixArgs], {
      stdio: 'ignore',
      env: buildProbeChildEnv(process.env, { mode: 'direct', host, port }),
    });
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(WHOLE_PROCESS_NET_PROBE_BLOCKED_EXIT);
    }, GRANDCHILD_PROBE_TIMEOUT_MS);
    child.once('exit', (code) => {
      clearTimeout(timeout);
      resolve(
        code === WHOLE_PROCESS_NET_PROBE_BLOCKED_EXIT
          ? WHOLE_PROCESS_NET_PROBE_BLOCKED_EXIT
          : WHOLE_PROCESS_NET_PROBE_LEAKED_EXIT
      );
    });
    child.once('error', () => {
      clearTimeout(timeout);
      resolve(WHOLE_PROCESS_NET_PROBE_LEAKED_EXIT);
    });
  });
}

/**
 * Entrypoint invoked when DROID_WHOLE_PROCESS_NET_PROBE_ENV is set. Attempts the
 * denied connection from this process and, in 'descendant' mode, from a spawned
 * grandchild. Returns the exit code the caller should exit with (see the
 * exit-code contract above). Never boots the CLI.
 */
export async function runWholeProcessNetworkProbeEntrypoint(
  specJson: string,
  netModule?: ProbeNetModule,
  spawnFn: typeof spawn = spawn
): Promise<number> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(specJson);
  } catch {
    return 1;
  }
  if (!isProbeSpec(parsed)) {
    return 1;
  }
  const spec = parsed;

  const directResult = await probeConnectExitCode(
    spec.host,
    spec.port,
    netModule
  );
  if (directResult === WHOLE_PROCESS_NET_PROBE_LEAKED_EXIT) {
    return WHOLE_PROCESS_NET_PROBE_LEAKED_EXIT;
  }
  if (spec.mode === 'direct') {
    return WHOLE_PROCESS_NET_PROBE_BLOCKED_EXIT;
  }
  if (!spec.spawn) {
    return 1;
  }
  return spawnGrandchildProbe(spec.host, spec.port, spec.spawn, spawnFn);
}

/**
 * Spawns the outer descendant probe (a droid child running the entrypoint above)
 * and resolves true only when it exits 0 (the target was blocked). Any timeout,
 * spawn error, or non-zero exit fails closed.
 */
export function spawnWholeProcessNetworkProbeChild(
  spec: WholeProcessNetworkProbeSpec,
  spawnFn: typeof spawn = spawn,
  timeoutMs: number = OUTER_PROBE_TIMEOUT_MS
): Promise<boolean> {
  const command = spec.spawn;
  if (!command) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const child = spawnFn(command.execPath, [...command.prefixArgs], {
      stdio: 'ignore',
      env: buildProbeChildEnv(process.env, spec),
    });
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(false);
    }, timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timeout);
      resolve(code === WHOLE_PROCESS_NET_PROBE_BLOCKED_EXIT);
    });
    child.once('error', () => {
      clearTimeout(timeout);
      resolve(false);
    });
  });
}
