import { randomUUID } from 'node:crypto';

import { MetaError } from '@factory/logging/errors';

import {
  type AgentCrashSignal,
  AgentProcessHostKind,
} from '@/runtime/agent/enums';
import type {
  AgentMemoryUsage,
  AgentProcessHost,
  AgentShutdownHookOptions,
  AgentTerminalStream,
  InProcessAgentLifecycle,
  InProcessAgentState,
} from '@/runtime/agent/types';

interface AgentShutdownHookEntry {
  readonly hook: () => Promise<void> | void;
  readonly priority: number;
  readonly timeoutMs: number | undefined;
  readonly order: number;
}

const DEFAULT_AGENT_SHUTDOWN_HOOK_PRIORITY = 50;

async function runHookWithinTimeout(
  entry: AgentShutdownHookEntry
): Promise<void> {
  const run = Promise.resolve().then(() => entry.hook());
  if (entry.timeoutMs === undefined) {
    await run;
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutMs = entry.timeoutMs;
  try {
    await Promise.race([
      run,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new MetaError('Agent shutdown hook timed out', {
                timeout: timeoutMs,
              })
            ),
          timeoutMs
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const detachedTerminal: AgentTerminalStream = Object.freeze({
  isTTY: false,
  columns: undefined,
  rows: undefined,
  write: () => true,
});

export class InProcessHost implements AgentProcessHost {
  readonly kind = AgentProcessHostKind.InProcess;

  readonly agentId = randomUUID().slice(0, 8);

  readonly osPid = process.pid;

  readonly agentPid = `${process.pid}-${this.agentId}`;

  readonly platform = process.platform;

  readonly arch = process.arch;

  readonly execPath = process.execPath;

  readonly argv: readonly string[] = Object.freeze(process.argv.slice(0, 2));

  readonly execArgv: readonly string[] = Object.freeze([...process.execArgv]);

  readonly stdout = detachedTerminal;

  readonly stderr = detachedTerminal;

  private readonly startedAt = performance.now();

  private readonly shutdownHooks = new Map<string, AgentShutdownHookEntry>();

  private nextHookOrder = 0;

  private lifecycle: InProcessAgentLifecycle | undefined;

  private readonly state: InProcessAgentState;

  constructor(state: InProcessAgentState) {
    this.state = state;
  }

  bindLifecycle(lifecycle: InProcessAgentLifecycle): void {
    if (this.lifecycle) {
      throw new MetaError('In-process agent lifecycle is already bound');
    }
    this.lifecycle = lifecycle;
  }

  cwd(): string {
    return this.state.cwd;
  }

  chdir(directory: string): Promise<void> {
    return this.state.setWorkingDirectory(directory);
  }

  getEnv(name: string): string | undefined {
    return this.state.getEnvironmentVariable(name);
  }

  setEnv(name: string, value: string | undefined): void {
    this.state.setEnvironmentVariable(name, value);
  }

  env(): NodeJS.ProcessEnv {
    return this.state.applyEnvironmentOverrides(process.env);
  }

  uptimeMs(): number {
    return performance.now() - this.startedAt;
  }

  memoryUsage(): AgentMemoryUsage {
    return { ...process.memoryUsage(), sharedWithOtherAgents: true };
  }

  onSignal(_signal: NodeJS.Signals, _handler: () => void): () => void {
    return () => {};
  }

  registerShutdownHook(
    name: string,
    hook: () => Promise<void> | void,
    options: AgentShutdownHookOptions = {}
  ): void {
    const existing = this.shutdownHooks.get(name);
    this.shutdownHooks.set(name, {
      hook,
      priority: options.priority ?? DEFAULT_AGENT_SHUTDOWN_HOOK_PRIORITY,
      timeoutMs: options.timeoutMs,
      order: existing?.order ?? this.nextHookOrder++,
    });
  }

  get hasShutdownHooks(): boolean {
    return this.shutdownHooks.size > 0;
  }

  /**
   * Runs this agent's shutdown hooks once, lowest priority first. A failing
   * hook does not stop the rest; failures are reported together at the end.
   */
  async runShutdownHooks(): Promise<void> {
    const entries = [...this.shutdownHooks.entries()].sort(
      ([, a], [, b]) => a.priority - b.priority || a.order - b.order
    );
    this.shutdownHooks.clear();
    const failures: unknown[] = [];
    for (const [, entry] of entries) {
      try {
        await runHookWithinTimeout(entry);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new MetaError('Agent shutdown hooks failed', {
        cause: new AggregateError(failures),
      });
    }
  }

  publishExitCode(): void {
    // The hosting process's outcome is not this agent's to declare.
  }

  exit(code: number): Promise<void> {
    return this.requireLifecycle().exit(code);
  }

  crash(signal: AgentCrashSignal): void {
    this.requireLifecycle().crash(signal);
  }

  /**
   * Ends this agent the way a process host's child ends after an uncaught
   * error (exit code 1), leaving sibling agents running. Returns false when no
   * host lifecycle is bound, so the caller must treat the error as host-wide.
   */
  terminateAfterUncaughtError(): boolean {
    if (!this.lifecycle) return false;
    void this.lifecycle.exit(1);
    return true;
  }

  private requireLifecycle(): InProcessAgentLifecycle {
    if (!this.lifecycle) {
      // Falling back to the real process here would take every sibling agent
      // down with this one.
      throw new MetaError('In-process agent has no host lifecycle bound');
    }
    return this.lifecycle;
  }
}
