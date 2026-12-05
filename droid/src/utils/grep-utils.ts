/**
 * Utility functions for ripgrep operations
 */

import { spawn } from 'child_process';
import os from 'os';
import path from 'path';
import util from 'util';

import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { scrubSecrets } from '@factory/utils/secretScrubber';

import { RIPGREP_DEFAULTS } from '@/utils/constants';
import { RipgrepFailure, RipgrepOutput } from '@/utils/enums';
import { RipgrepError } from '@/utils/errors';
import { ensureRipgrepBinary } from '@/utils/ripgrepEmbedded';

import type { Readable } from 'stream';

const MAX_BUFFER_TRUNCATION_WARNING =
  '\n[Results truncated: output exceeded maximum buffer size. Narrow your search pattern or use glob_pattern/type to filter results.]';

const recordCapNotice = (maxRecords: number) =>
  `\n[Results truncated: only the first ${maxRecords} paths are shown. Narrow the patterns or the folder, or add excludePatterns, to see the rest.]`;

const RIPGREP_EXIT_CODES = {
  SUCCESS: 0,
  NO_MATCHES: 1,
  ERROR: 2,
} as const;

/**
 * Directories ripgrep never lists or searches: VCS metadata that pollutes
 * results and can hold thousands of files. The runner appends these
 * exclusions after every caller glob, so no include or allowRead carve-out
 * can re-include them. A slash-free glob matches the name at any depth
 * (nested repositories, a submodule's `.git` file).
 */
const ALWAYS_EXCLUDED_DIRS = ['.git'] as const;

/**
 * Maximum number of attempts to initialize the ripgrep binary across a
 * session. Prevents a single transient failure (e.g. race condition during
 * extraction, permission blip) from permanently disabling Grep/Glob for the
 * rest of the session and triggering the model to loop on unusable tools.
 */
const MAX_RIPGREP_INIT_ATTEMPTS = 3;

/**
 * Cached ripgrep path.
 *   null      = not yet resolved (retry allowed on next call)
 *   undefined = permanently failed after MAX_RIPGREP_INIT_ATTEMPTS
 *   string    = resolved path
 */
let cachedRipgrepPath: string | undefined | null = null;
let ripgrepInitAttempts = 0;

/**
 * Reset cached ripgrep state. Exported for unit tests only.
 * @internal
 */
export function _resetRipgrepPathCacheForTesting(): void {
  cachedRipgrepPath = null;
  ripgrepInitAttempts = 0;
}

/**
 * Resolve ripgrep path with lazy initialization, caching, and bounded retry
 * on failure. Uses the embedded ripgrep binary from the CLI bundle.
 *
 * On a transient failure the result is **not** cached so that the next call
 * will retry. After {@link MAX_RIPGREP_INIT_ATTEMPTS} total failures the
 * result is cached as `undefined` to avoid unbounded work.
 *
 * Returns undefined if ripgrep cannot be resolved.
 */
export function getRipgrepPath(): string | undefined {
  if (typeof cachedRipgrepPath === 'string') {
    return cachedRipgrepPath;
  }
  // All retries exhausted — permanently failed.
  if (cachedRipgrepPath === undefined) {
    return undefined;
  }

  try {
    cachedRipgrepPath = ensureRipgrepBinary();
    return cachedRipgrepPath;
  } catch (error) {
    ripgrepInitAttempts++;

    if (ripgrepInitAttempts >= MAX_RIPGREP_INIT_ATTEMPTS) {
      logWarn('Failed to initialize ripgrep after max attempts', {
        attempt: `${ripgrepInitAttempts}/${MAX_RIPGREP_INIT_ATTEMPTS}`,
        cause: error,
      });
      cachedRipgrepPath = undefined;
    } else {
      logWarn('Failed to initialize ripgrep, will retry on next call', {
        attempt: `${ripgrepInitAttempts}/${MAX_RIPGREP_INIT_ATTEMPTS}`,
        cause: error,
      });
      // Leave cachedRipgrepPath === null so the next call retries.
    }

    return undefined;
  }
}

