import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { isMissingPathError } from '@factory/utils/errors/errorCode';
import { mapConcurrently } from '@factory/utils/promise';
import { NON_INTERACTIVE_ENV } from '@factory/utils/shell';

import { getProcessEnvironment } from '../../environment/src';
import { wrapWorkloadCommand } from '../../shell/src';
import { isPathEqualOrDescendant } from '../../shell/src/path-comparison';
import {
  canonicalizePathForComparison,
  checkoutGitOptions,
  executeGitCommand,
  executeGitCommandRaw,
  getErrorCode,
  getErrorName,
  getWorktreeStatusEntries,
  getWorktreeUserWorkState,
  readLinkedWorktreePointer,
  resolveWorktreeGitDirectory,
  runStoppableGitCommand,
} from './worktree';

/**
 * What git keeps in a git directory while a merge, cherry-pick, revert,
 * rebase, or `am` is stopped partway, and the edits a merge set aside before
 * it began. A rebase's remaining commits and the edits an autostash holds
 * are reachable only from this state, beside a status that can read clean.
 */
const OPERATION_STATE_PATHS = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'rebase-apply',
  'MERGE_AUTOSTASH',
];

/**
 * Whether `gitDir` holds the state of an operation git stopped partway. The
 * state is each worktree's own, so a linked worktree is asked about by its
 * admin directory. Rejects where a path cannot be read.
 */
export async function hasOperationState(gitDir: string): Promise<boolean> {
  for (const name of OPERATION_STATE_PATHS) {
    const present = await fs.promises.lstat(path.join(gitDir, name)).then(
      () => true,
      (error: unknown) => {
        if (isMissingPathError(error)) return false;
        throw error;
      }
    );
    if (present) return true;
  }
  return false;
}

const GITLINK_ENTRY_PREFIX = Buffer.from('160000 ');
/** Throws on a path that is not UTF-8, which no later read could name. */
const GITLINK_PATH_DECODER = new TextDecoder('utf-8', { fatal: true });

/**
 * The paths the index of the checkout at `worktreePath` records as
 * gitlinks, each once: an unmerged one is listed at up to three stages. The
 * listing is read as it arrives and only its gitlinks are kept, because
 * `execFile` fails past 1 MiB of output and a large repository lists more.
 * `gitDir` is as for {@link getWorktreeStatusEntries}.
 */
