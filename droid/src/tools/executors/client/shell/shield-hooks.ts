import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, watch } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import { MetaError } from '@factory/logging/errors';
import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';

import type {
  HookVerdict,
  ScopedGitCommand,
  ShieldMailbox,
} from '@/tools/executors/client/shell/types';

/** Names the command's hooks find the review mailbox under. */
const SHIELD_MAILBOX_ENV = 'DROID_SHIELD_MAILBOX';
// Hold the GIT_CONFIG_PARAMETERS entry that points core.hooksPath here, and
// the GIT_CONFIG_PARAMETERS it follows: the value without any Droid's entry.
const SHIELD_CONFIG_ENTRY_ENV = 'DROID_SHIELD_CONFIG_ENTRY';
const SHIELD_INHERITED_CONFIG_ENV = 'DROID_SHIELD_INHERITED_CONFIG';

// The variables that decide which repository, index and objects Git reads.
// A hook sends each one, empty when unset, so the scan reads what Git does.
const GIT_LOCATION_VARIABLES = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
] as const;

// The hooks Git runs from core.hooksPath. Pointing it at this directory
// replaces the repository's own hooks, so each one must forward to them.
// Except reference-transaction and post-index-change: Git runs them on every
// ref update and index write: forwarding them through sh made a 20-commit
// rebase take 16 s on Windows, against 1.5 s without them. A repository's own
// copies of those two do not run inside a Droid command.
const GIT_HOOKS = [
  'applypatch-msg',
  'pre-applypatch',
  'post-applypatch',
  'pre-commit',
  'pre-merge-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'pre-rebase',
  'post-checkout',
  'post-merge',
  'pre-push',
  'pre-receive',
  'update',
  'proc-receive',
  'post-receive',
  'post-update',
  'push-to-checkout',
  'pre-auto-gc',
  'post-rewrite',
  'sendemail-validate',
  'p4-changelist',
  'p4-prepare-changelist',
  'p4-post-changelist',
  'p4-pre-submit',
] as const;

// Droid renews a pending review every second, and its hook gives up after
// five without a renewal: twice the longest gap Execute still counts as a
// live event loop, and soon enough that Git is not left holding its locks.
const LEASE_RENEW_MS = 1_000;
const LEASE_MS = 5_000;