/** Resolve ripgrep or throw when initialization retries are unavailable. */
export function requireRipgrepPath(): string {
  const ripgrepPath = getRipgrepPath();
  if (!ripgrepPath) {
    throw new RipgrepError('Ripgrep is unavailable', {
      kind: RipgrepFailure.Unavailable,
      exitCode: null,
      stderr: '',
    });
  }
  return ripgrepPath;
}

const DIAGNOSTIC_LINE_LIMIT = 20;
const DIAGNOSTIC_CHAR_LIMIT = 4_000;

/**
 * ripgrep prints one line per path it could not read or match, so a search
 * over a large unreadable tree can print more than the results. Scrub the
 * complete text first (a cut through a credential leaves a fragment the
 * scrubber no longer recognizes), then keep the head and say what was cut.
 * Every diagnostic the runner returns or throws passes through here.
 */
function sanitizeRipgrepDiagnostics(stderr: string): string {
  const lines = scrubSecrets(stderr)
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '');
  let text = lines.slice(0, DIAGNOSTIC_LINE_LIMIT).join('\n');
  const notices: string[] = [];
  if (text.length > DIAGNOSTIC_CHAR_LIMIT) {
    let cut = DIAGNOSTIC_CHAR_LIMIT;
    const last = text.charCodeAt(cut - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      cut -= 1;
    }
    text = text.slice(0, cut);
    notices.push('\u2026 truncated');
  }
  if (lines.length > DIAGNOSTIC_LINE_LIMIT) {
    notices.push(`\u2026 ${lines.length - DIAGNOSTIC_LINE_LIMIT} more lines`);
  }
  return [text, ...notices].join('\n');
}

const RIPGREP_OUTPUT_FLAGS: Record<RipgrepOutput, string[]> = {
  [RipgrepOutput.Json]: ['--json'],
  [RipgrepOutput.Paths]: ['--null', '--path-separator', '/'],
};

const RIPGREP_RECORD_TERMINATOR: Record<RipgrepOutput, string> = {
  [RipgrepOutput.Json]: '\n',
  [RipgrepOutput.Paths]: '\0',
};

/**
 * The records of a ripgrep stream. ripgrep terminates every record with the
 * output's terminator and that terminator is the only framing: a record's
 * content, even an empty or whitespace-only one, is returned as ripgrep
 * printed it.
 */
export function ripgrepRecords(
  stdout: string,
  output: RipgrepOutput
): string[] {
  const terminator = RIPGREP_RECORD_TERMINATOR[output];
  if (stdout === '') {
    return [];
  }
  return (stdout.endsWith(terminator) ? stdout.slice(0, -1) : stdout).split(
    terminator
  );
}

/**
 * The complete records of a stream Node cut mid-record at maxBuffer. A path
 * listing is complete up to its last NUL. A `--json` stream is complete up
 * to the last file group closed by its `end` record: a file's match and
 * context records are scrubbed together, so an open group could hide the
 * record (a key's closing marker) a rule needs to recognise the ones before.
 */
function completeRecords(stream: string, output: RipgrepOutput): string {
  const terminator = RIPGREP_RECORD_TERMINATOR[output];
  const terminated = stream.slice(0, stream.lastIndexOf(terminator) + 1);
  if (output !== RipgrepOutput.Json) {
    return terminated;
  }
  const records = ripgrepRecords(terminated, output);
  for (let index = records.length - 1; index >= 0; index--) {
    if ((JSON.parse(records[index]!) as { type?: string }).type === 'end') {
      return `${records.slice(0, index + 1).join(terminator)}${terminator}`;
    }
  }
  return '';
}

/**
 * Whether stdout carries at least one result. A `--json` stream holds begin,
 * end and summary records with no match in them.
 */