async function listGitlinkPaths(
  worktreePath: string,
  gitDir?: string
): Promise<string[]> {
  const entries = await new Promise<Buffer[]>((resolve, reject) => {
    const workload = wrapWorkloadCommand('git', [
      ...checkoutGitOptions(worktreePath, gitDir),
      'ls-files',
      '-s',
      '-z',
    ]);
    const child = spawn(workload.command, workload.args, {
      env: { ...getProcessEnvironment(), LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const gitlinks: Buffer[] = [];
    let unread: Buffer = Buffer.alloc(0);
    child.stdout.on('data', (chunk: Buffer) => {
      unread = Buffer.concat([unread, chunk]);
      for (let end = unread.indexOf(0); end !== -1; end = unread.indexOf(0)) {
        if (
          unread
            .subarray(0, GITLINK_ENTRY_PREFIX.length)
            .equals(GITLINK_ENTRY_PREFIX)
        ) {
          // A copy, which does not keep the whole chunk in memory.
          gitlinks.push(Buffer.from(unread.subarray(0, end)));
        }
        unread = unread.subarray(end + 1);
      }
    });
    child.once('error', reject);
    child.once('close', (exitCode, signal) => {
      if (exitCode === 0) {
        resolve(gitlinks);
      } else {
        reject(new MetaError('git ls-files failed', { exitCode, signal }));
      }
    });
  });
  return [
    ...new Set(
      entries.map((entry) =>
        GITLINK_PATH_DECODER.decode(entry.subarray(entry.indexOf('\t') + 1))
      )
    ),
  ];
}

/** A repository a deletion of the checkout it is in deletes with it. */
interface CheckoutRepository {
  gitDir: string;
  workTree: string;
}

/**
 * What a deletion of a checkout deletes: the checkout and its registration,
 * each path with its symlinks resolved.
 */
interface DeletedCheckout {
  path: string;
  registration: string;
}

/**
 * The work tree `core.worktree` names for the repository at `gitDir`, which
 * a relative one is relative to.
 */
async function readConfiguredWorkTree(gitDir: string): Promise<string> {
  const configured = await executeGitCommandRaw([
    '--git-dir',
    gitDir,
    'config',
    '-z',
    '--get',
    'core.worktree',
  ]);
  return path.resolve(gitDir, configured.slice(0, -1));
}

/**
 * The repositories git keeps under `directory` for the submodules
 * initialized in a linked worktree, each with the work tree git recorded
 * for it. `directory` is the `modules` of the worktree's admin directory or
 * a directory inside it: the module `group/lib` keeps its repository at
 * `modules/group/lib`. Nothing when an entry there is not a directory,
 * which git does not put there.
 */
async function findModuleRepositories(
  directory: string
): Promise<CheckoutRepository[] | undefined> {
  const repositories: CheckoutRepository[] = [];
  for (const entry of await fs.promises.readdir(directory, {
    withFileTypes: true,
  })) {
    if (!entry.isDirectory()) return undefined;
    const gitDir = path.join(directory, entry.name);
    const found = fs.lstatSync(path.join(gitDir, 'HEAD'), {
      throwIfNoEntry: false,
    })
      ? [{ gitDir, workTree: await readConfiguredWorkTree(gitDir) }]
      : await findModuleRepositories(gitDir);
    if (found === undefined) return undefined;
    repositories.push(...found);
  }
  return repositories;
}

/**
 * The git directory the `.git` file at `workTree` names, where a deletion
 * of `checkout` deletes it: a directory inside the checkout or its
 * registration, given, and compared, with its symlinks resolved.
 *
 * The file can name any path, one on a network share that does not answer
 * included, where a synchronous call holds the event loop for as long as
 * it hangs. So what it names is resolved off the event loop, and looked at
 * only once it is known to be inside. A name that does not exist names
 * nothing; any other failure rejects, a name that passes through a file or
 * a symlink loop included.
 */
async function readDeletedGitDirectory(
  workTree: string,
  { path: checkoutPath, registration }: DeletedCheckout
): Promise<string | undefined> {
  const pointer = readLinkedWorktreePointer(workTree);
  if (pointer === undefined) return undefined;
  try {
    const gitDir = await fs.promises.realpath(pointer);
    return (isPathEqualOrDescendant(gitDir, registration) ||
      isPathEqualOrDescendant(gitDir, checkoutPath)) &&
      (await fs.promises.lstat(gitDir)).isDirectory()
      ? gitDir
      : undefined;
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * The repositories at the gitlink paths of the index of the work tree at
 * `worktreePath`: that of `checkout`, or of a repository inside it. Such a
 * repository keeps its `.git` there as a directory, or as a file naming a
 * git directory that a deletion of `checkout` deletes as well
 * ({@link readDeletedGitDirectory}). A file naming anything else holds
 * none: a repository kept elsewhere, or nothing. Nor does a gitlink path
 * that is no directory of the work tree's: a deletion removes a symlink
 * and not what it points at. Nothing when a gitlink path holds a
 * repository that is not read where it is: one whose `.git` is a symlink,
 * or a bare one.
 */
async function findEmbeddedRepositories(
  worktreePath: string,
  gitDir: string | undefined,
  checkout: DeletedCheckout
): Promise<CheckoutRepository[] | undefined> {
  const repositories: CheckoutRepository[] = [];
  for (const gitlink of await listGitlinkPaths(worktreePath, gitDir)) {
    const workTree = path.join(worktreePath, gitlink);
    if (!fs.lstatSync(workTree, { throwIfNoEntry: false })?.isDirectory()) {
      continue;
    }
    const dotGit = fs.lstatSync(path.join(workTree, '.git'), {
      throwIfNoEntry: false,
    });
    if (dotGit?.isDirectory()) {
      repositories.push({ gitDir: path.join(workTree, '.git'), workTree });
    } else if (dotGit?.isFile()) {
      const named = await readDeletedGitDirectory(workTree, checkout);
      if (named !== undefined) repositories.push({ gitDir: named, workTree });
    } else if (
      dotGit !== undefined ||
      fs.lstatSync(path.join(workTree, 'HEAD'), { throwIfNoEntry: false })
    ) {
      return undefined;
    }
  }
  return repositories;
}

/** How long one verdict waits, in all, on the remotes it asks. */
const REMOTE_ASK_DEADLINE_MS = 10_000;

/**
 * The most a remote may answer with: 50,000 annotated tags are listed in
 * under 6.5 MiB. A longer answer is not read.
 */
const REMOTE_ASK_MAX_BYTES = 8 * 1024 * 1024;

/**
 * git's network transports: what an ask keeps of a `GIT_ALLOW_PROTOCOL`
 * the process carries.
 */
const REMOTE_ASK_PROTOCOLS = ['git', 'ssh', 'http', 'https'];

/**
 * Options of an ask, with which git refuses a path, a `file://` URL and an
 * `ext::` command whatever the user's configuration allows. Such a remote
 * can name a repository on this machine that borrows this one's objects,
 * or was cut from it.
 */
const REMOTE_ASK_OPTIONS = [
  '-c',
  'protocol.file.allow=never',
  '-c',
  'protocol.ext.allow=never',
];

/**
 * How many repositories of one verdict have their remotes asked at once.
 * At 8, forty remotes that each take 950 ms to answer, as one of GitHub's
 * took at most, are asked in 5.6 s of the deadline; at 4 they outlast it.
 */
const REMOTE_ASKS_AT_ONCE = 8;

/**
 * What the asks of one verdict share: the signal that the verdict is
 * decided; what stops an ask, which is that signal or the one deadline,
 * begun at the first ask; and one line in the log however many asks go
 * unanswered.
 */
interface RemoteAsks {
  decided: AbortSignal;
  stop?: AbortSignal;
  unanswered?: true;
}

/**
 * The environment of the asks of the repository at `gitDir`, in which git
 * does not prompt and is told that no user started the command
 * (`GIT_PROTOCOL_FROM_USER`). It then refuses each transport the
 * user's protocol policy leaves to a user alone: `protocol.<name>.allow`
 * set to `user` reads as no, and that is git's default for a remote
 * helper. So a remote helper is asked only when the user's git
 * configuration allows that helper outright, and no transport is used
 * that the configuration forbids.
 *
 * Where there is a `GIT_ALLOW_PROTOCOL`, git decides from it alone, past
 * its configuration and {@link REMOTE_ASK_OPTIONS}. One the process
 * carries is passed on as its entries among {@link REMOTE_ASK_PROTOCOLS};
 * with none of them, git allows nothing.
 *
 * `NON_INTERACTIVE_ENV` names an ssh of its own, which would outrank the
 * repository's `core.sshCommand`, and has it accept the key of a host it
 * has not met, which records the key in `known_hosts`. An ask writes
 * nothing, so the configured ssh runs, with `BatchMode=yes` alone: ssh
 * then asks for no password or passphrase and confirms no host key. The
 * option does not reach what an agent or a security key asks of the user.
 */
async function remoteAskEnvironment(
  gitDir: string
): Promise<Record<string, string | undefined>> {
  const environment = getProcessEnvironment();
  const ssh =
    environment.GIT_SSH_COMMAND ??
    (await executeGitCommand([
      '--git-dir',
      gitDir,
      'config',
      '--default',
      'ssh',
      '--get',
      'core.sshCommand',
    ]));
  return {
    ...NON_INTERACTIVE_ENV,
    GIT_PROTOCOL_FROM_USER: '0',
    GIT_ALLOW_PROTOCOL: environment.GIT_ALLOW_PROTOCOL?.split(':')
      .filter((name) => REMOTE_ASK_PROTOCOLS.includes(name))
      .join(':'),
    GIT_SSH_COMMAND: `${ssh} -o BatchMode=yes`,
  };
}

/**
 * The ids that the branches and tags of the remotes of the repository at
 * `gitDir` name now, as each remote lists them when asked, whether or not
 * the repository has the object. A remote-tracking ref says what a remote
 * held at the last fetch, and none says what its tags hold.
 *
 * Every remote is asked, one after another, and git refuses the ask of
 * one it is not to reach: a path, a `file://` URL or an `ext::` command
 * ({@link REMOTE_ASK_OPTIONS}), a remote helper the user's git
 * configuration does not allow outright, and any transport the user's
 * protocol policy forbids ({@link remoteAskEnvironment}). The remote is
 * asked for its refs and nothing is fetched: a fetch also succeeds for a
 * commit the remote stores that none of its refs reaches.
 *
 * An ask that fails, is refused, outlasts the deadline or answers with too
 * much adds no id, nor does one the deadline left no time to start. Once
 * the verdict is decided no id is given at all: none can change it.
 */
async function listAdvertisedTips(
  gitDir: string,
  asks: RemoteAsks
): Promise<string[]> {
  const listed = new Set<string>();
  const remotes = await executeGitCommand(['--git-dir', gitDir, 'remote']);
  let env: Record<string, string | undefined> | undefined;
  for (const name of remotes.split('\n').filter(Boolean)) {
    env ??= await remoteAskEnvironment(gitDir);
    asks.stop ??= AbortSignal.any([
      AbortSignal.timeout(REMOTE_ASK_DEADLINE_MS),
      asks.decided,
    ]);
    const stop = asks.stop;
    const answer = await runStoppableGitCommand(
      // A name comes from the repository's configuration, where one can
      // be written that git would read as an option.
      [
        ...REMOTE_ASK_OPTIONS,
        '--git-dir',
        gitDir,
        'ls-remote',
        '--heads',
        '--tags',
        '--',
        name,
      ],
      gitDir,
      { signal: stop, maxBytes: REMOTE_ASK_MAX_BYTES, env }
    ).catch((error: unknown) => {
      // The reason of the stop is what an ask it stopped rejects with, and
      // one it left no time to start.
      if (error !== stop.reason) throw error;
      return undefined;
    });
    if (asks.decided.aborted) return [];
    let reason: string | undefined;
    if (answer === undefined) {
      reason = 'worktree_remote_ask_timed_out';
    } else if (answer.overflow) {
      reason = 'worktree_remote_answer_too_long';
    } else if (answer.exitCode !== 0) {
      reason = 'worktree_remote_ask_failed';
    } else {
      // A line is an id, a tab and a ref; an annotated tag has a second
      // line, for the commit it names.
      for (const line of answer.stdout.toString().split('\n')) {
        if (line !== '') listed.add(line.slice(0, line.indexOf('\t')));
      }
    }
    if (reason !== undefined && !asks.unanswered) {
      asks.unanswered = true;
      logInfo('[Daemon] Worktree remote did not list its refs', { reason });
    }
  }
  return [...listed];
}

/**
 * Lists a commit of a repository that none of its remote-tracking refs
 * reaches, if there is one.
 */
const UNPUBLISHED_COMMIT = [
  'rev-list',
  '-n',
  '1',
  // A fetched tag cannot be told from a local one.
  '--exclude=refs/tags/*',
  '--all',
  '--reflog',
  '--not',
  '--remotes',
];

/**
 * Whether the repository at `gitDir`, which holds a commit that none of
 * its remote-tracking refs reaches, holds one that none of `tips` reaches
 * either: the ids its remotes listed ({@link listAdvertisedTips}). It does
 * where they listed none.
 */
async function holdsCommitNotListed(
  gitDir: string,
  tips: readonly string[]
): Promise<boolean> {
  if (tips.length === 0) return true;
  const { exitCode, exitSignal, stdout } = await runStoppableGitCommand(
    [
      '--git-dir',
      gitDir,
      ...UNPUBLISHED_COMMIT,
      // A remote can list an id the repository lacks. `--ignore-missing`
      // has git pass over it where it would stop, and `--missing` keeps
      // git from fetching the object first, as it does in a partial clone.
      '--ignore-missing',
      '--missing=allow-any',
      '--stdin',
    ],
    gitDir,
    {
      // Each with its own caret: `--not` on the command line does not
      // reach a revision read from stdin, and git before 2.42 reads no
      // option there.
      input: Buffer.from(tips.map((tip) => `^${tip}\n`).join('')),
    }
  );
  if (exitCode !== 0) {
    throw new MetaError('git exited with an error', {
      exitCode,
      signal: exitSignal,
    });
  }
  return stdout.length > 0;
}

/**
 * The ids the remotes of each repository at `gitDirs` list
 * ({@link listAdvertisedTips}), by git directory, where none of the
 * repositories holds a commit that no id listed for it reaches
 * ({@link holdsCommitNotListed}): each is read right after its own ask.
 * The asks start together, for {@link REMOTE_ASKS_AT_ONCE} repositories
 * at once. The first repository that holds such a commit decides, as one
 * that cannot be read does: the asks still running are stopped, no other
 * repository is asked, every ask's process group has been killed when
 * this settles, and no ids are given.
 */
async function listTipsUnlessHeld(
  gitDirs: readonly string[]
): Promise<Map<string, string[]> | undefined> {
  const decided = new AbortController();
  const asks: RemoteAsks = { decided: decided.signal };
  const listed = new Map<string, string[]>();
  await mapConcurrently(gitDirs, REMOTE_ASKS_AT_ONCE, async (gitDir) => {
    if (decided.signal.aborted) return;
    const holds = await listAdvertisedTips(gitDir, asks)
      .then((tips) => {
        listed.set(gitDir, tips);
        return holdsCommitNotListed(gitDir, tips);
      })
      .catch((error: unknown) => {
        decided.abort();
        throw error;
      });
    if (holds) decided.abort();
  });
  return decided.signal.aborted ? undefined : listed;
}

/**
 * Which of the signs {@link hasWorktreeUnlistedWork} lists a repository
 * inside a checkout shows by itself, no remote asked: `work` for any but
 * the first, and `unpublished` where all it shows is a commit that none of
 * its remote-tracking refs reaches, which its remotes can still account
 * for. The commits are read last. `checkout` is the one the repository is
 * in, at whatever depth.
 */
async function readLocalSigns(
  { gitDir, workTree }: CheckoutRepository,
  checkout: DeletedCheckout
): Promise<'work' | 'unpublished' | 'none'> {
  for (const name of ['worktrees', 'modules']) {
    if (fs.lstatSync(path.join(gitDir, name), { throwIfNoEntry: false })) {
      return 'work';
    }
  }
  if (await hasOperationState(gitDir)) return 'work';
  const embedded = await findEmbeddedRepositories(workTree, gitDir, checkout);
  if (embedded === undefined || embedded.length > 0) return 'work';
  const { tracked, untracked } = await getWorktreeStatusEntries(
    workTree,
    gitDir
  );
  if (tracked.length > 0 || untracked.length > 0) return 'work';
  const commit = await executeGitCommand([
    '--git-dir',
    gitDir,
    ...UNPUBLISHED_COMMIT,
  ]);
  return commit === '' ? 'none' : 'unpublished';
}

/**
 * What the checkout at `worktreePath` and the repositories inside it show
 * by themselves of the signs {@link hasWorktreeUnlistedWork} lists, no
 * remote asked: `work` for one that decides, or else the git directories
 * of the repositories that show only a commit none of their
 * remote-tracking refs reaches.
 *
 * A repository is read once in each work tree it has here: the one git
 * recorded for it, where the walk of `modules` found it, and each gitlink
 * path whose `.git` leads to it. A status is a work tree's own, and reads
 * clean in one beside an untracked file in another. Its git directory is
 * given once, with its symlinks resolved, whatever the number of its work
 * trees: its commits are the same from each, and it is asked about once.
 * `gitDir` is as for {@link getWorktreeStatusEntries}.
 */
async function readLocalWork(
  worktreePath: string,
  gitDir?: string
): Promise<'work' | string[]> {
  const registration =
    gitDir ?? (await resolveWorktreeGitDirectory(worktreePath, false));
  if (registration === undefined) return 'work';
  if (await hasOperationState(registration)) return 'work';
  const checkout = {
    path: canonicalizePathForComparison(worktreePath),
    registration: canonicalizePathForComparison(registration),
  };
  // Listed before `modules` is walked: `git submodule absorbgitdirs` moves
  // an embedded repository there, and the walk then finds one moved
  // between the two reads. Walked first, neither read would find it.
  const embedded = await findEmbeddedRepositories(
    worktreePath,
    gitDir,
    checkout
  );
  if (embedded === undefined) return 'work';
  const modules = path.join(registration, 'modules');
  const stored = fs.lstatSync(modules, { throwIfNoEntry: false })
    ? await findModuleRepositories(modules)
    : [];
  if (stored === undefined) return 'work';
  const read = new Set<string>();
  const unpublished = new Set<string>();
  for (const repository of [...stored, ...embedded]) {
    const directory = canonicalizePathForComparison(repository.gitDir);
    // A submodule is found twice, by the walk and by the `.git` file at its
    // gitlink path, with one git directory and one work tree, and is read
    // once. `core.worktree` can name any path, so the comparison adds no
    // synchronous call on it: the work tree is resolved through the
    // promise API, and compared as written where it cannot be resolved.
    // Two spellings of a work tree then cost a read more. The case of a
    // name is kept. Folded, two work trees that a volume tells apart
    // would be taken for one, and the second not read.
    const workTree = await fs.promises
      .realpath(repository.workTree)
      .catch(() => path.resolve(repository.workTree));
    // No path holds a NUL, so no two pairs are written the same.
    const pair = `${directory}\0${workTree}`;
    if (read.has(pair)) continue;
    read.add(pair);
    const signs = await readLocalSigns(repository, checkout);
    if (signs === 'work') return 'work';
    if (signs === 'unpublished') unpublished.add(directory);
  }
  return [...unpublished];
}

/**
 * Whether the checkout at `worktreePath` holds work its status does not
 * list, which a deletion of the checkout would lose all the same.
 *
 * A status does not list what a repository inside the checkout holds, and a
 * deletion deletes that repository too. Such a repository is the one git
 * keeps for a submodule initialized in a linked worktree, under `modules`
 * in the worktree's admin directory, or one at a gitlink path of the
 * checkout's index: one whose `.git` is a directory there, or a file naming
 * a git directory inside the checkout or its registration
 * ({@link findEmbeddedRepositories}). The checkout holds work when such a
 * repository shows any of these signs, or when the checkout itself shows
 * the last:
 *
 * 1. a commit that a branch, `HEAD`, a stash, another ref outside
 *    `refs/tags` and `refs/remotes`, or a reflog reaches, that no
 *    remote-tracking ref reaches, and that no branch or tag reaches either
 *    of a remote that answers when asked ({@link listAdvertisedTips});
 * 2. a linked worktree of its own;
 * 3. a repository inside it in turn: a submodule's, or one at a gitlink
 *    path of its own index, whatever its form;
 * 4. a status that is not clean, as {@link getWorktreeStatusEntries} reads
 *    it;
 * 5. the state of an operation git stopped partway
 *    ({@link hasOperationState}).
 *
 * The third and fourth signs are a work tree's own, and a repository can
 * have more than one: the work tree git recorded for a submodule's, and
 * each gitlink path whose `.git` leads to it. It is read in each.
 *
 * What the checkout and its repositories show by themselves is read before
 * any remote is asked, and once more after the asks where one was made: an
 * ask can take seconds, and work that came meanwhile counts. A repository
 * that shows the first sign only then was not asked about, and holds work.
 * No remote is asked after the second read.
 *
 * Anything that cannot be read counts as work and is logged, so this does
 * not reject. So does a repository in a form that is not read: an entry
 * under `modules` that is not a directory, a `.git` that is a symlink, a
 * bare repository at a gitlink path. The signs are what is checked, not
 * proof that nothing is lost: a commit only a local tag reaches is not
 * counted, nor one a remote-tracking ref reaches that no remote has. Nor
 * does every repository that shows the first hold work: a shallow one
 * behind its remote's tip shows it, and so does one whose remote does not
 * answer.
 *
 * `gitDir` is as for {@link getWorktreeStatusEntries}.
 */
export async function hasWorktreeUnlistedWork(
  worktreePath: string,
  gitDir?: string
): Promise<boolean> {
  try {
    const unpublished = await readLocalWork(worktreePath, gitDir);
    if (unpublished === 'work') return true;
    if (unpublished.length === 0) return false;
    const listed = await listTipsUnlessHeld(unpublished);
    if (listed === undefined) return true;
    const unpublishedNow = await readLocalWork(worktreePath, gitDir);
    if (unpublishedNow === 'work') return true;
    for (const repository of unpublishedNow) {
      if (
        await holdsCommitNotListed(repository, listed.get(repository) ?? [])
      ) {
        return true;
      }
    }
    return false;
  } catch (error) {
    logWarn('[Daemon] Worktree could not be read for work its status omits', {
      reason: 'worktree_unlisted_work_read_failed',
      code: getErrorCode(error),
      errorName: getErrorName(error),
    });
    return true;
  }
}

/**
 * Whether deleting the checkout at `worktreePath` would lose user work: the
 * verdict of a removal nobody confirmed. It is work the checkout's status
 * does not list ({@link hasWorktreeUnlistedWork}), or what
 * {@link getWorktreeUserWorkState} reads from that status.
 *
 * A status that cannot be read counts as work and is logged, so this does
 * not reject: a caller has no case of its own for a checkout it could not
 * read. `gitDir` is as for {@link getWorktreeStatusEntries}.
 */
export async function hasWorktreeUserWork(
  worktreePath: string,
  gitDir?: string
): Promise<boolean> {
  if (await hasWorktreeUnlistedWork(worktreePath, gitDir)) return true;
  try {
    return (await getWorktreeUserWorkState(worktreePath, gitDir)).hasUserWork;
  } catch (error) {
    logWarn('[Daemon] Worktree status could not be read', {
      reason: 'worktree_status_failed',
      code: getErrorCode(error),
      errorName: getErrorName(error),
    });
    return true;
  }
}
