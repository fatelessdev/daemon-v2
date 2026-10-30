import { setTimeout } from 'node:timers/promises';

import {
  ComputerStatus,
  type Computer,
} from '@factory/common/api/v0/computers';
import { logWarn } from '@factory/logging';
import { isFetchError, MetaError } from '@factory/logging/errors';
import { getComputerTemplateId } from '@factory/utils/computers';
import { withTimeout } from '@factory/utils/function/timeout';

import {
  createTemplateComputer,
  deleteComputer,
  getComputerById,
  getComputerByName,
} from '@/api/computer';
import { getI18n } from '@/i18n';
import { TEMPLATE_LAUNCH_EXIT_CANCEL_TIMEOUT_MS } from '@/services/machines/constants';
import { getMachineInventory } from '@/services/machines/MachineInventory';

interface TemplateComputerLaunchDeps {
  create: typeof createTemplateComputer;
  getById: typeof getComputerById;
  getByName: typeof getComputerByName;
  remove: typeof deleteComputer;
  retain: (computer: Computer) => void;
  forget: (computerId: string) => void;
  wait: () => Promise<void>;
  now: () => number;
}

const PROVISION_TIMEOUT_MS = 180_000;

interface UnclaimedLaunch {
  readonly templateId: string;
  cancel(): Promise<void>;
}

/**
 * Launches no droid has claimed yet, with the session each starts, which
 * exiting cancels.
 */
const unclaimedLaunches = new Map<UnclaimedLaunch, string>();

const unclaimedLaunchListeners = new Set<() => void>();

function notifyUnclaimedLaunchesChanged(): void {
  for (const listener of unclaimedLaunchListeners) listener();
}

function forgetUnclaimedLaunch(launch: UnclaimedLaunch): void {
  if (unclaimedLaunches.delete(launch)) notifyUnclaimedLaunchesChanged();
}

/**
 * Set once exiting starts cancelling launches. A submission already past the
 * composer can still reach {@link TemplateComputerLaunch.untilStarted} after
 * that, and its computer would outlive the exit.
 */
let exitCancellationStarted = false;

/** Compute ownership for one task, not a second session/connection lifecycle. */
export class TemplateComputerLaunch {
  private computer: Computer | undefined;

  private creationAttempted = false;

  private pending: Promise<Computer> | undefined;

  private cleaning: Promise<void> | undefined;

  private cancelled = false;

  private readonly source: Parameters<typeof createTemplateComputer>[0];

  private readonly deps: TemplateComputerLaunchDeps;

  constructor(
    source: Parameters<typeof createTemplateComputer>[0],
    deps: TemplateComputerLaunchDeps = {
      create: createTemplateComputer,
      getById: getComputerById,
      getByName: getComputerByName,
      remove: deleteComputer,
      retain: (computer) =>
        getMachineInventory().retainSessionComputer(computer),
      forget: (id) => getMachineInventory().forgetComputer(id),
      wait: async () => {
        await setTimeout(1_000);
      },
      now: Date.now,
    }
  ) {
    this.source = source;
    this.deps = deps;
  }

  get templateId(): string {
    return this.source.templateId;
  }

  private async recoverComputer(): Promise<Computer> {
    const recovered = await this.deps.getByName(this.source.name);
    if (
      !recovered ||
      recovered.isListed !== false ||
      getComputerTemplateId(recovered) !== this.source.templateId
    ) {
      throw new MetaError(
        getI18n().t('common:droidsView.templateCreationUnknown')
      );
    }
    return recovered;
  }

  /**
   * Runs `start`, the startup of the droid `sessionId` on this launch's
   * computer. Until it settles or {@link claim}s the computer, the launch
   * counts as unclaimed, so exiting cancels it and deletes the computer
   * instead of leaving it behind with no droid on it. Once exiting has begun
   * cancelling launches, rejects without running `start`.
   */
  async untilStarted<T>(
    sessionId: string,
    start: () => Promise<T>
  ): Promise<T> {
    if (exitCancellationStarted) this.cancelled = true;
    this.throwIfCancelled();
    unclaimedLaunches.set(this, sessionId);
    notifyUnclaimedLaunchesChanged();
    try {
      return await start();
    } finally {
      forgetUnclaimedLaunch(this);
    }
  }

  /**
   * Hands the computer to the droid just before its task is sent: once sent,
   * the task may be running even if the send can't confirm it, so exiting
   * must leave the computer alone. Throws when the launch was cancelled.
   */
  claim(): void {
    this.throwIfCancelled();
    forgetUnclaimedLaunch(this);
  }