function hasRipgrepResults(stdout: string, output: RipgrepOutput): boolean {
  const records = ripgrepRecords(stdout, output);
  if (output !== RipgrepOutput.Json) {
    return records.length > 0;
  }
  return records.some(
    (record) => (JSON.parse(record) as { type?: string }).type === 'match'
  );
}

/**
 * Node's `addNumericalSeparator`: a `_` before every third character from
 * the right, exponent included, so `-1e+21` reads `-1e_+21`.
 */
function groupDigits(digits: string): string {
  const start = digits.startsWith('-') ? 1 : 0;
  let end = digits.length;
  let groups = '';
  for (; end >= start + 4; end -= 3) {
    groups = `_${digits.slice(end - 3, end)}${groups}`;
  }
  return digits.slice(0, end) + groups;
}

/**
 * Bun's `ERR_OUT_OF_RANGE`, the error `execFile` throws for a bad option,
 * showing a received number, string or boolean exactly as Bun does.
 */
function outOfRange(
  name: string,
  range: string,
  received: unknown
): RangeError {
  const shown =
    typeof received === 'number' &&
    Number.isInteger(received) &&
    Math.abs(received) > 2 ** 32
      ? groupDigits(String(received))
      : typeof received === 'string'
        ? received
        : util.inspect(received);
  const message = `The value of "${name}" is out of range. It must be ${range}. Received ${shown}`;
  return Object.assign(new RangeError(message), { code: 'ERR_OUT_OF_RANGE' });
}

/**
 * Bun's promisified `execFile`, rebuilt on `spawn` so stdout can be kept only
 * through its first `maxRecords` records. Everything else mirrors `execFile`
 * step for step so the classification in {@link executeRipgrep} sees the same
 * errors, with the same `code`, `killed`, `signal`, `stdout` and `stderr`.
 * Output past the bound is dropped but still counted toward `maxBuffer`, and
 * ripgrep always runs to its own exit: the bound changes what is kept, never
 * how the run ends. `recordsDropped` reports whether any stdout was dropped,
 * on the result and on the rejection alike, so a search that printed exactly
 * `maxRecords` records is not taken for a cut one.
 */
