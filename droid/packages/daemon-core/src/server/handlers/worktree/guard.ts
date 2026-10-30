import path from 'node:path';

import { normalizeWorktreePath } from '@factory/runtime/git';

import { PRESERVED_WORKTREE_COOLDOWN_MS } from './constants';

import type { WorktreeReservation } from './types';

function increment(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function decrement(counts: Map<string, number>, key: string): void {
  const remaining = (counts.get(key) ?? 0) - 1;
  if (remaining > 0) {
    counts.set(key, remaining);
    return;
  }
  counts.delete(key);
}

/**
 * In-memory state deciding whether a best-effort cleanup pass may touch a
 * worktree right now: worktrees currently being created, and worktrees a
 * previous pass deliberately preserved.
 *
 * Reservations are reference-counted so overlapping holds on the same worktree
 * release independently, and are keyed by both the session's worktree name and
 * the resolved checkout path: the name is known before the checkout exists,
 * the path only after git has created it.
 */
export class WorktreeGuard {
  private readonly reservedNames = new Map<string, number>();

  private readonly reservedPaths = new Map<string, number>();

  private readonly preservedAt = new Map<string, number>();

  /**
   * Reserve the worktree a session is about to create. Releasing is idempotent
   * so overlapping error paths can each release without unbalancing the count.
   */
  reserve(worktreeName: string): WorktreeReservation {
    const name = worktreeName.toLowerCase();
    const paths: string[] = [];
    let released = false;
    increment(this.reservedNames, name);

    return {
      addPath: (worktreePath: string) => {
        if (released) {
          return;
        }
        const normalized = normalizeWorktreePath(worktreePath);
        paths.push(normalized);
        increment(this.reservedPaths, normalized);
      },
      release: () => {
        if (released) {
          return;
        }
        released = true;
        decrement(this.reservedNames, name);
        for (const reservedPath of paths) {
          decrement(this.reservedPaths, reservedPath);
        }
        paths.length = 0;
      },
    };
  }

  /** Whether a session is currently creating this worktree. */
  isReserved(worktreePath: string): boolean {
    const normalized = normalizeWorktreePath(worktreePath);
    if (this.reservedPaths.has(normalized)) {
      return true;
    }
    // Factory-managed checkouts live at `<root>/<worktree name>/<repo>`, so a
    // reservation made before the path was known still matches by segment.
    return normalized
      .split(path.sep)
      .some((segment) => this.reservedNames.has(segment));
  }

  /** Record that a cleanup attempt deliberately left this worktree in place. */
  markPreserved(worktreePath: string): void {
    this.preservedAt.set(normalizeWorktreePath(worktreePath), Date.now());
  }

  /** Whether the last preserved worktree is still inside its retry cooldown. */
  isInPreserveCooldown(worktreePath: string): boolean {
    const preservedAt = this.preservedAt.get(
      normalizeWorktreePath(worktreePath)
    );
    if (preservedAt === undefined) {
      return false;
    }
    if (Date.now() - preservedAt < PRESERVED_WORKTREE_COOLDOWN_MS) {
      return true;
    }
    this.preservedAt.delete(normalizeWorktreePath(worktreePath));
    return false;
  }

  /** Forget the cooldown, e.g. after an explicit user-requested teardown. */
  clearPreserved(worktreePath: string): void {
    this.preservedAt.delete(normalizeWorktreePath(worktreePath));
  }
}
