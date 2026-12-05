import path from 'node:path';

import { WorktreeBranchMode } from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';
import {
  formatOccupiedWorktreeMessage,
  GENERATED_BRANCH_PREFIX,
  joinBranchWordsWithinLength,
  matchOccupiedWorktreeError,
  MAX_GENERATED_BRANCH_NAME_LENGTH,
} from '@factory/utils/git';

import { findGitRoot } from '../../shell/src';
import { claimCheckout, publishCheckoutMark } from './checkoutOccupancy';
import { WORKTREE_DIR_DEPRECATED_REASON } from './constants';
import { WorktreeCheckoutPhase } from './enums';
import { CheckoutRemovalInProgressError, WorktreeSetupError } from './errors';
import { WorktreeSetupOptionsSchema } from './schemas';
import { checkOutWorkspaceSnapshot } from './workspaceSnapshot';
import {
  branchExists,
  canonicalizePathForComparison,
  commitishExists,
  createWorktreeForBranch,
  createWorktreeForRemoteBranch,
  createWorktreeWithNewBranch,
  createWorktreeWithNewBranchFromRef,
  discardUnmarkedCheckout,
  getCurrentBranch,
  getDefaultBranch,
  getErrorCode,
  getErrorName,
  getWorktreePath,
  listWorktrees,
  resolveRepoRoot,
  resolveWorktreesRoot,
  sanitizeBranchNamePart,
  validateGitRef,
  writeWorktreeCreationSnapshot,
} from './worktree';
import { cleanupWorktree, deleteWorktreeBranch } from './worktreeCleanup';
import { copyWorktreeIncludes } from './worktreeInclude';

import type {
  CheckoutHold,
  WorktreeCheckoutControls,
  WorktreeInfo,
  WorktreeSessionInfo,
  WorktreeSetupOptions,
  WorktreeSetupResult,
} from './types';

/**
 * The two roots worktree setup works from. They diverge only when the session
 * runs inside a linked worktree: git operations and local-file seeding belong
 * to the checkout being branched from, while identity and path derivation
 * belong to the repository, so a worktree created from a worktree is recorded
 * against the repository instead of nesting under its sibling checkout.
 */
interface WorktreeSetupRoots {
  /** Checkout the worktree is created from. */
  gitRoot: string;
  /** Canonical main repository root, equal to `gitRoot` outside a worktree. */
  repoRoot: string;
}

type PrintMessage = (message: string) => void;

const MIN_GENERATED_BRANCH_WORDS = 3;
const MAX_GENERATED_BRANCH_WORDS = 5;
const GENERATED_BRANCH_FALLBACK_WORDS = ['session', 'worktree', 'task'];
/** Characters a generated name has for its words, once `droid/` has its own. */
const GENERATED_BRANCH_WORDS_MAX_LENGTH =
  MAX_GENERATED_BRANCH_NAME_LENGTH - GENERATED_BRANCH_PREFIX.length;
const MAX_BRANCH_COLLISION_ATTEMPTS = 100;

/**
 * Check whether a branch is currently checked out in any worktree.
 * Returns the worktree path if found, or undefined.
 */
function findWorktreeForBranch(
  worktrees: WorktreeInfo[],
  branchName: string
): WorktreeInfo | undefined {
  const fullRef = `refs/heads/${branchName}`;
  return worktrees.find((wt) => wt.branch === fullRef);
}

/**
 * Whether `branch` carries the namespace Droid puts on the branch names it
 * derives itself. A branch the user named, and the `<base>-<uuid8>` names CLI
 * worktree sessions use, are outside it and are never rewritten.
 */
export function isGeneratedBranchName(branch: string): boolean {
  return branch.startsWith(GENERATED_BRANCH_PREFIX);
}

/**
 * Build a `droid/`-prefixed 3-5 word branch name from a slug: the first words
 * of the prompt at creation time, and the session's title once it has one.
 * Bounded by `MAX_GENERATED_BRANCH_NAME_LENGTH`, so a long prompt or title
 * yields fewer words rather than a longer name.
 */
