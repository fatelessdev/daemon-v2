import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'path';

import { MetaError } from '@factory/logging/errors';

import { AgentEnvironmentRejection } from '@/runtime/agent/enums';
import { AgentRuntimeScopeDisposedError } from '@/runtime/agent/errors';
import { InProcessHost } from '@/runtime/agent/InProcessHost';
import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';
import type {
  AgentProcessHost,
  AgentRuntimeIdentityOptions,
  AgentRuntimeScopeOptions,
  AgentRuntimeTelemetryContext,
  AgentServiceDescriptor,
  AgentServiceKey,
  ScopedServiceEntry,
} from '@/runtime/agent/types';

import type { DroidAgentDaemonConnection } from '@factory/daemon-core/same-process';

function resolveRuntimeSettingsPathForScope(
  cwd: string,
  runtimeSettingsPath: string | undefined
): string | undefined {
  if (
    !runtimeSettingsPath ||
    path.isAbsolute(runtimeSettingsPath) ||
    runtimeSettingsPath.startsWith('~')
  ) {
    return runtimeSettingsPath;
  }
  return path.resolve(cwd, runtimeSettingsPath);
}

/**
 * Stable key for the runtime a scope resolves its settings over. Two scopes
 * with equal identities build identical settings managers, MCP configuration
 * and sandbox admission, so one can stand in for the other.
 */
export function agentRuntimeIdentity(
  options: AgentRuntimeIdentityOptions
): string {
  const cwd = path.resolve(options.cwd);
  return JSON.stringify([
    cwd,
    resolveRuntimeSettingsPathForScope(cwd, options.runtimeSettingsPath) ??
      null,
    options.runtimeSettingsAuthority?.source ?? null,
    options.runtimeSettingsAuthority?.sha256 ?? null,
    options.useSharedIdeContext ?? false,
  ]);
}

// Windows env names are case-insensitive and spawn keeps one spelling per
// variable, so every spelling of a name is the same variable there.
const envIdentity = (name: string): string =>
  process.platform === 'win32' ? name.toUpperCase() : name;

/** One layer's override of a variable: its newest spelling and value. */
type EnvOverride = readonly [name: string, value: string | undefined];

/**
 * Assigns `name` in `env` (unset for undefined) as the platform does: the
 * assignment replaces every spelling of the variable and goes last.
 */
export function assignEnvironmentVariable(
  env: Map<string, string | undefined>,
  name: string,
  value: string | undefined
): void {
  for (const key of env.keys()) {
    if (envIdentity(key) === envIdentity(name)) env.delete(key);
  }
  if (value !== undefined) env.set(name, value);
}

/** `env` with `changes` assigned (unset for undefined) as the platform does. */
export function withEnvironmentVariables(
  env: NodeJS.ProcessEnv,
  changes: Iterable<EnvOverride>
): NodeJS.ProcessEnv {
  const merged = new Map(Object.entries(env));
  for (const [name, value] of changes) {
    assignEnvironmentVariable(merged, name, value);
  }
  return Object.fromEntries(merged);
}

export class AgentRuntimeScope {
  private static readonly storage = new AsyncLocalStorage<AgentRuntimeScope>();

  private readonly services = new Map<AgentServiceKey, ScopedServiceEntry>();

  // By envIdentity; an `undefined` value unsets a variable the host defines.
  private readonly environmentOverrides = new Map<string, EnvOverride>();

  private readonly orgEnvironmentOverrides = new Map<string, EnvOverride>();

  // What the session exports, a layer over both: replacing it shows what
  // they hold now. An assignment since takes its name out of the layer.
  private sessionExports = new Map<string, EnvOverride>();

  private workingDirectoryGeneration = 0;

  private currentWorkingDirectory: string;

  readonly runtimeSettingsPath: string | undefined;

  readonly runtimeSettingsAuthority: AgentRuntimeScopeOptions['runtimeSettingsAuthority'];

  readonly useSharedIdeContext: boolean;

