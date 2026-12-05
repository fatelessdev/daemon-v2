export const WORKTREE_DIR_DEPRECATED_REASON = 'worktree_dir_deprecated';

/**
 * How long a folder stays skipped after its checkout-root lookup timed out, or
 * failed with an unexpected stat error while the folder itself was not found.
 * A timed-out lookup that later gets a definite answer ends the skip early.
 */
export const UNREACHABLE_ROOT_RETRY_MS = 5 * 60_000;
/** How long the async checkout-root lookup waits on the filesystem. */
export const CHECKOUT_ROOT_LOOKUP_TIMEOUT_MS = 2_000;

/** The most a session's code may inflate to, in blob bytes, on either side. */
export const SESSION_CODE_MAX_BYTES = 64 * 1024 * 1024;

/**
 * The most files a session copy may write on checkout. Each file takes an
 * inode and at least one 4 KiB block however small it is, so at this count
 * empty files take about as much disk as `SESSION_CODE_MAX_BYTES` allows.
 */
export const SESSION_CODE_MAX_FILES = 16_384;

/**
 * Directory beside a checkout, in the directory the checkout itself is in,
 * that a removal moves the closed checkout into while its files are
 * deleted, as the entry `<name>-<uuid>`. The move is one rename within that
 * directory, so it never crosses onto another volume (a group may be a
 * symlink onto one).
 */
export const WORKTREE_TRASH_DIRECTORY = '.deleting';
/** What a trash entry adds to the name of the checkout moved into it. */
export const WORKTREE_TRASH_ENTRY_PATTERN =
  /-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * Written into a trash entry before a checkout is moved into it, and removed
 * only once the checkout is deleted, so the entry is recognized in whatever
 * state a killed process left it. Its first line names the process the
 * entry belongs to, as a claim names its holder, and is empty once that
 * process has given the entry up; the rest is the checkout's Git admin
 * directory.
 */
export const WORKTREE_TRASH_MARKER = '.worktree-deletion';
/**
 * The marker, in the same form, of an entry whose checkout its removal has
 * yet to read for user work. Nothing has found that checkout clean, so it
 * is nobody's to delete: it goes back to its path unless its removal finds
 * it clean, which renames this marker to {@link WORKTREE_TRASH_MARKER}.
 */
export const WORKTREE_TRASH_UNREAD_MARKER = '.worktree-unread';
/** The markers a trash entry can carry: one of them, once it is made. */
export const WORKTREE_TRASH_MARKERS = [
  WORKTREE_TRASH_MARKER,
  WORKTREE_TRASH_UNREAD_MARKER,
] as const;
