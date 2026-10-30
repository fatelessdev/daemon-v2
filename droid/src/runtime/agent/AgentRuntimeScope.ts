import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'path';

import { MetaError } from '@factory/logging/errors';

import { AgentRuntimeScopeDisposedError } from '@/runtime/agent/errors';
import { InProcessHost } from '@/runtime/agent/InProcessHost';
import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';
import type {
  AgentProcessHost,
  AgentRuntimeScopeOptions,
  AgentRuntimeTelemetryContext,
  AgentServiceDescriptor,
  AgentServiceKey,
  ScopedServiceEntry,
} from '@/runtime/agent/types';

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

export class AgentRuntimeScope {
  private static readonly storage = new AsyncLocalStorage<AgentRuntimeScope>();

  private readonly services = new Map<AgentServiceKey, ScopedServiceEntry>();

  // An `undefined` value unsets a variable the host process defines.
  private readonly environmentOverrides = new Map<string, string | undefined>();

  private readonly orgEnvironmentOverrides = new Map<string, string>();

  private workingDirectoryGeneration = 0;

  private currentWorkingDirectory: string;

  readonly runtimeSettingsPath: string | undefined;

  readonly runtimeSettingsAuthority: AgentRuntimeScopeOptions['runtimeSettingsAuthority'];

  readonly useSharedIdeContext: boolean;

  readonly daemonConnection: AgentRuntimeScopeOptions['daemonConnection'];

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
    this.daemonConnection = options.daemonConnection;
    // The daemon mints the hosted session id before the agent boots, and
    // per-session startup (MCP servers, catalogs) runs in this scope before
    // the session service creates or loads that session. Carrying the identity
    // from birth keeps that early work attributed to its session.
    this.currentSessionId = options.daemonConnection?.sourceSessionId;
    for (const [name, value] of Object.entries(options.environment ?? {})) {
      this.environmentOverrides.set(name, value);
    }
  }

  get cwd(): string {
    return this.currentWorkingDirectory;
  }

  get sessionId(): string | undefined {
    return this.currentSessionId;
  }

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
    if (value === undefined) this.orgEnvironmentOverrides.delete(name);
    else this.orgEnvironmentOverrides.set(name, value);
  }

  setSessionId(sessionId: string | null): void {
    this.currentSessionId = sessionId ?? undefined;
  }

  setEnvironmentVariable(name: string, value: string | undefined): void {
    this.assertActive();
    this.environmentOverrides.set(name, value);
  }

  applyEnvironmentOverrides(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    if (
      this.environmentOverrides.size === 0 &&
      this.orgEnvironmentOverrides.size === 0
    ) {
      return env;
    }
    const merged: NodeJS.ProcessEnv = {
      ...env,
      ...Object.fromEntries(this.orgEnvironmentOverrides),
    };
    for (const [name, value] of this.environmentOverrides) {
      if (value === undefined) delete merged[name];
      else merged[name] = value;
    }
    return merged;
  }

  getEnvironmentVariable(name: string): string | undefined {
    return this.environmentOverrides.has(name)
      ? this.environmentOverrides.get(name)
      : this.orgEnvironmentOverrides.has(name)
        ? this.orgEnvironmentOverrides.get(name)
        : process.env[name];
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

  async setWorkingDirectory(cwd: string): Promise<void> {
    this.assertActive();
    const resolved = path.resolve(cwd);
    if (resolved === this.currentWorkingDirectory) {
      return;
    }

    this.currentWorkingDirectory = resolved;
    this.workingDirectoryGeneration += 1;
    await this.disposeServices('cwd');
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
          this.disposed = true;
        }
      })();
    }
    await this.disposalPromise;
  }

  private async disposeServices(
    lifecycle?: ScopedServiceEntry['lifecycle']
  ): Promise<void> {
    const disposals: Promise<void>[] = [];
    for (const [key, service] of this.services) {
      if (lifecycle && service.lifecycle !== lifecycle) {
        continue;
      }
      this.services.delete(key);
      disposals.push(AgentRuntimeScope.run(this, () => service.dispose()));
    }
    const results = await Promise.allSettled(disposals);
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : []
    );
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

export async function setAgentWorkingDirectory(cwd: string): Promise<void> {
  await getAgentProcessHost().chdir(cwd);
}

export function getAgentScopedService<T>(
  descriptor: AgentServiceDescriptor<T>
): T | undefined {
  return getAgentRuntimeScope()?.getService(descriptor);
}