// One script serves every hook name. For a commit or push it asks Droid
// first and runs the repository's own hook only once Droid allows, so a
// denied push never starts that hook (which may upload LFS objects). Commits
// are reviewed at prepare-commit-msg: Git runs it once pre-commit has
// finished staging, for commits made with --no-verify and by merge,
// cherry-pick, revert and rebase too, and a file staged after it does not
// enter the commit.
//
// A request is a directory: built under a dot name the CLI ignores, then
// renamed into place. Droid acknowledges it with `ack` and answers with
// `verdict`: "allow" or "deny", never why. The command's sandbox can write
// requests and read verdicts, so a forged request must not read back what
// Droid found in a repository the sandbox cannot read; Droid reports the
// reason in the command's result instead. Without a mailbox the
// command that set up this hook is gone, so the hook only forwards: a process
// it left running is no longer Droid's to review. A mailbox that disappears
// mid-review, or a review nobody picks up, blocks the operation.
//
// `ack` is also Droid's lease on the review. A hook waits for as long as a
// live approval takes, so a Droid that died would leave it waiting with Git's
// locks held: Droid rewrites the counter in `ack` for as long as the review
// is pending, and a hook whose `ack` stops changing blocks the operation.
// Only a live Droid removes a mailbox. A dead one's stays, so whatever
// outlives that Droid is blocked, never forwarded.
const HOOK_SCRIPT = `#!/bin/sh
# Droid-Shield: Droid set core.hooksPath here for one command.
hook=\${0##*/}
# The configuration Git would use without Droid. GIT_CONFIG_PARAMETERS starts
# with what Droid set, the inherited entries and then its own, and Git appends
# a \`git -c\` from the command after that, so only that one entry comes out.
# The repository's hook runs under it too, so Git shows that hook its own
# directory rather than this one; Git operations it starts run the
# repository's hooks and go unreviewed, as they would outside Droid.
inherited=\${${SHIELD_INHERITED_CONFIG_ENV}-}
entry=\${${SHIELD_CONFIG_ENTRY_ENV}-}
ours=\${inherited:+"$inherited "}$entry
params=\${GIT_CONFIG_PARAMETERS-}
hooks=
if [ -n "$entry" ]; then
  case $params in
    "$ours"*)
      params=$inherited\${params#"$ours"}
      # Git rejects the leading space a \`git -c\` leaves when nothing was inherited.
      params=\${params# }
      if [ -n "$params" ]; then
        export GIT_CONFIG_PARAMETERS="$params"
      else
        unset GIT_CONFIG_PARAMETERS
      fi
      hooks=$(git rev-parse --git-path hooks) ;;
  esac
fi
# A relative hooks path is under the directory Git runs in, which is this
# hook's, except that \`git worktree add\` runs post-checkout, from no previous
# HEAD, in the new worktree after choosing the hook from its own directory,
# which only that Git process, this hook's parent, still records.
case $hooks in
  '' | /* | [A-Za-z]:*) ;;
  *)
    if [ "$hook" = post-checkout ] && [ -z "$(printf %s "\${1-1}" | tr -d 0)" ]; then
      git_cwd=$([ "$PPID" -gt 1 ] && { readlink "/proc/$PPID/cwd" 2>/dev/null ||
        lsof -a -p "$PPID" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p'; })
      hooks=\${git_cwd:+"$git_cwd/$hooks"}
    fi ;;
esac
# Whether the repository has its own hook to hand the event to. Not knowing,
# or finding this directory again, would skip it or call this hook forever.
own_hook() {
  if [ -z "$hooks" ] || [ "$hooks" -ef "\${0%/*}" ]; then
    echo "Droid-Shield could not find this repository's hooks, so its $hook hook did not run." >&2
    exit 1
  fi
  [ -x "$hooks/$hook" ]
}
what=
case $hook in
  prepare-commit-msg) what=commit ;;
  pre-push) what=push ;;
esac
mailbox=\${${SHIELD_MAILBOX_ENV}-}
if [ -z "$what" ] || [ -z "$mailbox" ] || [ ! -d "$mailbox" ]; then
  if own_hook; then exec "$hooks/$hook" "$@"; fi
  exit 0
fi
blocked() { echo "Droid-Shield: $1, so this $what is blocked." >&2; exit 1; }
draft=$(mktemp -d "$mailbox/.XXXXXX") || blocked "the review could not start"
request="$mailbox/$hook.\${draft##*/.}"
trap 'rm -rf "$draft" "$request"' EXIT
trap 'exit 1' HUP INT TERM
{
  # MSYS shells, which run Git for Windows hooks, name C: as /c; -W does not.
  printf '%s\\0' "$(pwd -W 2>/dev/null || pwd)"
${GIT_LOCATION_VARIABLES.map((name) => `  printf '${name}=%s\\0' "\${${name}-}"`).join('\n')}
} >"$draft/env" || blocked "the review could not start"
if [ "$hook" = pre-push ]; then
  printf '%s\\0' "$@" >"$draft/args" && cat >"$draft/stdin" ||
    blocked "the review could not start"
fi
mv "$draft" "$request" || blocked "the review could not start"
# Most reviews take tens of milliseconds, and a rebase waits for one per
# pick, so the first ticks are short. Unacknowledged for 10 s: nobody came.
# Droid renews an ack it has written, and one left unchanged for the lease
# means Droid is gone. Time is this hook's own ticks, which a busy machine
# only stretches.
tick=0 quiet=0 limit=10000 seen=
until [ -f "$request/verdict" ]; do
  [ -d "$mailbox" ] || blocked "the command ended before the review answered"
  # An empty or failed read says nothing either way.
  beat=
  read -r beat 2>/dev/null <"$request/ack"
  if [ -n "$beat" ] && [ "$beat" != "$seen" ]; then
    seen=$beat quiet=0 limit=${LEASE_MS}
  fi
  if [ "$quiet" -ge "$limit" ]; then
    [ -n "$seen" ] || blocked "Droid did not pick up the review"
    blocked "Droid stopped before the review answered"
  fi
  tick=$((tick + 1))
  if [ "$tick" -le 10 ]; then
    sleep 0.01
    quiet=$((quiet + 10))
  else
    sleep 0.1
    quiet=$((quiet + 100))
  fi
done
read -r verdict <"$request/verdict"
if [ "$verdict" != allow ]; then
  echo "Droid-Shield blocked this $what; Droid's result says why." >&2
  exit 1
fi
own_hook || exit 0
if [ "$hook" = pre-push ]; then
  "$hooks/$hook" "$@" <"$request/stdin"
else
  "$hooks/$hook" "$@"
fi
`;

const PUSHED_REF = /^\S+ ([0-9a-f]{40}|[0-9a-f]{64}) \S+ \S+$/;
const DELETED_OBJECT = /^0+$/;