export function buildGeneratedBranchName(promptSlug: string): string {
  const words = sanitizeBranchNamePart(promptSlug)
    .split('-')
    .filter(Boolean)
    .slice(0, MAX_GENERATED_BRANCH_WORDS);
  words.push(
    ...GENERATED_BRANCH_FALLBACK_WORDS.slice(
      words.length,
      MIN_GENERATED_BRANCH_WORDS
    )
  );
  // Sanitizing before the word slice only cleans the ends of the whole slug,
  // so dropping words can expose a new trailing `.` or `.lock` that git
  // rejects. Re-run it over the truncated name.
  return `${GENERATED_BRANCH_PREFIX}${sanitizeBranchNamePart(
    joinBranchWordsWithinLength(words, GENERATED_BRANCH_WORDS_MAX_LENGTH)
  )}`;
}

function appendCollisionNumber(branchName: string, attempt: number): string {
  const suffix = `-${attempt}`;
  // The number has to fit the ceiling too, so a name already at it gives up
  // another word to make room. A branch the user named is theirs and keeps its
  // length; only the names Droid derives are held to the limit.
  const maxLength = isGeneratedBranchName(branchName)
    ? MAX_GENERATED_BRANCH_NAME_LENGTH - suffix.length
    : Number.POSITIVE_INFINITY;
  const words = branchName.split('-').slice(0, MAX_GENERATED_BRANCH_WORDS - 1);
  return `${joinBranchWordsWithinLength(words, maxLength)}${suffix}`;
}

/**
 * `branchName` itself, or the next numbered variant of it that no branch and no
 * worktree already holds. Shared with the rename path, so a branch derived
 * after the fact disambiguates exactly the way one derived at creation does.
 */
export async function findAvailableBranchName(
  gitRoot: string,
  branchName: string,
  existingWorktrees: WorktreeInfo[]
): Promise<string> {
  for (let attempt = 1; attempt <= MAX_BRANCH_COLLISION_ATTEMPTS; attempt++) {
    const candidate =
      attempt === 1 ? branchName : appendCollisionNumber(branchName, attempt);
    if (
      !findWorktreeForBranch(existingWorktrees, candidate) &&
      !(await branchExists(gitRoot, candidate))
    ) {
      return candidate;
    }
  }
  throw new WorktreeSetupError(
    'Unable to create a unique worktree branch name'
  );
}

/**
 * Resolve the target worktree path, printing the `.gitignore` hint when the
 * worktree would be created inside the repository itself.
 */
function resolveWorktreePathWithNotice(
  { repoRoot }: WorktreeSetupRoots,
  worktreeName: string,
  print: PrintMessage,
  worktreesRoot?: string
): string {
  const worktreePath = getWorktreePath(repoRoot, worktreeName, worktreesRoot);
  if (worktreePath.startsWith(repoRoot + path.sep)) {
    const rel = path
      .relative(repoRoot, path.dirname(worktreePath))
      .split(path.sep)
      .join('/');
    const gitignoreEntry = rel || path.basename(worktreePath);
    print(
      `Note: Worktree created inside repo. You may want to add '${gitignoreEntry}/' to .gitignore.`
    );
  }
  return worktreePath;
}

/**
 * Current-branch worktree setup: creates an explicitly requested new branch,
 * or derives the target from the worktree name, prompt slug, or
 * `<current-branch>-wt`. Only derived targets may reuse an existing branch.
 */
