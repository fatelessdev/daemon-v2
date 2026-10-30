import { MetaError } from '@factory/logging/errors';

import { AgentCrashSignal, AgentProcessHostKind } from '@/runtime/agent/enums';
import type {
  AgentMemoryUsage,
  AgentProcessHost,
  AgentShutdownHookOptions,
  AgentTerminalStream,
  OwnedProcessLifecycle,
} from '@/runtime/agent/types';

// The process exit path is installed by `exitWithCode` rather than imported:
// the runtime scope is imported nearly everywhere and must not statically pull
// in the shutdown coordinator's graph.
let ownedProcessLifecycle: OwnedProcessLifecycle | undefined;

const pendingShutdownHooks: Array<{
  name: string;
  hook: () => Promise<void>;
  options: AgentShutdownHookOptions;
}> = [];

export function installOwnedProcessLifecycle(
  lifecycle: OwnedProcessLifecycle
): void {
  ownedProcessLifecycle = lifecycle;
  for (const { name, hook, options } of pendingShutdownHooks.splice(0)) {
    lifecycle.registerShutdownHook(name, hook, options);
  }
}

// Resolve the stream on every access: tests and TTY shims replace them.
function processTerminal(
  stream: () => NodeJS.WriteStream
): AgentTerminalStream {
  return {
    get isTTY() {
      return stream().isTTY === true;
    },
    get columns() {
      return stream().columns;
    },
    get rows() {
      return stream().rows;
    },
    write: (chunk) => stream().write(chunk),
  };
}

/**
 * The agent owns its OS process: every capability maps straight onto `process`
 * and the process-wide shutdown coordinator.
 */
class OwnedProcessHost implements AgentProcessHost {
  readonly kind = AgentProcessHostKind.OwnedProcess;

  readonly stdout = processTerminal(() => process.stdout);

  readonly stderr = processTerminal(() => process.stderr);

  get osPid(): number {
    return process.pid;
  }

  get agentPid(): string {
    return String(process.pid);
  }

  get platform(): NodeJS.Platform {
    return process.platform;
  }

  get arch(): NodeJS.Architecture {
    return process.arch;
  }

  get execPath(): string {
    return process.execPath;
  }

  get argv(): readonly string[] {
    return process.argv;
  }

  get execArgv(): readonly string[] {
    return process.execArgv;
  }

  cwd(): string {
    return process.cwd();
  }

  chdir(directory: string): Promise<void> {
    process.chdir(directory);
    return Promise.resolve();
  }

  getEnv(name: string): string | undefined {
    return process.env[name];
  }

  setEnv(name: string, value: string | undefined): void {
    if (value === undefined) {
      // eslint-disable-next-line no-restricted-syntax -- the owned host is the process environment's owner.
      delete process.env[name];
      return;
    }
    // eslint-disable-next-line no-restricted-syntax -- the owned host is the process environment's owner.
    process.env[name] = value;
  }

  env(): NodeJS.ProcessEnv {
    return process.env;
  }

  uptimeMs(): number {
    return process.uptime() * 1000;
  }

  memoryUsage(): AgentMemoryUsage {
    return { ...process.memoryUsage(), sharedWithOtherAgents: false };
  }

  onSignal(signal: NodeJS.Signals, handler: () => void): () => void {
    process.on(signal, handler);
    return () => {
      process.off(signal, handler);
    };
  }

  registerShutdownHook(
    name: string,
    hook: () => Promise<void> | void,
    options: AgentShutdownHookOptions = {}
  ): void {
    const entry = {
      name,
      hook: async () => {
        await hook();
      },
      options,
    };
    if (!ownedProcessLifecycle) {
      pendingShutdownHooks.push(entry);
      return;
    }
    ownedProcessLifecycle.registerShutdownHook(
      entry.name,
      entry.hook,
      entry.options
    );
  }

  publishExitCode(code: number): void {
    if (!ownedProcessLifecycle) {
      throw new MetaError('Owned process lifecycle is not installed', {
        exitCode: code,
      });
    }
    ownedProcessLifecycle.publishExitCode(code);
  }

  async exit(code: number): Promise<void> {
    if (!ownedProcessLifecycle) {
      throw new MetaError('Owned process lifecycle is not installed', {
        exitCode: code,
      });
    }
    await ownedProcessLifecycle.exit(code);
  }

  crash(signal: AgentCrashSignal): void {
    if (signal === AgentCrashSignal.Abort) {
      process.abort();
    }
    process.kill(
      process.pid,
      signal === AgentCrashSignal.SIGTERM ? 'SIGTERM' : 'SIGKILL'
    );
  }
}

let ownedProcessHost: OwnedProcessHost | undefined;

export function getOwnedProcessHost(): AgentProcessHost {
  ownedProcessHost ??= new OwnedProcessHost();
  return ownedProcessHost;
}
