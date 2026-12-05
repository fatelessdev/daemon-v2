import fs from 'node:fs';

import { MetaError } from '@factory/logging/errors';

import { AgentCrashSignal, AgentProcessHostKind } from '@/runtime/agent/enums';
import type {
  AgentMemoryUsage,
  AgentProcessHost,
  AgentShutdownHookOptions,
  AgentTerminalStream,
  ExecLimits,
  OwnedProcessLifecycle,
} from '@/runtime/agent/types';

import type { SessionCheckoutHold } from '@factory/runtime/git';

// Linux ARG_MAX (32 pages): the only argv+envp allowance the kernel guarantees.
const LINUX_MIN_EXEC_ARGUMENT_LIMIT_BYTES = 128 * 1024;
// The kernel caps the stack-derived allowance at _STK_LIM / 4 * 3.
const LINUX_MAX_EXEC_ARGUMENT_LIMIT_BYTES = 6 * 1024 * 1024;

// The process exit path and logger are installed by `exitWithCode` rather than
// imported: the runtime scope is imported nearly everywhere and must not
// statically pull in the shutdown coordinator's or the logger's graph.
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

// Admission reads the result as the host's limit, so a failed discovery is
// recorded rather than folded silently into the floor.
function minimumLinuxExecArgumentLimit(metadata: {
  reason: string;
  cause?: unknown;
}): number {
  ownedProcessLifecycle?.logWarn(
    '[Agent] Using the minimum exec argument allowance; the stack limit could not be read',
    metadata
  );
  return LINUX_MIN_EXEC_ARGUMENT_LIMIT_BYTES;
}

// Linux sizes the argv+envp allowance from the stack rlimit at exec time: a
// quarter of the soft limit, at most 6 MiB, never below ARG_MAX. Read on each
// call; admission is rare and the limit can change under us.
function linuxExecArgumentLimitBytes(): number {
  let limits: string;
  try {
    limits = fs.readFileSync('/proc/self/limits', 'utf8');
  } catch (error) {
    return minimumLinuxExecArgumentLimit({
      reason: 'limits_unreadable',
      cause: error,
    });
  }
  const soft = /^Max stack size\s+(\d+|unlimited)\s/m.exec(limits)?.[1];
  if (soft === undefined) {
    return minimumLinuxExecArgumentLimit({
      reason: 'stack_limit_unrecognized',
    });
  }
  const softStackBytes = soft === 'unlimited' ? Infinity : Number(soft);
  return Math.max(
    LINUX_MIN_EXEC_ARGUMENT_LIMIT_BYTES,
    Math.min(
      Math.floor(softStackBytes / 4),
      LINUX_MAX_EXEC_ARGUMENT_LIMIT_BYTES
    )
  );
}

const DARWIN_EXEC_LIMITS: ExecLimits = {
  // kern.argmax.
  argumentBytes: () => 1024 * 1024,
  // xnu copies each string against what is left of kern.argmax and bounds
  // none by itself.
  entryTooLong: () => false,
};

// Keyed by `process.platform`. Droid ships for no other OS; any other is held
// to macOS's limits.
const EXEC_LIMITS: Partial<Record<NodeJS.Platform, ExecLimits>> = {
  linux: {
    argumentBytes: linuxExecArgumentLimitBytes,
    // MAX_ARG_STRLEN: the largest `KEY=VALUE\0` string execve accepts.
    entryTooLong: (entry) => Buffer.byteLength(entry) + 1 > 128 * 1024,
  },
  darwin: DARWIN_EXEC_LIMITS,
  win32: {
    // The environment block has no aggregate limit, so macOS's allowance
    // serves as a policy cap.
    argumentBytes: DARWIN_EXEC_LIMITS.argumentBytes,
    // The documented per-variable maximum, in UTF-16 units; cmd.exe's 8191
    // limit only makes cmd ignore a longer variable, the spawn still succeeds.
    entryTooLong: (entry) => entry.length > 32767,
  },
};

/**
 * The agent owns its OS process: every capability maps straight onto `process`
 * and the process-wide shutdown coordinator.
 */
class OwnedProcessHost implements AgentProcessHost {
  readonly kind = AgentProcessHostKind.OwnedProcess;

  readonly stdout = processTerminal(() => process.stdout);

  readonly stderr = processTerminal(() => process.stderr);

  private workingDirectoryHold: SessionCheckoutHold | undefined;

  private hostedSessionId: string | undefined;

  // `process.env` is this agent's only store, so taking an export back needs
  // what it displaced there, undefined where the name was unset.
  private sessionExports = new Map<
    string,
    { installed: string; displaced: string | undefined }
  >();

  constructor() {
    // The process works in its directory until it exits, so that is when the
    // hold goes. A process that is killed leaves its claim behind, which a
    // removal drops once the process is gone.
    process.once('exit', () => this.workingDirectoryHold?.release());
  }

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

  async chdir(directory: string, hold: SessionCheckoutHold): Promise<void> {
    try {
      this.moveProcess(directory);
    } catch (error) {
      hold.release();
      throw error;
    }
    this.holdWorkingDirectory(hold);
  }

  /**
   * Moves the OS process without changing the checkout it holds. Only for
   * synchronous work that moves the process back before anything else runs,
   * such as the exit-time walk of the Factory directory; every other move
   * goes through {@link chdir}, which holds the target first.
   */
  moveProcess(directory: string): void {
    process.chdir(directory);
  }

  private holdWorkingDirectory(hold: SessionCheckoutHold): void {
    if (this.hostedSessionId !== undefined) {
      hold.hostSession(this.hostedSessionId);
    }
    this.workingDirectoryHold?.release();
    this.workingDirectoryHold = hold;
  }

  hostSession(sessionId: string | undefined): void {
    this.hostedSessionId = sessionId;
    this.workingDirectoryHold?.hostSession(sessionId);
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

  setSessionExports(exports: ReadonlyMap<string, string>): void {
    for (const [name, { installed, displaced }] of this.sessionExports) {
      if (this.getEnv(name) === installed) this.setEnv(name, displaced);
    }
    this.sessionExports = new Map();
    for (const [name, installed] of exports) {
      this.sessionExports.set(name, {
        installed,
        displaced: this.getEnv(name),
      });
      this.setEnv(name, installed);
    }
  }

  withoutSessionExports(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    if (this.sessionExports.size === 0) return env;
    // A Map, since assigning a variable named `__proto__` on an object would
    // set its prototype.
    const before = new Map(Object.entries(env));
    for (const [name, { installed, displaced }] of this.sessionExports) {
      if (before.get(name) !== installed) continue;
      if (displaced === undefined) before.delete(name);
      else before.set(name, displaced);
    }
    return Object.fromEntries(before);
  }

  execLimits(): ExecLimits {
    return EXEC_LIMITS[process.platform] ?? DARWIN_EXEC_LIMITS;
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

export function getOwnedProcessHost(): OwnedProcessHost {
  ownedProcessHost ??= new OwnedProcessHost();
  return ownedProcessHost;
}
