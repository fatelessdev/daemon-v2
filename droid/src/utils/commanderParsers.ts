import { InvalidArgumentError } from 'commander';

import { expandTilde } from '@factory/runtime/shell/path-expansion';

import type { LaunchPathReader } from '@/utils/types';

import type { Argument, Option } from 'commander';

// Digits only: `parseInt` accepts trailing junk ('2abc' -> 2) and `Number`
// accepts '', whitespace, exponents, and hex, all of which silently change
// what the user asked for.
function parseIntegerOption(
  value: string,
  min: number,
  message: string
): number {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min) {
    throw new InvalidArgumentError(message);
  }
  return parsed;
}

/** Commander option parser for integers >= 1. */
export function parsePositiveInt(value: string): number {
  return parseIntegerOption(value, 1, 'Expected a positive integer.');
}

/** Commander option parser for integers >= 0. */
export function parseNonNegativeInt(value: string): number {
  return parseIntegerOption(value, 0, 'Expected a non-negative integer.');
}

/** As typed, whitespace and `~` included; an empty value names no path. */
export function readLiteralPath(value: string): string | undefined {
  return value === '' ? undefined : value;
}

/**
 * As typed, through `path.resolve`, which reads an empty value as the
 * working directory itself.
 */
export function readResolvedPath(value: string): string {
  return value;
}

/** Trimmed; a blank value names no path. */
export function readTrimmedPath(value: string): string | undefined {
  return value.trim() || undefined;
}

/** With a leading `~` the home directory; an empty value names no path. */
export function readHomePath(value: string): string | undefined {
  return value === '' ? undefined : expandTilde(value);
}

/**
 * Trimmed, with a leading `~` the home directory, as the runtime settings
 * readers read their path; a blank value names no path.
 */
export function readTrimmedHomePath(value: string): string | undefined {
  return readHomePath(value.trim());
}

const declaredReaders = new WeakMap<Option | Argument, LaunchPathReader>();

/**
 * Marks `declaration`, an option or a command argument, as taking a local
 * file or directory path typed against the directory the run was launched
 * from, and returns it. A run can leave that directory before its
 * entrypoint reads the value (`--cwd`, `--worktree`), so dispatch makes
 * every such value absolute first, in the parsed option or the argument the
 * action is handed, every value of a variadic one included, and in the argv
 * a sealed child or an update restart is re-executed with. An unmarked
 * declaration is never rewritten. The value must be the path as typed:
 * dispatch anchors the token, so an argument parser would leave the two
 * disagreeing. `read` is how the declaration's consumer reads the value, so
 * the anchored path is the one it would have opened at the launch
 * directory; a value it reads as no path is left as typed.
 */
export function markLaunchPath<Declaration extends Option | Argument>(
  declaration: Declaration,
  read: LaunchPathReader = readLiteralPath
): Declaration {
  declaredReaders.set(declaration, read);
  return declaration;
}

/**
 * The reader {@link markLaunchPath} marked `declaration` with, or
 * `undefined` when it takes no launch path.
 */
export function launchPathReader(
  declaration: Option | Argument
): LaunchPathReader | undefined {
  return declaredReaders.get(declaration);
}