// The hook's directory only ever holds this exact script, so it is named by
// its content and written once: an older Droid keeps its own directory. It
// lives under an operational root, the only place the whole-process sandbox
// lets Droid write, but not under temp, whose sweep would leave Git running
// no hooks at all.
async function installShieldHooks(): Promise<string> {
  const digest = createHash('sha256')
    .update(HOOK_SCRIPT)
    .digest('hex')
    .slice(0, 16);
  const dir = getFactoryHomeOperationalPath('cache', 'shield-hooks', digest);
  if (await stat(dir).catch(() => undefined)) return dir;
  const draft = `${dir}.${randomUUID()}`;
  await mkdir(draft, { recursive: true });
  await Promise.all(
    GIT_HOOKS.map(async (name) => {
      const file = path.join(draft, name);
      await writeFile(file, HOOK_SCRIPT);
      await chmod(file, 0o755);
    })
  );
  // Another Droid may have installed the same directory first.
  await rename(draft, dir).catch(async (error: unknown) => {
    await rm(draft, { recursive: true, force: true });
    if (!(await stat(dir).catch(() => undefined))) throw error;
  });
  return dir;
}

// MSYS shells, which run Git for Windows hooks, read forward slashes.
const hookPath = (file: string) =>
  process.platform === 'win32' ? file.replaceAll('\\', '/') : file;

/**
 * Points `core.hooksPath` here for one command, the way `git -c` does:
 * every Git with `core.hooksPath` reads GIT_CONFIG_PARAMETERS, ranks it above
 * GIT_CONFIG_COUNT, applies its entries in order, and passes it on into
 * submodules. A Droid started inside another Droid's command replaces that
 * command's entry, taken out where that Droid put it, as the hook does: with
 * both, the hook would find the outer hooks where it looks for the
 * repository's own.
 */
function hooksPathEnv(
  hooksDir: string,
  inherited: NodeJS.ProcessEnv
): Record<string, string> {
  const entry = `'core.hooksPath=${hookPath(hooksDir).replaceAll("'", "'\\''")}'`;
  const params = inherited.GIT_CONFIG_PARAMETERS ?? '';
  const outer = inherited[SHIELD_CONFIG_ENTRY_ENV];
  const outerInherited = inherited[SHIELD_INHERITED_CONFIG_ENV] ?? '';
  const outerOurs = outerInherited ? `${outerInherited} ${outer}` : outer;
  const kept = (
    outerOurs && params.startsWith(outerOurs)
      ? outerInherited + params.slice(outerOurs.length)
      : params
  ).trim();
  return {
    GIT_CONFIG_PARAMETERS: kept ? `${kept} ${entry}` : entry,
    [SHIELD_CONFIG_ENTRY_ENV]: entry,
    [SHIELD_INHERITED_CONFIG_ENV]: kept,
  };
}

const splitFields = (raw: string) => raw.split('\0').slice(0, -1);