  /**
   * Whether the agent's launch requires its organization's policy before
   * any of its session's work. A runtime built ahead of its session is told
   * by the launch that claims it, before the bind.
   */
  requireOrgPolicy: boolean;

  private boundDaemonConnection: DroidAgentDaemonConnection | undefined;

  private daemonConnectionPending: boolean;

  private daemonConnectionListeners: Array<() => void> = [];

  readonly telemetryContext: AgentRuntimeTelemetryContext = {};

  readonly processHost: InProcessHost = new InProcessHost(this);

  private currentSessionId: string | undefined;

  private disposed = false;

  private disposing = false;

  private disposalPromise: Promise<void> | undefined;

  static run<T>(scope: AgentRuntimeScope, callback: () => T): T {
    return AgentRuntimeScope.storage.run(scope, callback);
  }

  static runOutside<T>(callback: () => T): T {
    return AgentRuntimeScope.storage.exit(callback);
  }

  static getCurrent(): AgentRuntimeScope | undefined {
    return AgentRuntimeScope.storage.getStore();
  }

  constructor(options: AgentRuntimeScopeOptions) {
    this.currentWorkingDirectory = path.resolve(options.cwd);
    this.runtimeSettingsAuthority = options.runtimeSettingsAuthority
      ? { ...options.runtimeSettingsAuthority }
      : undefined;
    this.runtimeSettingsPath = resolveRuntimeSettingsPathForScope(
      this.currentWorkingDirectory,
      options.runtimeSettingsPath
    );
    this.useSharedIdeContext = options.useSharedIdeContext ?? false;
    this.requireOrgPolicy = options.requireOrgPolicy ?? false;
    this.daemonConnectionPending = options.daemonConnection === 'pending';
    this.boundDaemonConnection =
      options.daemonConnection === 'pending'
        ? undefined
        : options.daemonConnection;
    // The daemon mints the hosted session id before the agent boots, and
    // per-session startup (MCP servers, catalogs) runs in this scope before
    // the session service creates or loads that session. Carrying the identity
    // from birth keeps that early work attributed to its session.
    this.currentSessionId = this.boundDaemonConnection?.sourceSessionId;
    for (const [name, value] of Object.entries(options.environment ?? {})) {
      this.setEnvironmentVariable(name, value);
    }
  }

  get cwd(): string {
    return this.currentWorkingDirectory;
  }

  get sessionId(): string | undefined {
    return this.currentSessionId;
  }

  get daemonConnection(): DroidAgentDaemonConnection | undefined {
    return this.boundDaemonConnection;
  }

  /** Built ahead of its session: the daemon link has not been bound yet. */
  get awaitsDaemonConnection(): boolean {
    return this.daemonConnectionPending;
  }

  /**
   * Attribute a runtime built ahead of its session to the session that
   * claimed it. Runs every callback deferred by `whenDaemonConnectionBound`
   * inside this scope, synchronously, so session-attributed startup is under
   * way before the claimer observes the bound scope.
   */
  bindDaemonConnection(connection: DroidAgentDaemonConnection): void {
    if (!this.daemonConnectionPending) {
      throw new MetaError(
        'Agent runtime scope does not accept a late daemon connection'
      );
    }
    this.assertActive();
    this.daemonConnectionPending = false;
    this.boundDaemonConnection = connection;
    this.currentSessionId = connection.sourceSessionId;
    const listeners = this.daemonConnectionListeners;
    this.daemonConnectionListeners = [];
    for (const listener of listeners) {
      AgentRuntimeScope.run(this, listener);
    }
  }

  /**
   * Run work that reads the daemon link or the session it identifies. Runs
   * immediately unless the scope still awaits its connection, in which case
   * it runs at bind time. A scope disposed while pending drops it.
   */
  whenDaemonConnectionBound(callback: () => void): void {
    if (this.daemonConnectionPending) {
      this.daemonConnectionListeners.push(callback);
      return;
    }
    AgentRuntimeScope.run(this, callback);
  }

