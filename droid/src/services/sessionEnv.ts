import { createHash, randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';

import { writeFileSync } from 'atomically';
import shellQuote from 'shell-quote';

import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';
import { validateSessionId } from '@factory/runtime/session-paths';
import { runShellProbe, withWorkloadCgroup } from '@factory/runtime/shell';
import { isPathEqualOrDescendant } from '@factory/runtime/shell/path-comparison';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { TOOL_CHILD_RUNTIME_SETTINGS_ENV_KEYS } from '@/sandbox/env';
import { HookSide } from '@/services/enums';
import { handlerKey } from '@/services/hook-matching';
import { getSettingsService } from '@/services/SettingsService';
import type { SessionEnvRoots } from '@/services/types';

import type { HookCommand } from '@factory/common/settings';

/**
 * A saved part is `<run>-<position>-<handler><side>.sh`: sorting by name
 * orders runs oldest first and each run in hook order, and the handler key
 * with the side letter ties a rerun to the part it replaces. The letter says
 * which side's stage root the part was read from: the organization's run of
 * a handler and a member's are two commands with a part each, so a member
 * level's copy of a handler never replaces the organization's part.
 */
const SAVED_PART_NAME = /^(\d{16})-\d{4}-([0-9a-f]{16}[om])\.sh$/;
const SIDE_LETTERS = {
  [HookSide.Org]: 'o',
  [HookSide.Member]: 'm',
} as const satisfies Record<HookSide, string>;
const HOOK_SIDES = Object.values(HookSide);

/** `staged` is `<position>-<handler><side>`. */
const savedPartName = (run: number, staged: string) =>
  `${String(run).padStart(16, '0')}-${staged}.sh`;

/**
 * How long a replaced part outlives the write of its replacement: a command
 * composed before that write names the part by path until its shell opens
 * it. Measured from the write, not the run's start, since a hook can run
 * for longer than this.
 */
const REPLACED_PART_RETENTION_MS = 60 * 60 * 1000;

let lastRun = 0;

interface SavedPart {
  name: string;
  run: number;
  /** The handler key and the side letter: whose command the part is. */
  key: string;
  side: HookSide;
}

/**
 * Whether sessions have a sourced environment on this platform. PowerShell
 * cannot source a part, so on Windows droid still reads the one file of a
 * SessionStart run into its own environment and nothing here runs: no stage,
 * no saved part, no sandbox root, and a command runs as written. Elsewhere
 * the saved parts are the session's environment: each command's shell
 * sources them ({@link sourceSessionEnv}), and droid's own environment
 * holds what they export as of the session's last SessionStart run
 * ({@link readSessionEnvExports}).
 */
export function sourcesSessionEnv(): boolean {
  return process.platform !== 'win32';
}

/**
 * Every session's CLAUDE_ENV_FILE output, one directory per session. It
 * outlives the process, so a resumed session keeps its environment.
 */
export function getSessionEnvRoot(): string {
  return getFactoryHomeOperationalPath('state', 'session-env');
}

/**
 * Where one side's SessionStart commands write their CLAUDE_ENV_FILE before
 * it is saved. No root is inside another, so a sandbox can deny each without
 * the others: a member's command never writes where an org command's file
 * is read from. Under `temp`, whose sweep at shutdown reclaims the stage of
 * a run that never settled.
 */
export function getSessionEnvStageRoot(side: HookSide): string {
  return getFactoryHomeOperationalPath('temp', `session-env-stage-${side}`);
}

/** The root as a real directory; a symlink could alias another root. */
function readSessionEnvRoot(root: string): string {
  if (!fs.lstatSync(root).isDirectory()) {
    throw new MetaError('Session environment root is not a directory', {
      path: root,
    });
  }
  return fs.realpathSync(root);
}

/**
 * The roots as distinct real directories, none inside another: a deny on one
 * must never cover another, nor be lifted along with it.
 */
function verifySessionEnvRoots(): SessionEnvRoots {
  const savedRoot = readSessionEnvRoot(getSessionEnvRoot());
  const stageRoots = {
    [HookSide.Org]: readSessionEnvRoot(getSessionEnvStageRoot(HookSide.Org)),
    [HookSide.Member]: readSessionEnvRoot(
      getSessionEnvStageRoot(HookSide.Member)
    ),
  };
  const roots = [savedRoot, ...Object.values(stageRoots)];
  roots.forEach((root, index) => {
    const overlapped = roots.find(
      (other, otherIndex) =>
        otherIndex !== index && isPathEqualOrDescendant(root, other)
    );
    if (overlapped !== undefined) {
      throw new MetaError('Session environment roots overlap', {
        path: root,
        targetPath: overlapped,
      });
    }
  });
  return { savedRoot, stageRoots };
}

/**
 * Creates each missing root, readable only by its owner, and verifies them
 * all. A link or a file found at a root is replaced: a SessionStart
 * command may write its side's stage root, and a sandbox leaves an empty
 * file where a root it denies was missing. The entry itself is removed,
 * never what a link points at. A directory found at a root is kept as it
 * is, whatever its mode.
 */
export function ensureSessionEnvRoots(): SessionEnvRoots {
  for (const root of [
    getSessionEnvRoot(),
    ...HOOK_SIDES.map(getSessionEnvStageRoot),
  ]) {
    const entry = fs.lstatSync(root, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) fs.unlinkSync(root);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  }
  return verifySessionEnvRoots();
}

/**
 * A directory of its own for one side of one SessionStart run, directly
 * under that side's stage root.
 */
export function createSessionEnvStage(side: HookSide): string {
  const stage = path.join(getSessionEnvStageRoot(side), randomUUID());
  fs.mkdirSync(stage, { mode: 0o700 });
  return stage;
}

/**
 * The side of a stage: that of the stage root droid placed it under, so
 * nothing a command writes chooses it.
 */
export function getSessionEnvStageSide(stage: string): HookSide {
  const root = path.dirname(stage);
  const side = HOOK_SIDES.find((each) => getSessionEnvStageRoot(each) === root);
  if (!side) {
    throw new MetaError('Session environment stage is not under a stage root', {
      path: stage,
    });
  }
  return side;
}

/** The file is sourced as shell code, so its path must stay under the root. */
function getSessionEnvDirectory(sessionId: string): string {
  const root = getSessionEnvRoot();
  const directory = path.join(root, sessionId);
  if (!validateSessionId(sessionId) || path.dirname(directory) !== root) {
    throw new MetaError('Session id leaves the session environment directory');
  }
  return directory;
}

/**
 * Whether a session's directory exists. It must be a real directory: a link
 * there could alias any other directory.
 */
function realDirectoryExists(directory: string): boolean {
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) {
    throw new MetaError('Session environment directory is not a directory', {
      path: directory,
    });
  }
  return stat !== undefined;
}

