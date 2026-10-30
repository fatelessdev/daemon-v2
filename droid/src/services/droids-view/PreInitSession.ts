import { JsonRpcRequestError } from '@factory/daemon-sdk';
import { JsonRpcErrorCode } from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';

import { DROIDS_VIEW_PRE_INIT_TTL_MS } from '@/services/droids-view/constants';
import { PreInitStatus } from '@/services/droids-view/enums';
import type {
  FileSearchParams,
  PreInitSessionDeps,
  PreInitState,
  PreInitTarget,
} from '@/services/droids-view/types';
import { createChangeSignal } from '@/utils/changeSignal';

import type { CustomCommandInfo } from '@factory/droid-sdk-core/protocol/droid';

const IDLE: PreInitState = { status: PreInitStatus.Idle };

interface PreInitEntry {
  sessionId: string;
  machineId: string;
  startedAt: number;
  /** Resolves true once the session is ready, false when it never will be. */
  ready: Promise<boolean>;
  initialized: boolean;
  closed: boolean;
}

/** Whether `state` is about the session for `target`. */
export function isPreInitFor(
  state: PreInitState,
  target: PreInitTarget
): state is Exclude<PreInitState, { status: PreInitStatus.Idle }> {
  return (
    state.status !== PreInitStatus.Idle &&
    state.machineId === target.machineId &&
    state.cwd === target.cwd
  );
}

/**
 * The session the Droids view composer starts on its target machine before
 * the first message, the way Desktop's new-session page does: the composer
 * reads that machine's skills, custom commands and files through it, and the
 * next droid there starts in it. One target at a time; another target, or
 * the view closing, closes it, and its machine's daemon deletes it since it
 * has no messages.
 */
export class PreInitSession {
  private readonly deps: PreInitSessionDeps;

  private state: PreInitState = IDLE;

  private entry: PreInitEntry | undefined;

  /** Only the latest file search runs once a starting session is ready. */
  private searchGeneration = 0;

  private readonly changes = createChangeSignal('PreInitSession');

  constructor(deps: PreInitSessionDeps) {
    this.deps = deps;
  }

  readonly subscribe = this.changes.subscribe;

  readonly getState = (): PreInitState => this.state;

  /**
   * Starts a session for `target`, closing one for another target. One for
   * the same target is kept: a failed one is tried again only with `retry`,
   * and an expired one is replaced only with `renew`, so a view left open
   * doesn't wake its machine again and again.
   */
  ensure(target: PreInitTarget, { retry = false, renew = false } = {}): void {
    const { state } = this;
    if (isPreInitFor(state, target)) {
      const replace =
        state.status === PreInitStatus.Failed
          ? retry
          : renew && this.isExpired();
      if (!replace) return;
    }
    this.discard();
    this.start(target);
  }

  /**
   * Hands over the ready session for `target`, which the caller then owns.
   * Undefined when none fits; one for another target is left to `ensure`
   * and `discard`, and an expired one is closed.
   */
  take(target: PreInitTarget): string | undefined {
    const { state, entry } = this;
    if (state.status !== PreInitStatus.Ready || !entry) return undefined;
    if (!isPreInitFor(state, target)) return undefined;
    if (this.isExpired()) {
      this.discard();
      return undefined;
    }
    this.entry = undefined;
    this.setState(IDLE);
    return entry.sessionId;
  }

  /** Closes the session; one still starting is closed once it starts. */
  discard(): void {
    const { entry } = this;
    this.entry = undefined;
    if (entry) this.close(entry);
    if (this.state.status !== PreInitStatus.Idle) this.setState(IDLE);
  }

  /**
   * Searches the target folder through the session, waiting for one still
   * starting; nothing without one, since this machine's files don't apply.
   */
  searchFiles = async (params: FileSearchParams): Promise<string[]> => {
    const generation = ++this.searchGeneration;
    const { entry } = this;
    if (!entry || !(await entry.ready) || this.entry !== entry) return [];
    if (generation !== this.searchGeneration) return [];
    const results = await this.deps.searchFiles(entry.sessionId, params);
    return this.entry === entry && generation === this.searchGeneration
      ? results
      : [];
  };

  private isExpired(): boolean {
    return (
      this.entry !== undefined &&
      this.deps.now() - this.entry.startedAt >= DROIDS_VIEW_PRE_INIT_TTL_MS
    );
  }

  private start(target: PreInitTarget): void {
    const { machineId } = target;
    const entry: PreInitEntry = {
      sessionId: this.deps.createSessionId(),
      machineId,
      startedAt: this.deps.now(),
      ready: Promise.resolve(false),
      initialized: false,
      closed: false,
    };
    this.entry = entry;
    this.setState({
      status: PreInitStatus.Loading,
      machineId,
      cwd: target.cwd,
    });
    entry.ready = this.load(entry, target);
  }

  private async load(
    entry: PreInitEntry,
    target: PreInitTarget
  ): Promise<boolean> {
    const { sessionId, machineId } = entry;
    try {
      const { cwd } = await this.deps.prepare(target);
      if (this.entry !== entry) return false;
      await this.deps.initialize({ sessionId, machineId, cwd });
      entry.initialized = true;
      if (this.entry !== entry) {
        this.close(entry);
        return false;
      }
      const [skills, commands] = await Promise.all([
        this.deps.listSkills(sessionId),
        this.listCommands(sessionId, machineId),
      ]);
      if (this.entry !== entry) return false;
      this.setState({
        status: PreInitStatus.Ready,
        machineId,
        cwd: target.cwd,
        skills,
        commands,
      });
      return true;
    } catch (error) {
      logWarn('[DroidsView] Could not start a session for the composer', {
        machineId,
        cause: error,
      });
      this.close(entry);
      if (this.entry === entry) {
        this.entry = undefined;
        this.setState({
          status: PreInitStatus.Failed,
          machineId,
          cwd: target.cwd,
        });
      }
      return false;
    }
  }

  /** Older daemons can't list commands; their skills still help. */
  private async listCommands(
    sessionId: string,
    machineId: string
  ): Promise<readonly CustomCommandInfo[]> {
    try {
      return await this.deps.listCommands(sessionId);
    } catch (error) {
      if (
        !(error instanceof JsonRpcRequestError) ||
        error.error.code !== JsonRpcErrorCode.METHOD_NOT_FOUND
      ) {
        throw error;
      }
      logWarn('[DroidsView] A machine cannot list its commands', {
        machineId,
      });
      return [];
    }
  }

  private close(entry: PreInitEntry): void {
    if (!entry.initialized || entry.closed) return;
    entry.closed = true;
    void this.deps
      .close(entry.sessionId, entry.machineId)
      .catch((error: unknown) => {
        logWarn('[DroidsView] Could not close the composer session', {
          machineId: entry.machineId,
          cause: error,
        });
      });
  }

  private setState(state: PreInitState): void {
    this.state = state;
    this.changes.notify();
  }
}