  /** Accepting new work: false from the moment disposal starts. */
  get isActive(): boolean {
    return !this.disposed && !this.disposing;
  }

  captureWorkingDirectoryGeneration(): () => boolean {
    const generation = this.workingDirectoryGeneration;
    return () =>
      this.isActive && generation === this.workingDirectoryGeneration;
  }

  setOrgEnvironmentVariable(name: string, value: string | undefined): void {
    this.assertActive();
    const key = envIdentity(name);
    if (value === undefined) this.orgEnvironmentOverrides.delete(key);
    else this.orgEnvironmentOverrides.set(key, [name, value]);
  }

  setSessionId(sessionId: string | null): void {
    this.currentSessionId = sessionId ?? undefined;
  }

  setEnvironmentVariable(name: string, value: string | undefined): void {
    this.assertActive();
    const key = envIdentity(name);
    this.environmentOverrides.set(key, [name, value]);
    this.sessionExports.delete(key);
  }

  setSessionExports(exports: ReadonlyMap<string, string>): void {
    this.assertActive();
    this.sessionExports = new Map(
      [...exports].map(([name, value]) => [envIdentity(name), [name, value]])
    );
  }

  applyEnvironmentOverrides(
    env: NodeJS.ProcessEnv,
    { sessionExports = true } = {}
  ): NodeJS.ProcessEnv {
    const overrides = [
      ...this.orgEnvironmentOverrides.values(),
      ...this.environmentOverrides.values(),
      ...(sessionExports ? this.sessionExports.values() : []),
    ];
    return overrides.length === 0
      ? env
      : withEnvironmentVariables(env, overrides);
  }

  getEnvironmentVariable(name: string): string | undefined {
    const key = envIdentity(name);
    const override =
      this.sessionExports.get(key) ??
      this.environmentOverrides.get(key) ??
      this.orgEnvironmentOverrides.get(key);
    return override ? override[1] : process.env[name];
  }

  /** The service if this scope already created it; never creates one. */
  findService<T>(descriptor: AgentServiceDescriptor<T>): T | undefined {
    const existing = this.services.get(descriptor);
    return existing && descriptor.getValue(existing);
  }

  getService<T>(descriptor: AgentServiceDescriptor<T>): T {
    const existing = this.services.get(descriptor);
    if (existing) {
      return descriptor.getValue(existing);
    }
    this.assertActive();

    const entry = descriptor.createEntry();
    this.services.set(descriptor, entry);
    return descriptor.getValue(entry);
  }

  setWorkingDirectory(cwd: string): Promise<void> {
    this.assertActive();
    const resolved = path.resolve(cwd);
    if (resolved === this.currentWorkingDirectory) {
      return Promise.resolve();
    }

    this.currentWorkingDirectory = resolved;
    this.workingDirectoryGeneration += 1;
    return this.disposeServices('cwd');
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (!this.disposalPromise) {
      // Service dispose callbacks run synchronously inside the IIFE below,
      // before `disposalPromise` is assigned, so they must already see the
      // scope as inactive.
      this.disposing = true;
      this.daemonConnectionListeners = [];
      this.disposalPromise = (async () => {
        try {
          const hookFailure = this.processHost.hasShutdownHooks
            ? await AgentRuntimeScope.run(this, () =>
                this.processHost.runShutdownHooks()
              ).then(
                () => undefined,
                (error: unknown) => error
              )
            : undefined;
          await this.disposeServices();
          if (hookFailure) throw hookFailure;
        } finally {
          this.processHost.releaseWorkingDirectory();
          this.disposed = true;
        }
      })();
    }
    await this.disposalPromise;
  }

