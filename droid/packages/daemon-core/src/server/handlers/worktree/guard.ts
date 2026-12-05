import { normalizeWorktreePath } from '@factory/runtime/git';

import { PRESERVED_WORKTREE_COOLDOWN_MS } from './constants';

/**
 * In-memory retry backoff for best-effort cleanup passes: worktrees a
 * previous pass deliberately preserved are not retried until a cooldown has
 * passed. Whether a worktree may be removed at all is decided by the claims
 * on the checkout.
 */
export class WorktreeGuard {
  private readonly preservedAt = new Map<string, number>();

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