async function setupWorktreeFromCurrentBranch(
  roots: WorktreeSetupRoots,
  worktreeOption: string | true,
  parsedOptions: WorktreeSetupOptions,
  print: PrintMessage,
  checkoutControls: WorktreeCheckoutControls | undefined
): Promise<{
  worktreeInfo: WorktreeSessionInfo;
  /** True when the checkout attached to a branch that already existed. */
  adoptedExistingBranch: boolean;
}> {
  const { gitRoot, repoRoot } = roots;
  const existingWorktrees = await listWorktrees(gitRoot);

  const explicitNewBranch = parsedOptions.newBranch;
  const isExplicitNewBranch = explicitNewBranch !== undefined;
  const isPromptDerivedBranch =
    typeof worktreeOption !== 'string' && Boolean(parsedOptions.promptSlug);
  let targetBranch: string;
  if (explicitNewBranch !== undefined) {
    targetBranch = explicitNewBranch;
    await validateGitRef(targetBranch, gitRoot);
  } else if (typeof worktreeOption === 'string') {
    targetBranch = worktreeOption;
  } else if (parsedOptions.promptSlug) {
    targetBranch = await findAvailableBranchName(
      gitRoot,
      buildGeneratedBranchName(parsedOptions.promptSlug),
      existingWorktrees
    );
  } else {
    const currentBranch = await getCurrentBranch(gitRoot);
    targetBranch = `${currentBranch}-wt`;
  }

  // Legacy callers can request collision isolation without contributing the
  // collision token to the branch name.
  if (
    parsedOptions.uniqueSuffix &&
    !isExplicitNewBranch &&
    typeof worktreeOption !== 'string' &&
    !isPromptDerivedBranch
  ) {
    const fullRef = `refs/heads/${targetBranch}`;
    const collides = existingWorktrees.some((wt) => wt.branch === fullRef);
    if (collides) {
      targetBranch = await findAvailableBranchName(
        gitRoot,
        targetBranch,
        existingWorktrees
      );
    }
  }

  // If the (possibly disambiguated) branch already lives in a worktree,
  // reuse it for legacy callers.
  const fullRef = `refs/heads/${targetBranch}`;
  const worktreeName = parsedOptions.worktreeName ?? targetBranch;
  for (const wt of existingWorktrees) {
    if (wt.branch === fullRef) {
      if (isExplicitNewBranch) {
        throw new WorktreeSetupError('Branch already exists', {
          branch: targetBranch,
        });
      }
      return {
        worktreeInfo: {
          name: worktreeName,
          path: wt.path,
          branch: targetBranch,
          repoRoot,
          isNewlyCreated: false,
        },
        adoptedExistingBranch: true,
      };
    }
  }

  const worktreePath = resolveWorktreePathWithNotice(
    roots,
    worktreeName,
    print,
    parsedOptions.worktreesRoot
  );

  const branchAlreadyExists = await branchExists(gitRoot, targetBranch);
  if (isExplicitNewBranch && branchAlreadyExists) {
    throw new WorktreeSetupError('Branch already exists', {
      branch: targetBranch,
    });
  }

  let result;
  if (branchAlreadyExists) {
    result = await createWorktreeForBranch(
      gitRoot,
      targetBranch,
      worktreePath,
      checkoutControls
    );
  } else {
    result = await createWorktreeWithNewBranch(
      gitRoot,
      targetBranch,
      worktreePath,
      checkoutControls
    );
  }

  return {
    worktreeInfo: {
      name: worktreeName,
      path: result.worktreePath,
      branch: result.branchName,
      repoRoot,
      isNewlyCreated: true,
      creationCommand: result.command,
    },
    adoptedExistingBranch: branchAlreadyExists,
  };
}
/**
 * Selected-base-branch worktree setup (Desktop worktree sessions).
 *
 * Copy mode gives the worktree a branch of its own, cut from the selected
 * base. Existing mode checks out the selected branch itself after verifying
 * that it is neither the root branch nor held by another worktree.
 *
 * All refs are validated with `git check-ref-format`.
 */
