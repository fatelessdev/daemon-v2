import { DaemonConfigSyncFailureReason as ConfigSyncFailureReason } from '@factory/droid-sdk-core/protocol/daemon';

import { waitForCloudOperation } from '../cloudSync/CloudSyncAccess';
import {
  assertConfigSyncLifetime,
  openConfigSyncAccess,
} from './ConfigSyncAccess';
import { ConfigSyncWorkspace } from './ConfigSyncWorkspace';
import { CONFIG_SYNC_PULL_TIMEOUT_MS } from './constants';
import { ConfigAccessIntent } from './enums';
import { ConfigSyncError } from './errors';
import { createConfigDirectory } from './files';

import type { ConfigAccess, ConfigPullAccessOptions } from './types';

/** Owns one pull's admission, workspace, children, and drained completion. */
export class ConfigPullAccess implements ConfigAccess {
  readonly workspace: ConfigSyncWorkspace;

  readonly deadline: number;

  private readonly access: ConfigAccess;

  private readonly controller: AbortController;

  private readonly timer: ReturnType<typeof setTimeout>;

  private readonly children = new Set<ConfigAccess>();

  private pending: Promise<unknown> | undefined;

  private closing: Promise<void> | undefined;

  private started = false;

  private constructor(state: {
    access: ConfigAccess;
    workspace: ConfigSyncWorkspace;
    deadline: number;
    controller: AbortController;
    timer: ReturnType<typeof setTimeout>;
  }) {
    this.access = state.access;
    this.workspace = state.workspace;
    this.deadline = state.deadline;
    this.controller = state.controller;
    this.timer = state.timer;
  }

  static async open(
    options: ConfigPullAccessOptions
  ): Promise<ConfigPullAccess> {
    const timeoutMs = options.timeoutMs ?? CONFIG_SYNC_PULL_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
      throw new ConfigSyncError(
        'Configuration pull budget must be positive and finite',
        ConfigSyncFailureReason.InvalidInput
      );
    const deadline = Math.min(
      options.deadline ?? Infinity,
      Date.now() + timeoutMs
    );
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      ...(options.signal ? [options.signal] : []),
    ]);
    const expire = () =>
      controller.abort(
        new ConfigSyncError(
          'Configuration operation deadline expired',
          ConfigSyncFailureReason.Expired
        )
      );
    const timer = setTimeout(expire, Math.max(0, deadline - Date.now()));
    const admissionTimer = setTimeout(
      expire,
      Math.max(0, Math.min(30_000, deadline - Date.now()))
    );
    let access: ConfigAccess | undefined;
    let owner: ConfigPullAccess | undefined;
    try {
      access = await openConfigSyncAccess(
        { ...options, signal, deadline },
        ConfigAccessIntent.Pull,
        'pull'
      );
      clearTimeout(admissionTimer);
      await createConfigDirectory(options.root, access.guard.signal);
      access.guard.assertCanCommit();
      owner = new ConfigPullAccess({
        access,
        workspace: new ConfigSyncWorkspace(options.root, access.scope),
        deadline,
        controller,
        timer,
      });
      return owner;
    } catch (error) {
      assertConfigSyncLifetime(
        access ? AbortSignal.any([signal, access.guard.signal]) : signal,
        deadline
      );
      throw error;
    } finally {
      clearTimeout(admissionTimer);
      if (!owner) {
        clearTimeout(timer);
        controller.abort();
        access?.close();
      }
    }
  }

  get scope() {
    return this.access.scope;
  }

  get client() {
    return this.access.client;
  }

  get guard() {
    return this.access.guard;
  }

  /** The operation supplies its deadline signal; this owner also closes every child. */
  async child({
    intent,
    signal: operationSignal,
    deadline,
  }: {
    intent: ConfigAccessIntent;
    signal: AbortSignal;
    deadline: number;
  }): Promise<ConfigAccess> {
    if (intent !== ConfigAccessIntent.Pull)
      throw new ConfigSyncError(
        'Pull authorization cannot be reused for publication',
        ConfigSyncFailureReason.InvalidInput
      );
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      operationSignal,
      this.guard.signal,
    ]);
    const assertCanCommit = () => {
      assertConfigSyncLifetime(signal, Math.min(deadline, this.deadline));
      this.guard.assertCanCommit();
    };
    const beforeCommit = async () => {
      assertConfigSyncLifetime(signal, Math.min(deadline, this.deadline));
      await waitForCloudOperation(this.guard.beforeCommit(), signal);
      assertCanCommit();
    };
    try {
      await beforeCommit();
      const child: ConfigAccess = {
        scope: this.scope,
        client: this.client.withSignal(signal),
        guard: { signal, assertCanCommit, beforeCommit },
        close: () => {
          controller.abort();
          this.children.delete(child);
        },
      };
      this.children.add(child);
      return child;
    } catch (error) {
      controller.abort();
      throw error;
    }
  }

  /** Run the pull once; cancellation waits for the callback's owned mutations to drain. */
  async run<T>(action: () => Promise<T>): Promise<T> {
    if (this.started)
      throw new ConfigSyncError(
        'Configuration pull already started',
        ConfigSyncFailureReason.InvalidInput
      );
    this.started = true;
    try {
      this.guard.assertCanCommit();
      const pending = action();
      this.pending = pending;
      const result = await waitForCloudOperation(pending, this.guard.signal);
      this.guard.assertCanCommit();
      return result;
    } catch (error) {
      assertConfigSyncLifetime(this.guard.signal, this.deadline);
      throw error;
    } finally {
      await this.close();
    }
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.closing = Promise.resolve().then(async () => {
        if (this.pending) await Promise.allSettled([this.pending]);
        this.pending = undefined;
        this.access.close();
      });
      this.controller.abort();
      clearTimeout(this.timer);
      for (const child of this.children) child.close();
    }
    return this.closing;
  }
}