async function readRequest(
  dir: string,
  hook: string,
  readable: (location: string) => boolean
): Promise<ScopedGitCommand[]> {
  const [cwd = '', ...variables] = splitFields(
    await readFile(path.join(dir, 'env'), 'utf8')
  );
  const sent = new Map(
    variables.map((variable) => {
      const separator = variable.indexOf('=');
      return [variable.slice(0, separator), variable.slice(separator + 1)];
    })
  );
  // The command's sandbox can write this file and the scan runs outside it,
  // so only where Git reads from may come from it: a PATH or LD_PRELOAD here
  // would choose the program the scan runs. And each place must be one the
  // sandbox may read, or the findings would tell the command what is there.
  if (!path.isAbsolute(cwd)) {
    throw new Error('the hook sent no working directory');
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  const locations: Array<readonly [source: string, location: string]> = [
    ['cwd', cwd],
  ];
  for (const name of GIT_LOCATION_VARIABLES) {
    const value = sent.get(name);
    if (value) env[name] = value;
    else delete env[name];
    if (!value) continue;
    const values =
      name === 'GIT_ALTERNATE_OBJECT_DIRECTORIES'
        ? value.split(path.delimiter).filter(Boolean)
        : [value];
    locations.push(...values.map((location) => [name, location] as const));
  }
  for (const [source, location] of locations) {
    const resolved = path.resolve(cwd, location);
    if (!readable(resolved)) {
      throw new MetaError(`this command's sandbox cannot read ${resolved}`, {
        source,
      });
    }
  }
  if (hook === 'prepare-commit-msg') {
    return [{ operation: { kind: 'commit' }, cwd, env }];
  }
  const [args, stdin] = await Promise.all([
    readFile(path.join(dir, 'args'), 'utf8'),
    readFile(path.join(dir, 'stdin'), 'utf8'),
  ]);
  const [remote, url] = splitFields(args);
  // Git passes the URL in place of a name when the push names no remote.
  const remoteName = remote && remote !== url ? remote : undefined;
  return stdin.split('\n').flatMap((line) => {
    const sourceRef = PUSHED_REF.exec(line.trim())?.[1];
    // Deleting a ref publishes no content.
    return sourceRef && !DELETED_OBJECT.test(sourceRef)
      ? [{ operation: { kind: 'push', sourceRef, remoteName }, cwd, env }]
      : [];
  });
}

/**
 * The operations Droid-Shield denied in a command and why, for the command's
 * result. Empty when it denied none.
 */
export function describeShieldDenials(denials: readonly string[]): string {
  if (denials.length === 0) return '';
  const [what, them] =
    denials.length === 1
      ? ['a commit or push', 'it']
      : [`${denials.length} commits or pushes`, 'them'];
  return [
    `Droid-Shield blocked ${what} in this command, so Git did not complete ${them}. Whether later steps ran depends on how the command chained them: read the output before reporting the result.`,
    ...denials,
  ].join('\n\n');
}

/**
 * Opens the mailbox one command's Droid-Shield hooks send their commits and
 * pushes to. Reviews run one at a time, in arrival order. A review aborts
 * when its hook gives up or the mailbox closes: the operation it would answer
 * is gone. `readable` says whether the command may read a path; a request
 * naming any other place is denied unreviewed.
 */
export async function openShieldMailbox(
  review: (
    scopes: ScopedGitCommand[],
    signal: AbortSignal
  ) => Promise<HookVerdict>,
  readable: (location: string) => boolean,
  inherited: NodeJS.ProcessEnv = process.env
): Promise<ShieldMailbox> {
  const root = getFactoryHomeOperationalPath('temp', 'shield');
  const hooksDir = await installShieldHooks();
  const hooksEnv = hooksPathEnv(hooksDir, inherited);
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, `${process.pid}-`));
  const held = new Map<string, AbortController>();
  const seen = new Set<string>();
  const denials: string[] = [];
  let queue = Promise.resolve();
  const take = (name: string) => {
    const requestDir = path.join(dir, name);
    const controller = new AbortController();
    const { signal } = controller;
    held.set(name, controller);
    const ack = path.join(requestDir, 'ack');
    void writeFile(ack, '0\n').catch(() => {});
    let beat = 0;
    // Renewed in place: the hook never reads a file emptied for the next
    // write, and a hook that has left gets no file put back.
    const lease = setInterval(() => {
      beat += 1;
      void writeFile(ack, `${beat}\n`, { flag: 'r+' }).catch(() => {});
    }, LEASE_RENEW_MS);
    signal.addEventListener('abort', () => clearInterval(lease));
    queue = queue.then(async () => {
      try {
        if (signal.aborted) return;
        const hook = name.slice(0, name.lastIndexOf('.'));
        const verdict = await readRequest(requestDir, hook, readable)
          .then((scopes) => review(scopes, signal))
          .catch((error: unknown): HookVerdict => ({
            allow: false,
            message: `Droid-Shield could not review this operation: ${error instanceof Error ? error.message : String(error)}`,
          }));
        if (signal.aborted) return;
        if (!verdict.allow) denials.push(verdict.message);
        const draft = path.join(requestDir, '.verdict');
        await writeFile(draft, verdict.allow ? 'allow\n' : 'deny\n');
        await rename(draft, path.join(requestDir, 'verdict'));
      } catch {
        // The hook already gave up; nobody reads this verdict.
      } finally {
        clearInterval(lease);
        held.delete(name);
      }
    });
  };
  // Synchronous, so no request is taken after `close` has aborted the rest.
  const watcher = watch(dir, () => {
    for (const [name, controller] of held) {
      if (!existsSync(path.join(dir, name))) controller.abort();
    }
    try {
      for (const name of readdirSync(dir)) {
        if (name.startsWith('.') || seen.has(name)) continue;
        seen.add(name);
        take(name);
      }
    } catch {
      // The mailbox is gone, and its requests with it.
    }
  });
  watcher.on('error', () => {});
  return {
    env: Object.entries({
      ...hooksEnv,
      [SHIELD_MAILBOX_ENV]: hookPath(dir),
    }).map(([name, value]) => ({ name, value })),
    get holding() {
      return held.size > 0;
    },
    get denials() {
      return denials;
    },
    async close() {
      watcher.close();
      for (const controller of held.values()) controller.abort();
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}