function runRipgrep(
  file: string,
  args: string[],
  options: {
    cwd: string;
    timeout: number;
    maxBuffer: number;
    terminator: string;
    maxRecords: number;
  }
): Promise<{ stdout: string; stderr: string; recordsDropped: boolean }> {
  const { cwd, timeout, maxBuffer, terminator, maxRecords } = options;
  // Bun's checks verbatim, so a value the types exclude, such as null or a
  // string, still fails or passes exactly as it did under execFile.
  if (timeout != null && !(Number.isInteger(timeout) && timeout >= 0)) {
    throw outOfRange('timeout', 'an unsigned integer', timeout);
  }
  if (maxBuffer != null && !(typeof maxBuffer === 'number' && maxBuffer >= 0)) {
    throw outOfRange('options.maxBuffer', 'a positive number', maxBuffer);
  }

  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, timeout, killSignal: 'SIGTERM' });
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    let recordsLeft = maxRecords;
    let recordsDropped = false;
    let killed = false;
    let exited = false;
    let timeoutId: NodeJS.Timeout | null = null;
    let ex: Error | null = null;

    const exitHandler = (
      code: number | null = 0,
      signal: NodeJS.Signals | null = null
    ) => {
      if (exited) return;
      exited = true;
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      const stdout = stdoutChunks.join('');
      const stderr = stderrChunks.join('');
      if (!ex && code === 0 && signal === null) {
        resolve({ stdout, stderr, recordsDropped });
        return;
      }
      const cmd = args.length > 0 ? `${file} ${args.join(' ')}` : file;
      if (!ex) {
        const message = `Command failed: ${cmd}${stderr ? `\n${stderr}` : ''}`;
        ex = Object.assign(new MetaError(message), {
          code:
            code !== null && code < 0 ? util.getSystemErrorName(code) : code,
          killed: child.killed || killed,
          signal,
        });
      }
      reject(Object.assign(ex, { cmd, stdout, stderr, recordsDropped }));
    };

    const kill = () => {
      child.stdout.destroy();
      child.stderr.destroy();
      killed = true;
      try {
        child.kill('SIGTERM');
      } catch (error) {
        ex = error as Error;
        exitHandler();
      }
    };

    if (timeout > 0) {
      timeoutId = setTimeout(() => {
        timeoutId = null;
        kill();
      }, timeout).unref();
    }

    const keepStdout =
      maxRecords === Infinity
        ? (text: string) => {
            stdoutChunks.push(text);
          }
        : (text: string) => {
            let end = 0;
            while (recordsLeft > 0 && end < text.length) {
              const next = text.indexOf(terminator, end);
              if (next === -1) {
                end = text.length;
                break;
              }
              end = next + 1;
              recordsLeft--;
            }
            if (end < text.length) {
              recordsDropped = true;
            }
            if (end > 0) {
              stdoutChunks.push(text.slice(0, end));
            }
          };
    const keepStderr = (text: string) => {
      stderrChunks.push(text);
    };

    const readStream = (
      stream: Readable,
      kind: 'stdout' | 'stderr',
      keep: (text: string) => void
    ) => {
      stream.setEncoding('utf8');
      if (maxBuffer === Infinity) {
        stream.on('data', keep);
        return;
      }
      let totalLen = 0;
      stream.on('data', (chunk: string) => {
        const length = Buffer.byteLength(chunk, 'utf8');
        totalLen += length;
        if (totalLen > maxBuffer) {
          // execFile slices the string by the remaining byte count.
          keep(chunk.slice(0, maxBuffer - (totalLen - length)));
          const message = `${kind} maxBuffer length exceeded`;
          ex = Object.assign(new RangeError(message), {
            code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
          });
          kill();
        } else {
          keep(chunk);
        }
      });
    };
    readStream(child.stdout, 'stdout', keepStdout);
    readStream(child.stderr, 'stderr', keepStderr);

    child.addListener('close', exitHandler);
    child.addListener('error', (error) => {
      ex = error;
      child.stdout.destroy();
      child.stderr.destroy();
      exitHandler();
    });
  });
}

/**
 * Run ripgrep as `rg --no-config <output flags> <args> <runner exclusions>
 * -- <positional>`. The runner owns the configuration, the output format
 * and the exclusions, which come after every caller glob so a later glob
 * cannot re-include what they exclude; the caller passes its flags in
 * `args` and the pattern and paths in `positional`.
 */