  /**
   * Agent-lifecycle services settle their last work (queued session writes,
   * their cloud syncs) through the cwd-lifecycle authorities (settings), so
   * a full disposal retires the agent level first and keeps the cwd level
   * resolvable until it has.
   */
  private async disposeServices(
    lifecycle?: ScopedServiceEntry['lifecycle']
  ): Promise<void> {
    const phases: ScopedServiceEntry['lifecycle'][] = lifecycle
      ? [lifecycle]
      : ['agent', 'cwd'];
    const failures: unknown[] = [];
    for (const phase of phases) {
      const disposals: Promise<void>[] = [];
      for (const [key, service] of this.services) {
        if (service.lifecycle !== phase) {
          continue;
        }
        this.services.delete(key);
        disposals.push(AgentRuntimeScope.run(this, () => service.dispose()));
      }
      const results = await Promise.allSettled(disposals);
      failures.push(
        ...results.flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : []
        )
      );
    }
    if (failures.length > 0) {
      throw new MetaError('Failed to dispose agent runtime services', {
        cause: new AggregateError(failures),
      });
    }
  }

  private assertActive(): void {
    if (this.disposed || this.disposing) {
      throw new AgentRuntimeScopeDisposedError(this);
    }
  }
}

export async function runWithAgentRuntimeScope<T>(
  scope: AgentRuntimeScope,
  callback: () => Promise<T>
): Promise<T> {
  return await AgentRuntimeScope.run(scope, callback);
}

export function runInAgentRuntimeScope<T>(
  scope: AgentRuntimeScope,
  callback: () => T
): T {
  return AgentRuntimeScope.run(scope, callback);
}

export function runOutsideAgentRuntimeScope<T>(callback: () => T): T {
  return AgentRuntimeScope.runOutside(callback);
}

export function getAgentRuntimeScope(): AgentRuntimeScope | undefined {
  return AgentRuntimeScope.getCurrent();
}

/**
 * Pins the agent running in the current async context. The returned check
 * turns false once that agent's scope starts disposing; work outside any agent
 * scope belongs to the process owner and stays live until the process exits.
 */
export function captureAgentLiveness(): () => boolean {
  const scope = getAgentRuntimeScope();
  return () => scope?.isActive ?? true;
}

/**
 * For process-level uncaught error handlers: fails only the in-process agent
 * whose async context raised the error, or whose disposed scope the error
 * names (Bun drops the async context for unhandled rejections). Returns false
 * when the error cannot be attributed to one, and the host must handle it as
 * before.
 */
export function failCurrentInProcessAgent(error?: unknown): boolean {
  const scope =
    getAgentRuntimeScope() ??
    (error instanceof AgentRuntimeScopeDisposedError ? error.scope : undefined);
  return scope?.processHost.terminateAfterUncaughtError() ?? false;
}

export function bindAgentRuntimeScope<TArgs extends unknown[], TResult>(
  callback: (...args: TArgs) => TResult
): (...args: TArgs) => TResult {
  const scope = getAgentRuntimeScope();
  if (!scope) {
    // Pin "no scope" too; otherwise the callback adopts whatever scope the
    // invoker happens to be running in, which may already be disposed.
    return (...args) => runOutsideAgentRuntimeScope(() => callback(...args));
  }
  return (...args) => runInAgentRuntimeScope(scope, () => callback(...args));
}

/**
 * The process capabilities of the agent running in the current async context.
 * Code without a runtime scope is the process owner's own agent.
 */
export function getAgentProcessHost(): AgentProcessHost {
  return getAgentRuntimeScope()?.processHost ?? getOwnedProcessHost();
}

export function getAgentWorkingDirectory(): string {
  return getAgentProcessHost().cwd();
}

export function applyAgentEnvironmentOverrides(
  env: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  return getAgentRuntimeScope()?.applyEnvironmentOverrides(env) ?? env;
}

export function getAgentEnvironmentVariable(name: string): string | undefined {
  return getAgentProcessHost().getEnv(name);
}

export function setAgentEnvironmentVariable(
  name: string,
  value: string | undefined
): void {
  getAgentProcessHost().setEnv(name, value);
}