async function setupWorktreeWithSelectedBase(
  roots: WorktreeSetupRoots,
  baseBranch: string,
  options: WorktreeSetupOptions,
  print: PrintMessage,
  checkoutControls: WorktreeCheckoutControls | undefined
): Promise<{
  worktreeInfo: WorktreeSessionInfo;
  /**
   * True when the checkout created its local branch. Existing mode creates
   * one too when the selected branch exists only on the remote.
   */
  createdBranch: boolean;
}> {
  const { gitRoot, repoRoot } = roots;
  const worktreeName = options.worktreeName;

  // Validate the base branch ref.
  await validateGitRef(baseBranch, gitRoot);
  const baseBranchExists = await branchExists(gitRoot, baseBranch);
  const selectedBaseStartRef =
    options.branchMode === WorktreeBranchMode.Existing
      ? options.existingBranchStartRef
      : options.newBranchStartRef;
  if (!baseBranchExists && !selectedBaseStartRef) {
    throw new WorktreeSetupError('Selected base branch does not exist', {
      baseBranch,
    });
  }

  // The start ref override reaches `git worktree add` as its final argument,
  // so verify it resolves to a commit before any branch is created. The
  // fallback (`refs/heads/<base>`) is already covered by the checks above.
  if (
    selectedBaseStartRef &&
    !(await commitishExists(gitRoot, selectedBaseStartRef))
  ) {
    throw new WorktreeSetupError(
      'Worktree start ref does not resolve to a commit',
      { branch: selectedBaseStartRef }
    );
  }

  const existingWorktrees = await listWorktrees(gitRoot);

  if (options.branchMode === WorktreeBranchMode.Existing) {
    if (options.newBranch) {
      throw new WorktreeSetupError(
        'An existing-branch worktree cannot create a new branch'
      );
    }
    if ((await getDefaultBranch(gitRoot)) === baseBranch) {
      throw new WorktreeSetupError('Worktrees cannot occupy the root branch.', {
        reason: 'root_branch',
      });
    }
  }

  // The group directory is derived from the session id, and cleanup preserves
  // a checkout that still holds uncommitted changes. A registered worktree
  // already sitting at this session's path is therefore this session's own
  // checkout (e.g. `droid exec -s` resuming after such a cleanup); creating a
  // fresh branch there would fail on the populated directory, so reuse it.
  // When an explicit branch was requested, the preserved checkout only counts
  // as this session's own if it is already on that branch.
  const requestedBranch =
    options.branchMode === WorktreeBranchMode.Existing
      ? baseBranch
      : options.newBranch;
  if (worktreeName) {
    const targetPath = canonicalizePathForComparison(
      getWorktreePath(repoRoot, worktreeName, options.worktreesRoot)
    );
    const preserved = existingWorktrees.find(
      (wt) => canonicalizePathForComparison(wt.path) === targetPath
    );
    if (preserved?.branch) {
      const preservedBranch = preserved.branch.replace(/^refs\/heads\//, '');
      if (!requestedBranch || preservedBranch === requestedBranch) {
        return {
          worktreeInfo: {
            name: worktreeName,
            path: preserved.path,
            branch: preservedBranch,
            repoRoot,
            isNewlyCreated: false,
          },
          createdBranch: false,
        };
      }
    }
  }

  if (options.branchMode === WorktreeBranchMode.Existing) {
    const occupiedWorktree = findWorktreeForBranch(
      existingWorktrees,
      baseBranch
    );
    if (occupiedWorktree) {
      throw new WorktreeSetupError(
        formatOccupiedWorktreeMessage(occupiedWorktree.path),
        { reason: 'branch_occupied' }
      );
    }

    const existingBranchWorktreePath = resolveWorktreePathWithNotice(
      roots,
      worktreeName ?? baseBranch,
      print,
      options.worktreesRoot
    );
    let existingBranchResult;
    try {
      if (baseBranchExists) {
        existingBranchResult = await createWorktreeForBranch(
          gitRoot,
          baseBranch,
          existingBranchWorktreePath,
          checkoutControls
        );
      } else if (options.existingBranchStartRef) {
        existingBranchResult = await createWorktreeForRemoteBranch(
          gitRoot,
          baseBranch,
          existingBranchWorktreePath,
          options.existingBranchStartRef,
          checkoutControls
        );
      } else {
        // Guarded before worktree inspection; kept exhaustive for compiler
        // verification across the asynchronous checks above.
        throw new WorktreeSetupError('Selected base branch does not exist', {
          baseBranch,
        });
      }
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      const occupied = matchOccupiedWorktreeError(errorMessage);
      if (occupied) {
        throw new WorktreeSetupError(
          formatOccupiedWorktreeMessage(occupied.worktreePath),
          { reason: 'branch_occupied', cause: error }
        );
      }
      throw error;
    }
    return {
      worktreeInfo: {
        name: worktreeName ?? baseBranch,
        path: existingBranchResult.worktreePath,
        branch: existingBranchResult.branchName,
        repoRoot,
        isNewlyCreated: true,
        creationCommand: existingBranchResult.command,
      },
      createdBranch: !baseBranchExists,
    };
  }

  // Explicitly requested branch: create it from the selected base ref and
  // attach the worktree to it, leaving the main working copy untouched.
  if (options.newBranch) {
    const newBranch = options.newBranch;
    await validateGitRef(newBranch, gitRoot);

    if (await branchExists(gitRoot, newBranch)) {
      throw new WorktreeSetupError('Branch already exists', {
        branch: newBranch,
      });
    }

    const explicitWorktreePath = resolveWorktreePathWithNotice(
      roots,
      worktreeName ?? newBranch,
      print,
      options.worktreesRoot
    );
    const explicitResult = await createWorktreeWithNewBranchFromRef(
      gitRoot,
      newBranch,
      explicitWorktreePath,
      options.newBranchStartRef ?? `refs/heads/${baseBranch}`,
      checkoutControls
    );

    return {
      worktreeInfo: {
        name: worktreeName ?? newBranch,
        path: explicitResult.worktreePath,
        branch: explicitResult.branchName,
        repoRoot,
        isNewlyCreated: true,
        creationCommand: explicitResult.command,
      },
      createdBranch: true,
    };
  }

  const newBranchName = await findAvailableBranchName(
    gitRoot,
    buildGeneratedBranchName(options.promptSlug ?? ''),
    existingWorktrees
  );

  // Validate the generated branch name.
  await validateGitRef(newBranchName, gitRoot);

  const worktreePath = resolveWorktreePathWithNotice(
    roots,
    worktreeName ?? newBranchName,
    print,
    options.worktreesRoot
  );

  // Create from the base branch ref so the new worktree starts from
  // the selected base rather than HEAD.
  const startRef = options.newBranchStartRef ?? `refs/heads/${baseBranch}`;
  const result = await createWorktreeWithNewBranchFromRef(
    gitRoot,
    newBranchName,
    worktreePath,
    startRef,
    checkoutControls
  );

  return {
    worktreeInfo: {
      name: worktreeName ?? newBranchName,
      path: result.worktreePath,
      branch: result.branchName,
      repoRoot,
      isNewlyCreated: true,
      creationCommand: result.command,
    },
    createdBranch: true,
  };
}

/**
 * Set up a git worktree for the current session.
 *
 * Bare `worktreeOption=true`:
 *   Derives the target branch as `<current-branch>-wt`.
 *   If that branch exists and is not checked out elsewhere, check it out in a new worktree.
 *   If it doesn't exist, create it from HEAD.
 *
 * `worktreeOption` as string:
 *   Uses the given name as the branch name directly. Same exists-or-create logic.
 *
 * When `options.uniqueSuffix` is provided AND the derived branch already
 * exists in another worktree, the branch name gets a numeric word
 * (e.g. `main-wt-2`) so concurrent sessions remain isolated.
 *
 * When `options.selectedBaseBranch` is provided (Desktop worktree sessions),
 * the function uses the selected-base semantics instead of the legacy
 * `<current-branch>-wt` derivation. Copy mode cuts a new branch from the base;
 * existing mode safely attaches the worktree to the selected branch itself.
 *
 * All refs are validated with `git check-ref-format` and argv-based git
 * execution is used throughout.
 *
 * When enabled, newly created worktrees are seeded with the gitignored paths
 * listed in the originating repository's `.worktreeinclude`.
 */
export async function setupWorktree(
  worktreeOption: string | true,
  options?: WorktreeSetupOptions
): Promise<WorktreeSetupResult> {
  const parsedOptions = WorktreeSetupOptionsSchema.parse(options ?? {});
  if (
    parsedOptions.branchMode === WorktreeBranchMode.Existing &&
    !parsedOptions.selectedBaseBranch
  ) {
    throw new WorktreeSetupError(
      'Existing branch mode requires a selected branch'
    );
  }
  const gitRoot = findGitRoot(parsedOptions.cwd);
  if (!gitRoot) {
    throw new WorktreeSetupError('Not inside a git repository');
  }
  const roots: WorktreeSetupRoots = {
    gitRoot,
    repoRoot: resolveRepoRoot(gitRoot) ?? gitRoot,
  };
  const parentWorktreePath = gitRoot === roots.repoRoot ? undefined : gitRoot;
  const print = options?.print ?? ((): void => {});
  const onPhaseFinished = options?.onPhaseFinished;
  const checkoutControls = options?.checkoutControls;
  const timePhase = async <T>(
    phase: WorktreeCheckoutPhase,
    run: () => Promise<T>
  ): Promise<T> => {
    const startedAt = Date.now();
    let success = false;
    try {
      const result = await run();
      success = true;
      return result;
    } finally {
      onPhaseFinished?.(phase, Date.now() - startedAt, success);
    }
  };

  try {
    const { worktreeInfo, adoptedExistingBranch, createdBranch } =
      await timePhase(WorktreeCheckoutPhase.Checkout, async () => {
        if (parsedOptions.selectedBaseBranch) {
          const selected = await setupWorktreeWithSelectedBase(
            roots,
            parsedOptions.selectedBaseBranch,
            parsedOptions,
            print,
            checkoutControls
          );
          return {
            ...selected,
            adoptedExistingBranch:
              parsedOptions.branchMode === WorktreeBranchMode.Existing,
          };
        }
        // The legacy path, like existing mode, can attach the checkout to a
        // branch that already existed.
        const current = await setupWorktreeFromCurrentBranch(
          roots,
          worktreeOption,
          parsedOptions,
          print,
          checkoutControls
        );
        return { ...current, createdBranch: !current.adoptedExistingBranch };
      });

    // A checkout this call created is marked Factory's right after the add,
    // already claimed by this process, so there is no moment at which a
    // removal could take it before its session holds it. Until it is marked
    // no removal of Factory's deletes it, so one that cannot be marked is
    // discarded here. A checkout that was already there is claimed if it is
    // Factory's.
    let reservation: CheckoutHold;
    if (worktreeInfo.isNewlyCreated) {
      try {
        reservation = await publishCheckoutMark(worktreeInfo.path);
      } catch (error) {
        await discardUnmarkedCheckout(
          gitRoot,
          worktreeInfo.path,
          createdBranch ? worktreeInfo.branch : undefined
        );
        throw error;
      }
    } else {
      reservation = await claimCheckout(worktreeInfo.path);
    }

    // The launch is failing, so the checkout it just created must not be
    // left behind. Forced, because a partial step leaves untracked files an
    // unforced removal keeps as the user's work; a process that entered the
    // checkout meanwhile keeps it. The warnings carry no `cause`: a git
    // error's message holds the checkout's path and branch name.
    const discardCreatedCheckout = async (): Promise<void> => {
      reservation.release();
      let removed = false;
      try {
        ({ removed } = await cleanupWorktree(worktreeInfo, { force: true }));
      } catch (cleanupError) {
        logWarn('[Daemon] Failed to remove a worktree after its setup failed', {
          code: getErrorCode(cleanupError),
          errorName: getErrorName(cleanupError),
        });
      }
      // A branch this launch created goes only with its checkout, where it
      // holds nothing but its start commit: in a checkout that stays, it is
      // what the process that entered commits to.
      if (createdBranch && removed) {
        await deleteWorktreeBranch(gitRoot, worktreeInfo.branch).catch(
          (cleanupError: unknown) =>
            logWarn(
              '[Daemon] Failed to delete a branch after its setup failed',
              {
                code: getErrorCode(cleanupError),
                errorName: getErrorName(cleanupError),
              }
            )
        );
      }
    };

    if (worktreeInfo.isNewlyCreated) {
      // Snapshot what the checkout starts from while nothing of the user's is
      // in it: before copied code, whose untracked files are the user's work,
      // and before seeding, whose files are gitignored. A setup profile writes
      // its own snapshot over this one once its script has run; this one is
      // what a checkout created without a profile has, and it is the only
      // record of the commit the branch was cut from. An adopted branch has no
      // such commit — its tip may carry commits that exist nowhere else — so
      // no reference is recorded for it.
      await timePhase(WorktreeCheckoutPhase.CreationSnapshot, () =>
        writeWorktreeCreationSnapshot(worktreeInfo.path, {
          recordHead: !adoptedExistingBranch,
        })
      );
    }

    // Copied code goes in before seeding, so seeding neither blocks a file
    // the code adds nor writes through a symlink it adds.
    const { workspaceSnapshot } = parsedOptions;
    if (worktreeInfo.isNewlyCreated && workspaceSnapshot) {
      try {
        await timePhase(WorktreeCheckoutPhase.WorkspaceSnapshot, () =>
          checkOutWorkspaceSnapshot(
            worktreeInfo.path,
            workspaceSnapshot,
            checkoutControls?.signal
          )
        );
      } catch (error) {
        await discardCreatedCheckout();
        throw error;
      }
    }

    // Seeding gitignored files is the last step of worktree setup, so the
    // files are in place before any setup script or session starts.
    if (worktreeInfo.isNewlyCreated && parsedOptions.seedWorktreeIncludes) {
      try {
        await timePhase(WorktreeCheckoutPhase.SeedIncludes, () =>
          copyWorktreeIncludes(
            gitRoot,
            worktreeInfo.path,
            checkoutControls?.signal
          )
        );
      } catch (error) {
        await discardCreatedCheckout();
        throw error;
      }
    }

    // Stamp the root the checkout was created under, so cleanup can find the
    // group directory even when the session ran with a non-default root. Keep
    // the source checkout too when branching from another linked worktree, so
    // clients can restore that parent-child project relationship.
    return {
      worktreeInfo: {
        ...worktreeInfo,
        ...(parentWorktreePath ? { parentWorktreePath } : {}),
        worktreesRoot: resolveWorktreesRoot(parsedOptions.worktreesRoot),
      },
      reservation,
    };
  } catch (error) {
    if (
      error instanceof WorktreeSetupError ||
      error instanceof CheckoutRemovalInProgressError
    ) {
      throw error;
    }
    // Raw git stderr is not user-facing text; it stays under the cause's
    // `stderr`, which the log redacts for orgs whose content must stay
    // opaque. An errorMessage here would carry it into a key the log only
    // scrubs.
    throw new WorktreeSetupError('Failed to set up the git worktree', {
      cause: error,
    });
  }
}

/**
 * CLI entrypoints use this predicate to replace the runtime's stable reason
 * with localized migration guidance.
 */
export function isWorktreeDirDeprecatedError(
  error: unknown
): error is WorktreeSetupError {
  return (
    error instanceof WorktreeSetupError &&
    error.metadata?.reason === WORKTREE_DIR_DEPRECATED_REASON
  );
}

/**
 * The worktrees root a CLI run (`droid --worktree` / `droid exec --worktree`)
 * creates its checkout under: the user's `worktreeDirectory` setting and
 * nothing else, so that only one root's worktrees ever have their lifecycle
 * managed. The flag is rejected rather than ignored, because a session
 * silently running somewhere other than the path the user named is worse than
 * not starting.
 */
export function resolveCliWorktreesRoot(params: {
  /** Value of the deprecated `--worktree-dir` flag, when passed. */
  worktreeDirFlag?: string;
  /** The user's `worktreeDirectory` setting. */
  worktreeDirectorySetting?: string;
}): string {
  const { worktreeDirFlag, worktreeDirectorySetting } = params;
  if (worktreeDirFlag === undefined) {
    return resolveWorktreesRoot(worktreeDirectorySetting);
  }
  // CLI entrypoints localize the migration guidance from this stable reason.
  throw new WorktreeSetupError('The worktree directory override is disabled', {
    reason: WORKTREE_DIR_DEPRECATED_REASON,
  });
}

export function isWorktreeBranchUnavailableError(
  error: unknown
): error is WorktreeSetupError {
  return (
    error instanceof WorktreeSetupError &&
    (error.metadata?.reason === 'branch_occupied' ||
      error.metadata?.reason === 'root_branch')
  );
}

/**
 * Worktree setup for CLI sessions (`droid --worktree` / `droid exec
 * --worktree`). Applies the same semantics the daemon uses for Desktop
 * worktree sessions, with `worktreeName` (the session id's last 8
 * characters) as the checkout's group directory, so CLI worktrees land at
 * `<worktrees root>/<uuid8>/<repo>`:
 *   - `--worktree <name>` where branch `<name>` exists: check out that branch
 *     in the worktree.
 *   - `--worktree <name>` where branch `<name>` does not exist: create it
 *     from HEAD.
 *   - Bare `--worktree`: create branch `<current-branch>-<uuid8>` from HEAD.
 */
export async function setupCliWorktree(params: {
  worktreeOption: string | true;
  /** Group directory for the checkout; the session id's last 8 characters. */
  worktreeName: string;
  /** Resolved Factory-managed worktrees root the checkout is created under. */
  worktreesRoot?: string;
  /** Whether to seed a new checkout from `.worktreeinclude`. */
  seedWorktreeIncludes?: boolean;
  cwd?: string;
  print?: (message: string) => void;
}): Promise<WorktreeSetupResult> {
  const {
    worktreeOption,
    worktreeName,
    worktreesRoot,
    seedWorktreeIncludes,
    cwd,
    print,
  } = params;
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) {
    throw new WorktreeSetupError('Not inside a git repository');
  }

  if (typeof worktreeOption === 'string') {
    // The name becomes a branch name (a base branch's, or one created from
    // HEAD), so an unusable one has to be rejected before either path reaches
    // git: `--worktree [name]` takes an optional value, which makes a bare
    // `--worktree` followed by a prompt hand the prompt over as the name, and
    // git's own "not a valid branch name" failure says nothing about that.
    try {
      await validateGitRef(worktreeOption, gitRoot);
    } catch (error) {
      throw new WorktreeSetupError(
        'Invalid worktree name: it must be a valid git branch name. To pass a prompt alongside a bare --worktree, separate the two with --, as in: droid --worktree -- "<prompt>"',
        { reason: 'invalid_worktree_name', cause: error }
      );
    }

    if (await branchExists(gitRoot, worktreeOption)) {
      return await setupWorktree(true, {
        worktreesRoot,
        worktreeName,
        cwd,
        selectedBaseBranch: worktreeOption,
        branchMode: WorktreeBranchMode.Existing,
        seedWorktreeIncludes,
        print,
      });
    }
    return await setupWorktree(true, {
      worktreesRoot,
      worktreeName,
      cwd,
      newBranch: worktreeOption,
      seedWorktreeIncludes,
      print,
    });
  }

  const currentBranch = await getCurrentBranch(gitRoot);
  return await setupWorktree(`${currentBranch}-${worktreeName}`, {
    worktreesRoot,
    worktreeName,
    cwd,
    seedWorktreeIncludes,
    print,
  });
}
