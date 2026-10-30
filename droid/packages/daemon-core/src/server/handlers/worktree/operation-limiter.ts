import type { WorktreeOperationSlot } from './types';

interface WorktreeOperationLimits {
  /** Operations allowed at once across every repository. */
  maxConcurrent: number;
  /** Operations allowed at once in the same repository. */
  maxConcurrentPerRepo: number;
}

/** How many operations hold a slot and how many are waiting for one. */
interface WorktreeOperationLoad {
  active: number;
  queued: number;
}

interface QueuedOperation {
  repoKey: string;
  admit: () => void;
}

/**
 * Bounds how many worktree operations of one kind run at once, overall and per
 * repository. Creating and removing checkouts are disk bound: every concurrent
 * `git worktree add` or `git worktree remove` competes for the same disk, and
 * creations in one repository also compete for its object store and ref
 * locks, so an unbounded burst makes every one of them slower instead of
 * finishing any sooner. Each kind of operation gets its own instance, so a
 * burst of one never holds up the other.
 *
 * Waiters are admitted in arrival order, except that one blocked only by its
 * repository's limit does not hold up a later waiter from another repository.
 */
export class WorktreeOperationLimiter {
  private readonly limits: WorktreeOperationLimits;

  private readonly activeByRepo = new Map<string, number>();

  private activeCount = 0;

  private readonly queue: QueuedOperation[] = [];

  constructor(limits: WorktreeOperationLimits) {
    this.limits = limits;
  }

  /**
   * Resolves once the caller may run its operation in `repoKey`'s
   * repository. `onQueued` is called only when the caller has to wait, with
   * the load it is waiting behind (itself included in `queued`). If
   * `onQueued` throws, the acquisition rejects with that error and holds
   * nothing.
   */
  async acquire(
    repoKey: string,
    options?: { onQueued?: (load: WorktreeOperationLoad) => void }
  ): Promise<WorktreeOperationSlot> {
    let admitted = false;
    const waiter: QueuedOperation = { repoKey, admit: () => {} };
    const admission = new Promise<void>((resolve) => {
      waiter.admit = () => {
        admitted = true;
        resolve();
      };
    });
    this.queue.push(waiter);
    this.admitQueued();
    if (!admitted) {
      try {
        options?.onQueued?.(this.getLoad());
      } catch (error) {
        // The caller never receives a slot to release, so a waiter left
        // queued would take one on admission and hold it until the daemon
        // restarts. `onQueued` may itself have freed a slot and admitted it.
        if (admitted) {
          this.createSlot(repoKey).release();
        } else {
          const index = this.queue.indexOf(waiter);
          if (index !== -1) {
            this.queue.splice(index, 1);
          }
        }
        throw error;
      }
    }
    await admission;
    return this.createSlot(repoKey);
  }

  getLoad(): WorktreeOperationLoad {
    return { active: this.activeCount, queued: this.queue.length };
  }

  private canAdmit(repoKey: string): boolean {
    return (
      this.activeCount < this.limits.maxConcurrent &&
      (this.activeByRepo.get(repoKey) ?? 0) < this.limits.maxConcurrentPerRepo
    );
  }

  private admit(repoKey: string): void {
    this.activeCount += 1;
    this.activeByRepo.set(repoKey, (this.activeByRepo.get(repoKey) ?? 0) + 1);
  }

  private createSlot(repoKey: string): WorktreeOperationSlot {
    let released = false;
    return {
      release: () => {
        if (released) {
          return;
        }
        released = true;
        this.activeCount -= 1;
        const remaining = (this.activeByRepo.get(repoKey) ?? 0) - 1;
        if (remaining > 0) {
          this.activeByRepo.set(repoKey, remaining);
        } else {
          this.activeByRepo.delete(repoKey);
        }
        this.admitQueued();
      },
    };
  }

  /**
   * Slots are counted as taken here, when the waiter is admitted, rather than
   * when its promise resumes: a second release in the same tick must not see
   * the capacity as still free and admit past the limit.
   */
  private admitQueued(): void {
    let index = 0;
    while (
      index < this.queue.length &&
      this.activeCount < this.limits.maxConcurrent
    ) {
      const waiter = this.queue[index];
      if (waiter === undefined) break;
      if (!this.canAdmit(waiter.repoKey)) {
        index += 1;
        continue;
      }
      this.queue.splice(index, 1);
      this.admit(waiter.repoKey);
      waiter.admit();
    }
  }
}