/** What exec charges: each `KEY=VALUE\0` string plus its envp pointer. */
function environmentBytes(env: NodeJS.ProcessEnv): number {
  let bytes = 0;
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) bytes += Buffer.byteLength(`${name}=${value}`) + 9;
  }
  return bytes;
}

/** The entries of `changes` the host admits, and why it refuses the rest. */
function admitEnvironmentVariables(
  host: AgentProcessHost,
  changes: ReadonlyMap<string, string>
): {
  admitted: ReadonlyMap<string, string>;
  rejected: ReadonlyMap<string, AgentEnvironmentRejection>;
} {
  const limits = host.execLimits();
  const rejected = new Map<string, AgentEnvironmentRejection>();
  const admitted = new Map<string, string>();
  for (const [name, value] of changes) {
    const entry = `${name}=${value}`;
    if (entry.includes('\0')) {
      rejected.set(name, AgentEnvironmentRejection.Nul);
    } else if (limits.entryTooLong(entry)) {
      rejected.set(name, AgentEnvironmentRejection.EntrySize);
    } else {
      admitted.set(name, value);
    }
  }
  const current = host.env();
  const prospectiveBytes = environmentBytes(
    withEnvironmentVariables(current, admitted)
  );
  // Half the allowance is argv's; a batch that does not grow the environment
  // passes, so an inherited oversize environment never blocks replacements.
  if (
    prospectiveBytes > limits.argumentBytes() / 2 &&
    prospectiveBytes > environmentBytes(current)
  ) {
    for (const name of admitted.keys()) {
      rejected.set(name, AgentEnvironmentRejection.EnvironmentSize);
    }
    admitted.clear();
  }
  return { admitted, rejected };
}

/**
 * Admits a batch of assignments from outside the process (a hook's exports)
 * against the host's exec limits before installing them, where the singular
 * `setAgentEnvironmentVariable` installs the process owner's own values
 * unconditionally. Application is partial: an entry a child could never be
 * spawned with (a NUL, or one past the host's per-entry limit) is refused
 * alone and its valid siblings are installed; a batch that would grow the
 * environment past its share of the exec argument allowance is refused whole,
 * and nothing from it is installed. The returned map holds only the refused
 * names with their reasons (an empty map means every entry was installed),
 * not the resulting environment. Unsets are not admissions: use the singular
 * setter with `undefined`.
 */
export function setAgentEnvironmentVariables(
  changes: ReadonlyMap<string, string>
): ReadonlyMap<string, AgentEnvironmentRejection> {
  const host = getAgentProcessHost();
  const { admitted, rejected } = admitEnvironmentVariables(host, changes);
  for (const [name, value] of admitted) host.setEnv(name, value);
  return rejected;
}

/**
 * Replaces what the agent's session exports into its environment, admitted
 * as {@link setAgentEnvironmentVariables} admits a batch. The exports it
 * replaces are taken back first, so a name the session no longer exports
 * holds what the agent's other variables give it now, and a
 * self-referencing export never builds on its own last value. A name
 * something else has assigned since is no longer the session's and is left
 * as it is.
 */
export function setAgentSessionExports(
  exports: ReadonlyMap<string, string>
): ReadonlyMap<string, AgentEnvironmentRejection> {
  const host = getAgentProcessHost();
  host.setSessionExports(new Map());
  const { admitted, rejected } = admitEnvironmentVariables(host, exports);
  host.setSessionExports(admitted);
  return rejected;
}

/**
 * The agent's environment over `env`, the process's, as it stood before any
 * session's exports: the process owner's, which `env` holds for every agent
 * in the process, are taken back and the agent's own are left out. A shell
 * that sources the session's parts starts from it, so each part applies
 * there once, and only while its side's hooks run.
 */
export function withoutAgentSessionExports(
  env: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  return getAgentProcessHost().withoutSessionExports(env);
}

export function getAgentScopedService<T>(
  descriptor: AgentServiceDescriptor<T>
): T | undefined {
  return getAgentRuntimeScope()?.getService(descriptor);
}