/**
 * What a read of a listed entry finds, or undefined once another process has
 * removed it.
 */
function unlessRemoved<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * A file's bytes, or undefined when it does not exist. Only a regular file
 * that is the path's own entry is read, which a symlink's target never is:
 * a hook can leave a link to another file where its CLAUDE_ENV_FILE belongs.
 * A hard link there is read like the file it is, since how many names a file
 * has cannot be settled against a process that links and unlinks it. The
 * directories above the file are not checked.
 */
function readRegularFile(file: string): Buffer | undefined {
  let descriptor: number;
  try {
    // Where the platform can refuse them at the open, a link is not followed
    // and a FIFO does not hold the open. Windows defines neither flag.
    descriptor = fs.openSync(
      file,
      fs.constants.O_RDONLY +
        (fs.constants.O_NOFOLLOW ?? 0) +
        (fs.constants.O_NONBLOCK ?? 0)
    );
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const opened = fs.fstatSync(descriptor, { bigint: true });
    const entry = fs.lstatSync(file, { bigint: true });
    if (
      !opened.isFile() ||
      entry.ino !== opened.ino ||
      entry.dev !== opened.dev
    ) {
      throw new MetaError('Session environment file is not a regular file', {
        path: file,
      });
    }
    return fs.readFileSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function listSavedParts(directory: string): SavedPart[] {
  if (!realDirectoryExists(directory)) return [];
  const entries =
    unlessRemoved(() => fs.readdirSync(directory, { withFileTypes: true })) ??
    [];
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort()
    .flatMap((name) => {
      const match = SAVED_PART_NAME.exec(name);
      if (!match) return [];
      const side = match[2].endsWith(SIDE_LETTERS[HookSide.Org])
        ? HookSide.Org
        : HookSide.Member;
      return [{ name, run: Number(match[1]), key: match[2], side }];
    });
}

/**
 * Each command's part from its newest run, in sourcing order. An older run
 * that finishes after a newer one may still write its part; it is never
 * sourced.
 */
function currentParts(parts: readonly SavedPart[]): SavedPart[] {
  const newest = new Map(parts.map((part) => [part.key, part]));
  return parts.filter((part) => newest.get(part.key) === part);
}

/** Readers never see a partial file, and on POSIX other users never see it. */
function writePart(directory: string, name: string, content: Buffer): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  realDirectoryExists(directory);
  writeFileSync(path.join(directory, name), content, { mode: 0o600 });
}

/**
 * Removes each part with a replacement written longer ago than the
 * retention.
 */
function reclaimReplacedParts(directory: string): void {
  const cutoff = Date.now() - REPLACED_PART_RETENTION_MS;
  const parts = listSavedParts(directory);
  const writtenBeforeCutoff = (part: SavedPart): boolean =>
    (unlessRemoved(() => fs.lstatSync(path.join(directory, part.name)))
      ?.mtimeMs ?? Infinity) <= cutoff;
  for (const part of parts) {
    if (
      parts.some(
        (other) =>
          other.key === part.key &&
          other.run > part.run &&
          writtenBeforeCutoff(other)
      )
    ) {
      fs.rmSync(path.join(directory, part.name), { force: true });
    }
  }
}

/**
 * Orders one SessionStart run against the others: taken at launch, so a run
 * that finishes after one launched later cannot replace that run's parts.
 * One process numbers its runs in launch order. Another process's runs are
 * placed among them by the wall clock at launch: a clock set back between
 * two launches orders them the other way, and a process started after it was
 * set back numbers its runs below the parts already saved until the clock
 * passes them.
 */
export function startSessionEnvRun(): number {
  lastRun = Math.max(Date.now() * 1000, lastRun + 1);
  return lastRun;
}

/**
 * The handler half of a part's key: what dispatch runs the handler as, so
 * a handler configured in several groups or settings files has one part per
 * side, as it has one run.
 */
function partKey({ pluginId: _pluginId, ...handler }: HookCommand): string {
  return createHash('sha256')
    .update(handlerKey(handler))
    .digest('hex')
    .slice(0, 16);
}

/**
 * The CLAUDE_ENV_FILE name of each command in a matched batch: its position
 * in the batch, then the handler half of its part's key.
 */
export function getSessionEnvPartNames(
  matched: readonly HookCommand[]
): string[] {
  return matched.map(
    (hook, index) => `${String(index).padStart(4, '0')}-${partKey(hook)}.sh`
  );
}

/**
 * Saves each successful command's CLAUDE_ENV_FILE as that command's part, on
 * the side of the stage it was read from. A command that wrote nothing keeps
 * its part, so a hook clears a variable with `unset`. Commands that did not
 * run or failed keep theirs too, so a rerun of one command never drops what
 * another saved; so does a command whose env file is not a regular file.
 * Returns how many parts it saved.
 */
export function saveSessionEnvParts(
  sessionId: string,
  run: number,
  envFiles: readonly string[]
): number {
  if (envFiles.length === 0) return 0;
  const directory = getSessionEnvDirectory(sessionId);
  const saved = listSavedParts(directory);
  const parts = envFiles.flatMap((envFile) => {
    const side = getSessionEnvStageSide(path.dirname(envFile));
    const name = savedPartName(
      run,
      path.basename(envFile, '.sh') + SIDE_LETTERS[side]
    );
    const match = SAVED_PART_NAME.exec(name);
    if (!match) {
      throw new MetaError('CLAUDE_ENV_FILE is not named as a session part');
    }
    if (saved.some((part) => part.key === match[2] && part.run > run)) {
      return [];
    }
    try {
      const content = readRegularFile(envFile);
      return content?.length ? [{ name, content }] : [];
    } catch (error) {
      // The command owns its env file, so whatever it left there fails that
      // command alone; any other error is a bug and aborts the save.
      const code = getErrorCode(error);
      if (code === undefined && !(error instanceof MetaError)) throw error;
      logWarn(
        '[Tool] Session environment file refused; its command keeps its previous part',
        { sessionId, reason: code ?? 'not_regular' }
      );
      return [];
    }
  });
  for (const { name, content } of parts) writePart(directory, name, content);
  reclaimReplacedParts(directory);
  return parts.length;
}

/**
 * A session without parts of its own starts from the current parts of the
 * one it continues: a compacted, handed-off, or Task child keeps its
 * parent's environment. The copy is a baseline, saved below every run in
 * the source's order with each part's side, so a run of the session's own
 * replaces a copied part as it would one of its own.
 */
export function inheritSessionEnv(
  sessionId: string,
  parentSessionId: string
): void {
  const directory = getSessionEnvDirectory(sessionId);
  if (listSavedParts(directory).length > 0) return;
  const parentDirectory = getSessionEnvDirectory(parentSessionId);
  currentParts(listSavedParts(parentDirectory)).forEach((part, position) => {
    const content = readRegularFile(path.join(parentDirectory, part.name));
    if (!content) return;
    const staged = `${String(position).padStart(4, '0')}-${part.key}`;
    writePart(directory, savedPartName(0, staged), content);
  });
}

/**
 * The session's current parts from the sides whose hooks run now. A part
 * saved while its side's hooks ran is left out for as long as the policy
 * keeps that side's hooks from running.
 */
function listCurrentPartPaths(sessionId: string | undefined): string[] {
  if (!sessionId) return [];
  const directory = getSessionEnvDirectory(sessionId);
  const parts = currentParts(listSavedParts(directory));
  if (parts.length === 0) return [];
  const running = getSettingsService().getRunningHookSides();
  return parts
    .filter((part) => running[part.side])
    .map((part) => path.join(directory, part.name))
    .filter((partPath) =>
      fs.lstatSync(partPath, { throwIfNoEntry: false })?.isFile()
    );
}

const SHELL_IDENTIFIER = /^[A-Za-z_]\w*$/;

/** The shell variable that holds an override's inherited value while the parts run. */
const savedOverride = (name: string): string => `__droid_${name}`;

/**
 * Runs the session's saved parts ahead of the command, as Claude Code runs
 * CLAUDE_ENV_FILE before each shell command: they are shell code, so only the
 * command's own shell can apply them. Each part is sourced on its own, by
 * path, so one part's syntax error cannot drop another's exports and no value
 * reaches the launch arguments. Each part's standard error is discarded: bash
 * quotes a line it rejects, value included, and a command's output goes to
 * the model. The command's own variables (`overrideNames`: the session, an
 * automation run's context and droid, and the variables the sandbox names as
 * set for the command) are restored after the parts from the values the
 * shell inherited, so a part that exports or unsets one changes nothing the
 * command sees. A part is shell code in the command's shell all the same: one
 * that marks such a variable or a runtime-settings marker read-only, assigns
 * the variable holding an inherited value, or replaces `export` or `unset`
 * with a function or `enable -n`, keeps its own value, and one that unsets
 * the variable holding an inherited value leaves the command's variable
 * empty. The reserved runtime-settings markers, which no tool child
 * inherits, are unset last. The shell itself starts without the exports
 * droid holds in its own environment ({@link readSessionEnvExports}), so a
 * part applies once, and only while its side's hooks run.
 * Where {@link sourcesSessionEnv} is false the command comes back as written.
 */
export function sourceSessionEnv(
  command: string,
  sessionId: string | undefined,
  overrideNames: readonly string[]
): string {
  if (!sourcesSessionEnv()) return command;
  // The names are spliced into shell code.
  for (const name of overrideNames) {
    if (!SHELL_IDENTIFIER.test(name)) {
      throw new MetaError('Override name is not a shell identifier');
    }
  }
  const partPaths = listCurrentPartPaths(sessionId);
  if (partPaths.length === 0) return command;
  // `${N-}` and `${__droid_N-}` because `set -u`, from a startup file or a
  // part, would end the shell on an unset one. The restore is one quoted word
  // because `set -k` takes a bare `N=value` as an assignment for `export`,
  // which then lists every exported variable.
  const prefix = [
    ...overrideNames.map((name) => `${savedOverride(name)}=\${${name}-}`),
    ...partPaths.map(
      (partPath) => `. ${shellQuote.quote([partPath])} 2>/dev/null`
    ),
    ...overrideNames.map(
      (name) => `export "${name}=\${${savedOverride(name)}-}"`
    ),
    `unset ${[
      ...overrideNames.map(savedOverride),
      ...TOOL_CHILD_RUNTIME_SETTINGS_ENV_KEYS,
    ].join(' ')}`,
  ];
  // One line however many parts there are, so the line numbers bash reports
  // for the command are always one more than its own. The line has run
  // before the command is parsed, so an alias a part defines applies to it
  // once the part turns on `expand_aliases`.
  return `${prefix.join('; ')}\n${command}`;
}

/**
 * The variables no part gives droid besides the command's own: the reserved
 * runtime-settings markers, the ones a shell sets for itself, and the ones
 * that locate droid's home, where the session's parts are saved.
 */
const DROID_OWNED_NAMES: ReadonlySet<string> = new Set([
  ...TOOL_CHILD_RUNTIME_SETTINGS_ENV_KEYS,
  '_',
  'OLDPWD',
  'PWD',
  'SHLVL',
  'HOME',
  'FACTORY_HOME_OVERRIDE',
]);

/** How long droid's own run of the parts may take. */
const EXPORTS_READ_TIMEOUT_MS = 5_000;

/** Past the largest environment any host lets a process be spawned with. */
const EXPORTS_READ_MAX_BYTES = 8 * 1024 * 1024;

/** Printed once every export is, so a read cut short is never taken as complete. */
const EXPORTS_READ_END = '__droid_exports_end';

/**
 * What the session's parts export over `shell.env`, for droid's own
 * environment: later hooks, apiKeyHelper, MCP servers and droid itself read
 * a SessionStart hook's exports there, where a command gets them from the
 * parts. Runs the parts once in `shell`, the shell droid gives a command
 * with the command's own variables (`overrideNames`) in `shell.env`, each
 * part sourced on its own by path as {@link sourceSessionEnv} sources them,
 * with its output discarded. Bash then prints its exported variables itself:
 * an exported value past the host's exec limits would fail an `env`. Holds
 * each name the parts export with a value `shell.env` does not have, bar
 * `overrideNames` and {@link DROID_OWNED_NAMES}; a part's `unset`, alias or
 * function reaches commands alone. Empty where {@link sourcesSessionEnv} is
 * false and for a session without parts. Undefined for a read that did not
 * finish: the shell could not run, a part ended it, or it outlived
 * {@link EXPORTS_READ_TIMEOUT_MS} or `signal`, which kill its process group.
 */
export async function readSessionEnvExports(
  sessionId: string,
  overrideNames: readonly string[],
  shell: { file: string; env: NodeJS.ProcessEnv; cwd: string },
  signal: AbortSignal
): Promise<Map<string, string> | undefined> {
  const exports = new Map<string, string>();
  if (!sourcesSessionEnv()) return exports;
  const partPaths = listCurrentPartPaths(sessionId);
  if (partPaths.length === 0) return exports;
  const script = [
    ...partPaths.map(
      (partPath) => `. ${shellQuote.quote([partPath])} >/dev/null`
    ),
    // `${!N-}` because a part's `set -u` would end the shell on a variable
    // exported without a value.
    `compgen -e | while IFS= read -r __droid_name; do printf '%s=%s\\0' "$__droid_name" "\${!__droid_name-}"; done`,
    `printf '%s' ${EXPORTS_READ_END}`,
  ].join('; ');
  // A startup file is no part: it would run ahead of the workload placement,
  // and droid would take what it exports for the parts' exports.
  const { BASH_ENV: _startupFile, ...env } = shell.env;
  let entries: string[] = [];
  let cause: unknown;
  try {
    const output = await runShellProbe(
      shell.file,
      ['-c', withWorkloadCgroup(script)],
      {
        env,
        cwd: shell.cwd,
        timeoutMs: EXPORTS_READ_TIMEOUT_MS,
        maxOutputBytes: EXPORTS_READ_MAX_BYTES,
        abortSignal: signal,
        killDescendants: true,
      }
    );
    entries = output.toString('utf8').split('\0');
  } catch (error) {
    cause = error;
  }
  if (entries.pop() !== EXPORTS_READ_END) {
    logWarn('[Tool] Session environment exports not read', {
      sessionId,
      ...(cause === undefined ? { reason: 'unfinished' } : { cause }),
    });
    return undefined;
  }
  const owned = new Set([...overrideNames, ...DROID_OWNED_NAMES]);
  for (const entry of entries) {
    const separator = entry.indexOf('=');
    const name = entry.slice(0, separator);
    const value = entry.slice(separator + 1);
    if (separator > 0 && !owned.has(name) && shell.env[name] !== value) {
      exports.set(name, value);
    }
  }
  return exports;
}