  /** Stops preparing and deletes the computer; for a launch no droid claimed. */
  async cancel(): Promise<void> {
    this.cancelled = true;
    await this.pending?.catch(() => undefined);
    await this.cleanup();
  }

  private throwIfCancelled(): void {
    if (this.cancelled) {
      throw new MetaError(getI18n().t('common:droidsView.templateCancelled'));
    }
  }

  prepare(): Promise<Computer> {
    this.pending ??= this.prepareComputer().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async prepareComputer(): Promise<Computer> {
    const t = getI18n().t;
    this.throwIfCancelled();
    if (!this.computer) {
      if (this.creationAttempted) {
        // A lost POST response isn't evidence that creation failed. Never POST again.
        this.computer = await this.recoverComputer();
      } else {
        this.creationAttempted = true;
        try {
          this.computer = await this.deps.create(this.source);
          this.throwIfCancelled();
        } catch (error) {
          if (
            isFetchError(error) &&
            [400, 401, 402, 403, 404, 422, 429].includes(error.response.status)
          ) {
            this.creationAttempted = false;
          }
          throw error;
        }
      }
    }
    const deadline = this.deps.now() + PROVISION_TIMEOUT_MS;
    for (;;) {
      const computer = this.computer;
      this.deps.retain(computer);
      if (computer.status === ComputerStatus.Error) {
        throw new MetaError(t('common:droidsView.templateProvisionFailed'));
      }
      if (
        computer.status !== ComputerStatus.Provisioning &&
        computer.relayClientUrl
      )
        return computer;
      if (this.deps.now() >= deadline) {
        throw new MetaError(t('common:droidsView.templateProvisionTimeout'));
      }
      await this.deps.wait();
      this.throwIfCancelled();
      const refreshed = await this.deps.getById(computer.id);
      this.throwIfCancelled();
      if (!refreshed)
        throw new MetaError(t('common:droidsView.templateComputerMissing'));
      this.computer = refreshed;
    }
  }

  /** Only called when startup definitively failed, never after an uncertain send. */
  cleanup(): Promise<void> {
    this.cleaning ??= this.deleteComputer().finally(() => {
      this.cleaning = undefined;
    });
    return this.cleaning;
  }

  private async deleteComputer(): Promise<void> {
    if (!this.computer && this.creationAttempted) {
      this.computer = await this.recoverComputer();
    }
    const computer = this.computer;
    if (!computer) return;
    try {
      await this.deps.remove(computer.id);
    } catch (error) {
      if (!isFetchError(error) || error.response.status !== 404) {
        throw new MetaError(
          getI18n().t('common:droidsView.templateCleanupFailed'),
          { cause: error }
        );
      }
    }
    this.deps.forget(computer.id);
    this.computer = undefined;
    this.creationAttempted = false;
  }
}

/** Rejects launches that start from now on, for an exit. */
export function rejectLaterTemplateLaunches(): void {
  exitCancellationStarted = true;
}

/**
 * Cancels every launch no droid has claimed yet and deletes their computers,
 * for an exit, and rejects launches that start after. Waits at most
 * {@link TEMPLATE_LAUNCH_EXIT_CANCEL_TIMEOUT_MS}, so a slow backend can't
 * hold the exit.
 */
export async function cancelUnclaimedTemplateLaunches(): Promise<void> {
  rejectLaterTemplateLaunches();
  const launches = [...unclaimedLaunches.keys()];
  if (launches.length === 0) return;
  try {
    await withTimeout(
      Promise.all(
        launches.map((launch) =>
          launch.cancel().catch((error: unknown) => {
            logWarn('[TemplateComputerLaunch] Could not cancel a launch', {
              templateId: launch.templateId,
              cause: error,
            });
          })
        )
      ),
      TEMPLATE_LAUNCH_EXIT_CANCEL_TIMEOUT_MS
    );
  } catch (error) {
    logWarn('[TemplateComputerLaunch] Launches still cancelling at exit', {
      count: launches.length,
      cause: error,
    });
  }
}

/** The sessions of launches no droid has claimed yet, which exiting cancels. */
export function getUnclaimedTemplateLaunchSessionIds(): ReadonlySet<string> {
  return new Set(unclaimedLaunches.values());
}

/**
 * Calls `listener` whenever a launch becomes unclaimed or stops being
 * unclaimed (claimed, started, failed or cancelled). Returns the unsubscribe.
 */
export function subscribeUnclaimedTemplateLaunches(
  listener: () => void
): () => void {
  unclaimedLaunchListeners.add(listener);
  return () => {
    unclaimedLaunchListeners.delete(listener);
  };
}