export async function executeRipgrep(
  args: string[],
  cwd: string,
  options: {
    /** The operands after `--`: the pattern, if any, then the paths. */
    positional: string[];
    timeout?: number;
    maxBuffer?: number;
    // Dependency injection for testing
    platform?: NodeJS.Platform;
    homeDir?: string;
  } & (
    | {
        /** How stdout is framed; the runner adds the flags and reads the records. */
        output: RipgrepOutput.Paths;
        /**
         * Keep stdout only through its first `maxRecords` paths; a path
         * dropped past the bound is announced in stderr. ripgrep still runs
         * to the end, so overflow, exit-status, timeout and signal outcomes
         * are those of its whole output.
         */
        maxRecords?: number;
      }
    | {
        output: RipgrepOutput.Json;
        // A JSON result is a file's whole begin..end group, which a count of
        // records cannot cut cleanly.
        maxRecords?: never;
      }
  )
): Promise<{ stdout: string; stderr: string; truncated: boolean }> {
  const {
    timeout = RIPGREP_DEFAULTS.TIMEOUT,
    maxBuffer = RIPGREP_DEFAULTS.MAX_BUFFER,
    maxRecords = Infinity,
    output,
    positional,
    platform = process.platform,
    homeDir = os.homedir(),
  } = options;

  if (
    !(
      maxRecords === Infinity ||
      (Number.isInteger(maxRecords) && maxRecords > 0)
    )
  ) {
    throw outOfRange(
      'options.maxRecords',
      'Infinity or a positive integer',
      maxRecords
    );
  }

  const rgPath = getRipgrepPath();

  if (!rgPath) {
    // Only emit the definitive "do not retry" guidance once all init retries
    // are exhausted (cachedRipgrepPath === undefined). On transient failures
    // (cachedRipgrepPath === null) a subsequent call may still succeed, so we
    // keep the message open-ended to let the model retry naturally.
    if (cachedRipgrepPath === undefined) {
      throw new RipgrepError(
        'Ripgrep binary not found and could not be restored after retries. ' +
          'Do NOT retry Grep or Glob tools — they will continue to fail this session. ' +
          'Use the Execute tool with shell commands (e.g. find, grep) as alternatives.',
        {
          kind: RipgrepFailure.Unavailable,
          exitCode: null,
          stderr: '', // stderr is empty since ripgrep wasn't executed
        }
      );
    }
    throw new RipgrepError(
      'Ripgrep binary not found. Initialization failed but retries are still available — subsequent calls may succeed.',
      {
        kind: RipgrepFailure.Unavailable,
        exitCode: null,
        stderr: '', // stderr is empty since ripgrep wasn't executed
      }
    );
  }

  const exclusions: string[] = [...ALWAYS_EXCLUDED_DIRS];

  // On macOS, exclude common system/user folders when running from home
  // directory. Resolved, so a trailing slash or `/.` names the same home.
  if (platform === 'darwin' && path.resolve(cwd) === path.resolve(homeDir)) {
    exclusions.push(
      '.DS_Store',
      '.Trash/**',
      'Library/**',
      'Pictures/**',
      'Music/**',
      'Movies/**'
    );
  }

  // The runner owns every flag: an inherited RIPGREP_CONFIG_PATH could
  // otherwise silence the diagnostics (a config `--no-messages`) or change
  // the output format the executors parse.
  const finalArgs = [
    '--no-config',
    ...RIPGREP_OUTPUT_FLAGS[output],
    ...args,
    ...exclusions.flatMap((pattern) => ['--glob', `!${pattern}`]),
    '--',
    ...positional,
  ];

  // In stderr after the diagnostics, like the maxBuffer notice: parsers
  // consume stdout as records.
  const withRecordCapNotice = (stderr: string, recordsDropped: boolean) =>
    recordsDropped ? stderr + recordCapNotice(maxRecords) : stderr;

  try {
    const result = await runRipgrep(rgPath, finalArgs, {
      cwd,
      timeout,
      maxBuffer,
      terminator: RIPGREP_RECORD_TERMINATOR[output],
      maxRecords,
    });

    return {
      stdout: result.stdout,
      stderr: withRecordCapNotice(
        sanitizeRipgrepDiagnostics(result.stderr || ''),
        result.recordsDropped
      ),
      truncated: false,
    };
  } catch (error: unknown) {
    // Handle different exit codes appropriately
    if (error && typeof error === 'object' && 'code' in error) {
      const errorWithCode = error as {
        code?: number | string | null;
        stderr?: string;
        stdout?: string;
        killed?: boolean;
        signal?: string | null;
        recordsDropped?: boolean;
      };
      const overflowed =
        errorWithCode.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      const stdout = overflowed
        ? completeRecords(errorWithCode.stdout ?? '', output)
        : (errorWithCode.stdout ?? '');
      // A diagnostic line cut short could end in a fragment of a credential
      // the scrubber no longer recognizes.
      const stderrStream = errorWithCode.stderr ?? '';
      const stderr = sanitizeRipgrepDiagnostics(
        overflowed
          ? stderrStream.slice(0, stderrStream.lastIndexOf('\n') + 1)
          : stderrStream
      );

      // maxBuffer exceeded: keep the complete results and say the rest was
      // cut. The notice is emitted via stderr (not stdout) so structured
      // parsers that consume stdout as line-delimited data are not corrupted.
      if (overflowed) {
        if (hasRipgrepResults(stdout, output)) {
          return {
            stdout,
            stderr: stderr + MAX_BUFFER_TRUNCATION_WARNING,
            truncated: true,
          };
        }
        const overflowMessage = 'Search output exceeded the maximum buffer';
        throw new RipgrepError(
          'Ripgrep output exceeded the maximum buffer before any complete result. ' +
            'Narrow the pattern, restrict the search path, or add type/glob_pattern filters, then retry.',
          {
            kind: RipgrepFailure.OutputOverflow,
            exitCode: null,
            stderr,
            cause: error,
            userMessage: overflowMessage,
          }
        );
      }

      // Exit code 1 means "no matches found" which is OK for file listing
      if (errorWithCode.code === RIPGREP_EXIT_CODES.NO_MATCHES) {
        return { stdout: '', stderr: '', truncated: false };
      }

      // When `timeout` elapses execFile kills the child with a signal and
      // reports code=null, which would otherwise fall through below and
      // surface to the model as an opaque "Command failed: ..." error.
      if (errorWithCode.killed === true) {
        const timeoutMessage = `Search timed out after ${Math.round(timeout / 1000)}s`;
        throw new RipgrepError(
          `${timeoutMessage}. ` +
            'Narrow the pattern, restrict the search path, or add type/glob_pattern filters, then retry. ' +
            'For a legitimately heavy search, use Execute to run rg directly because Grep and Glob have fixed timeouts.',
          {
            kind: RipgrepFailure.TimedOut,
            exitCode: null,
            stderr,
            cause: error,
            userMessage: timeoutMessage,
          }
        );
      }

      // Killed by an external signal (OOM killer, manual kill, crash).
      if (typeof errorWithCode.signal === 'string') {
        throw new RipgrepError(
          `Ripgrep was terminated by signal ${errorWithCode.signal}`,
          {
            kind: RipgrepFailure.Signaled,
            exitCode: null,
            stderr,
            cause: error,
          }
        );
      }

      // ripgrep exits 2 once any error occurred, but it keeps searching past
      // a path it cannot read or match and prints what it finds. Argument
      // errors print no results; per-path, ignore-file and match errors keep
      // what ripgrep printed, so the results decide: any result is a partial
      // answer worth returning with the diagnostics, none is a failure.
      if (errorWithCode.code === RIPGREP_EXIT_CODES.ERROR) {
        if (hasRipgrepResults(stdout, output)) {
          return {
            stdout,
            stderr: withRecordCapNotice(
              stderr,
              errorWithCode.recordsDropped === true
            ),
            truncated: false,
          };
        }
        const reportedMessage =
          'Ripgrep reported errors and returned no results';
        throw new RipgrepError(reportedMessage, {
          kind: RipgrepFailure.ReportedErrors,
          exitCode: RIPGREP_EXIT_CODES.ERROR,
          stderr,
          cause: error,
          userMessage: reportedMessage,
        });
      }

      if (
        typeof errorWithCode.code === 'number' &&
        errorWithCode.code > RIPGREP_EXIT_CODES.ERROR
      ) {
        throw new RipgrepError('Ripgrep execution failed', {
          kind: RipgrepFailure.Exited,
          exitCode: errorWithCode.code,
          stderr,
          cause: error,
        });
      }
    }

    // Re-throw other errors
    throw error;
  }
}

/** @public */
export async function listFiles(
  cwd: string,
  options: {
    showHidden?: boolean;
    timeout?: number;
    maxBuffer?: number;
  } = {}
): Promise<string[]> {
  const args = ['--files'];

  if (options.showHidden) {
    args.push('--hidden');
  }

  const { stdout } = await executeRipgrep(args, cwd, {
    positional: ['.'],
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    output: RipgrepOutput.Paths,
  });

  return ripgrepRecords(stdout, RipgrepOutput.Paths).map((file) =>
    file.startsWith('./') ? file.substring(2) : file
  );
}
