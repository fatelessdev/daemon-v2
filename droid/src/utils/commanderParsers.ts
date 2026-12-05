import { InvalidArgumentError, Option } from 'commander';

import { readProtocolVersion } from '@factory/droid-sdk-core/protocol/shared';
import { expandTilde } from '@factory/runtime/shell/path-expansion';

import type { CompoundLaunchPath, LaunchPathReader } from '@/utils/types';

import type { Argument, Command } from 'commander';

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

/**
 * Commander option parser for a `major.minor.patch` protocol version.
 * {@link readProtocolVersion} reads three runs of digits of any length; a
 * typed version must also have every component a safe integer.
 */
export function parseProtocolVersion(value: string): string {
  const parts = readProtocolVersion(value);
  if (!parts?.every(Number.isSafeInteger)) {
    throw new InvalidArgumentError(
      'Expected a protocol version such as 1.376.0.'
    );
  }
  return value;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Commander argument parser for a UUID, lowercased as ids are stored. */
export function parseUuid(value: string): string {
  if (!UUID_PATTERN.test(value)) {
    throw new InvalidArgumentError('Expected a UUID.');
  }

  return value.toLowerCase();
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

/**
 * With a leading `~` the home directory, through `path.resolve`, which
 * reads an empty value as the working directory itself.
 */
export function readResolvedHomePath(value: string): string {
  return expandTilde(value);
}

/**
 * The `<path>` of `<key>=<path>`, with a leading `~` the home directory;
 * a value without a path after the first `=` names no path.
 */
export function readKeyedHomePath(
  value: string
): CompoundLaunchPath | undefined {
  const separator = value.indexOf('=');
  if (separator < 0 || separator === value.length - 1) return undefined;
  return {
    prefix: value.slice(0, separator + 1),
    path: expandTilde(value.slice(separator + 1)),
  };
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
 * action is handed, every value of a variadic or repeatable one included
 * (a repeatable option collects its values into an array), and in the argv
 * a sealed child or an update restart is re-executed with. An unmarked
 * declaration is never rewritten. The value must be the path as typed:
 * dispatch anchors the token, so an argument parser that changes the value
 * would leave the two disagreeing. `read` is how the declaration's consumer
 * reads the value, so the anchored path is the one it would have opened at
 * the launch directory; a value it reads as no path is left as typed.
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

/**
 * The `--settings <path>` declaration every command that takes a runtime
 * overlay shares. A blank value keeps the previous one, or leaves `''` when
 * there is none, which `inheritedSettingsPath` reads as unset; a non-blank
 * value is kept as typed, so launch-path anchoring finds its token.
 *
 * A value that begins with `-` is a usage error: Commander takes the token
 * after `--settings` as its value whatever it spells, `help <command>` is
 * dispatched with a `--help` appended, and the readers of raw argv would
 * read a flag where the parser read a path. `./-x.json` names a file whose
 * name begins with `-`.
 */
export function makeSettingsOption(): Option {
  return markLaunchPath(
    new Option(
      '--settings <path>',
      'Path to runtime settings file merged for this process only'
    ).argParser<string | undefined>((value, previous) => {
      if (value.startsWith('-')) {
        throw new InvalidArgumentError(
          "The path is missing or begins with '-'. For a file whose name does, put ./ before it: ./-x.json"
        );
      }
      return value.trim() === '' ? previous : value;
    }),
    readTrimmedHomePath
  );
}

/** The `--settings` a command runs with: its own, else its nearest parent's. */
export function inheritedSettingsPath(command: Command): string | undefined {
  for (
    let current: Command | null = command;
    current;
    current = current.parent
  ) {
    const value: unknown = current.getOptionValue('settings');
    // Commander stores '' when a required option's parser returns undefined.
    if (typeof value === 'string' && value !== '') return value;
  }
  return undefined;
}
