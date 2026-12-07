import { existsSync, statSync } from 'fs';
import { dirname, basename, resolve } from 'path';

import z from 'zod';

import { ToolExecutionErrorType } from '@factory/common/session';
import {
  GrepSearchCliParams,
  grepContentLineSchema,
  grepSearchResultSchema,
} from '@factory/droid-core/tools/definitions';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import {
  NO_MATCHES_FOUND,
  NO_MATCHING_FILES_FOUND,
} from '@factory/droid-sdk-core/protocol/tools';
import { logWarn } from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';
import { assertNever } from '@factory/utils/errors';
import { scrubToolOutputForSession } from '@/sandbox/hackbotAirgap';

import { isInSideChat } from '@/agent/turnContext';
import { getSandboxService } from '@/services/SandboxService';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import {
  CliClientToolDependencies,
  CliClientSpecificToolDependencies,
} from '@/tools/types';
import { RIPGREP_DEFAULTS } from '@/utils/constants';
import { queueDynamicContext } from '@/utils/dynamicContextDiscovery';
import { RipgrepFailure, RipgrepOutput } from '@/utils/enums';
import { RipgrepError } from '@/utils/errors';
import { executeRipgrep, ripgrepRecords } from '@/utils/grep-utils';
import {
  formatRipgrepDiagnosticsReminder,
  formatSecretRedactionReminder,
} from '@/utils/systemReminderUtils';

const MAX_BUFFER_LABEL = `${RIPGREP_DEFAULTS.MAX_BUFFER / (1024 * 1024)} MB`;

type GrepContentLine = z.infer<typeof grepContentLineSchema>;
// The direct call renders text in ripgrep's own format; a program receives
// the declared paths or records.
type GrepSearchResult = string | z.infer<typeof grepSearchResultSchema>;

/** ripgrep encodes a non-UTF-8 path or line as base64 `bytes` instead of `text`. */
interface RipgrepJsonText {
  text?: string;
  bytes?: string;
}

type RipgrepJsonRecord =
  | { type: 'begin' | 'end' | 'summary' }
  | {
      type: 'match' | 'context';
      data: {
        path: RipgrepJsonText;
        lines: RipgrepJsonText;
        line_number: number;
      };
    };

function ripgrepText(value: RipgrepJsonText): string {
  return (
    value.text ??
    (value.bytes ? Buffer.from(value.bytes, 'base64').toString() : '')
  );
}

/**
 * The match and context records of ripgrep `--json` output, one per line.
 * The text keeps its line terminators as ripgrep read them (a CR before the
 * final LF, or no terminator at the end of a file): the program result drops
 * the terminator, the direct rendering keeps the CR as ripgrep prints it.
 */
function parseRipgrepJsonLines(stdout: string): GrepContentLine[] {
  const records: GrepContentLine[] = [];
  for (const line of ripgrepRecords(stdout, RipgrepOutput.Json)) {
    const record: RipgrepJsonRecord = JSON.parse(line);
    if (record.type !== 'match' && record.type !== 'context') continue;
    records.push({
      path: ripgrepText(record.data.path),
      line: record.data.line_number,
      text: ripgrepText(record.data.lines),
      kind: record.type,
    });
  }
  return records;
}

/**
 * The records as ripgrep's `--no-heading` text prints them: the path first
 * when the target was a directory, `:` after a match and `-` after
 * context, one line per line of a multi-line match with its own number, and
 * `--` between non-contiguous groups when context was requested.
 * The limit bounds the lines shown, separators included.
 */
function renderContentLines(
  records: GrepContentLine[],
  limit: number | undefined,
  format: { paths: boolean; lineNumbers: boolean; context: boolean }
): string {
  const lines: string[] = [];
  let previous: { path: string; nextLine: number } | undefined;
  for (const record of records) {
    const texts = record.text.replace(/\n$/, '').split('\n');
    if (
      format.context &&
      previous &&
      (previous.path !== record.path || previous.nextLine !== record.line)
    ) {
      lines.push('--');
    }
    const separator = record.kind === 'match' ? ':' : '-';
    texts.forEach((text, index) => {
      const path = format.paths ? `${record.path}${separator}` : '';
      const line = format.lineNumbers
        ? `${record.line + index}${separator}`
        : '';
      lines.push(`${path}${line}${text}`);
    });
    previous = { path: record.path, nextLine: record.line + texts.length };
  }
  return lines.slice(0, limit).join('\n');
}

/**
 * Scrub a result's records together, then cut each back out. Scrub rules
 * such as generic-assignment span lines, so a value that arrives in the
 * record after its key is only recognised with the key in view; scrubbing
 * keeps every length, so offsets recover the records. The records are
 * framed before scrubbing because a rule can capture a NUL separator, and a
 * record's own newlines are not splits.
 */
function scrubRecords(texts: string[]): string[] {
  const scrubbed = scrubToolOutputForSession(texts.join('\n'));
  let offset = 0;
  return texts.map((text) => {
    const result = scrubbed.slice(offset, offset + text.length);
    offset += text.length + 1;
    return result;
  });
}

// Only an unexplained failure (external kill, unexpected exit, spawn error)
// is worth a warning; the explained outcomes already reach the model and
// the user through the result.
function warnsAboutFailure(error: RipgrepError | undefined): boolean {
  if (!error) {
    return true;
  }
  switch (error.kind) {
    case RipgrepFailure.Unavailable:
    case RipgrepFailure.Signaled:
    case RipgrepFailure.Exited:
      return true;
    case RipgrepFailure.TimedOut:
    case RipgrepFailure.OutputOverflow:
    case RipgrepFailure.ReportedErrors:
      return false;
    default:
      return assertNever(error.kind);
  }
}

export class GrepSearchCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  GrepSearchResult,
  never,
  GrepSearchCliParams
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: GrepSearchCliParams
  ): AsyncGenerator<DraftToolFeedback<GrepSearchResult>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    const { workingDirectoryFullPath } = dependencies;
    const { pattern, path, ...options } = parameters;

    // Use path parameter if provided, otherwise use working directory
    const searchPath = path || workingDirectoryFullPath;

    if (!pattern) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: 'Missing required pattern parameter',
        userError: 'Pattern is required',
      };
      return;
    }

    await getSpaceSyncService().refreshForRead([
      resolve(workingDirectoryFullPath, searchPath),
    ]);

    try {
      // Build ripgrep command based on options. An inherited ripgrep config
      // can add `--pre`, which runs a program on every searched file, so a
      // side chat ignores it.
      const isSideChat =
        dependencies.sessionExecutionContext?.isSideChat ?? isInSideChat();
      const grepArgs = isSideChat ? ['--no-config'] : [];

      // Content comes back as records whatever the caller: text has no
      // framing, so neither scrubbing nor an overflow cut can see where a
      // match ends.
      const output =
        options.output_mode === 'content'
          ? RipgrepOutput.Json
          : RipgrepOutput.Paths;
      const withContext = Boolean(
        options.context || options.context_before || options.context_after
      );

      // Output mode
      if (options.output_mode === 'content') {
        if (options.context) {
          grepArgs.push('--context', String(options.context));
        } else {
          if (options.context_before) {
            grepArgs.push('--before-context', String(options.context_before));
          }
          if (options.context_after) {
            grepArgs.push('--after-context', String(options.context_after));
          }
        }
      } else {
        // Default: only return filenames
        grepArgs.push('--files-with-matches');
      }

      // Core flags
      grepArgs.push('--hidden'); // Search hidden files and directories

      // Search options
      if (options.case_insensitive) {
        grepArgs.push('--ignore-case');
      }

      if (options.type) {
        // Map common file type aliases to valid ripgrep types
        const typeMapping: Record<string, string> = {
          tsx: 'ts',
          jsx: 'js',
        };
        const mappedType = typeMapping[options.type] || options.type;
        grepArgs.push('--type', mappedType);
      }

      for (const glob of [options.glob_pattern ?? []].flat()) {
        if (glob) grepArgs.push('--glob', glob);
      }

      // Auto-enable multiline mode when pattern contains literal newline characters.
      // Models frequently include literal newlines in regex patterns, causing ripgrep
      // to fail without --multiline. This makes the fix transparent to the model.
      if (options.multiline || pattern.includes('\n')) {
        grepArgs.push('--multiline');
        grepArgs.push('--multiline-dotall');
      }

      // Use ripgrep's hybrid regex engine: defaults to the linear-time Rust engine
      // and only routes to PCRE2 when a pattern needs it. LLMs frequently emit
      // patterns valid in JS/PCRE but rejected by the strict Rust engine (over-
      // escaped quotes like \", lookarounds, literal `{`); auto handles those
      // transparently with no measurable perf cost on patterns that already work.
      grepArgs.push('--engine', 'auto');

      // Fixed string mode (literal search, no regex interpretation)
      if (options.fixed_string) {
        grepArgs.push('--fixed-strings');
      }

      // One limit for ripgrep (--max-count, per file) and for the result
      // (overall): a positive fraction rounds down but never to zero, which
      // would hide the match ripgrep was asked for. The schema accepts any
      // number, so a limit that is not finite means none.
      const requestedLimit = Number.isFinite(options.head_limit)
        ? options.head_limit
        : undefined;
      const headLimit =
        requestedLimit !== undefined && requestedLimit > 0
          ? Math.max(1, Math.floor(requestedLimit))
          : undefined;

      // Limit results to prevent stdout buffer overflow on large repos.
      // --max-count limits matching lines per file, reducing total output.
      if (options.output_mode === 'content') {
        // Omitted: 500 matches per file bounds the output size. Zero or
        // negative: one, the smallest count ripgrep accepts.
        const maxCount = headLimit ?? (requestedLimit === undefined ? 500 : 1);
        grepArgs.push('--max-count', String(maxCount));
      }

      // Exclude denyRead entries and re-include allowRead carve-outs.
      // In ripgrep, later globs override earlier ones, so allow re-includes
      // take precedence over the deny exclusions. The credential floor
      // (denyFloor) is emitted last so it is non-overridable by allowRead.
      const { deny, allow, denyFloor } =
        getSandboxService().getReadSubtreeGlobs(searchPath);
      for (const subtree of deny) {
        grepArgs.push('--glob', `!${subtree}`);
        grepArgs.push('--glob', `!${subtree}/**`);
      }
      for (const subtree of allow) {
        grepArgs.push('--glob', subtree);
        grepArgs.push('--glob', `${subtree}/**`);
      }
      for (const subtree of denyFloor) {
        grepArgs.push('--glob', `!${subtree}`);
        grepArgs.push('--glob', `!${subtree}/**`);
      }

      // Determine if searchPath is a file or directory
      let cwd = searchPath;
      let targetPath = '.';

      // Validate the path exists before using it
      if (!existsSync(searchPath)) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          llmError: `Path does not exist: ${searchPath}`,
          userError: `The specified search path '${searchPath}' does not exist`,
        };
        return;
      }

      // Now safe to check stats
      const stats = statSync(searchPath);
      if (stats.isFile()) {
        // If it's a file, use its directory as cwd and the file as target
        cwd = dirname(searchPath);
        targetPath = basename(searchPath);
      } else if (stats.isDirectory()) {
        // If it's a directory, search recursively in it
        cwd = searchPath;
        targetPath = '.';
      } else {
        // Not a file or directory (e.g., device, socket, etc.)
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          llmError: `Path is not a regular file or directory: ${searchPath}`,
          userError: `The specified path '${searchPath}' is not a valid file or directory`,
        };
        return;
      }

      // Use the shared executeRipgrep function (uses 20MB default maxBuffer from grep-utils)
      const { stdout, stderr, truncated } = await executeRipgrep(
        grepArgs,
        cwd,
        {
          positional: [pattern, targetPath],
          timeout: 30000,
          output,
        }
      );
      const diagnostics = formatRipgrepDiagnosticsReminder(stderr);

      // A program takes the list as complete, where a reader sees the
      // notice beside the text: a cut list is refused with the remedy.
      if (dependencies.programmaticExecution && truncated) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          llmError: `Grep matched more than the ${MAX_BUFFER_LABEL} ripgrep buffer holds, so the list would be incomplete. Narrow the pattern or path, add type or glob_pattern, or lower head_limit.`,
          userError: `Grep results exceeded the ${MAX_BUFFER_LABEL} output buffer`,
        };
        return;
      }

      // Every record is scrubbed before the limit cuts the result: a rule can
      // need a later record (a key's closing marker) to recognise an earlier
      // one. The reminder speaks only for what is shown: a mask past the line
      // limit, or in a path the format omits, is none.
      let value: GrepSearchResult;
      let redacted: boolean;
      if (options.output_mode === 'content') {
        const records = parseRipgrepJsonLines(stdout);
        const texts = scrubRecords(records.map((record) => record.text));
        const shown = records.slice(0, headLimit).map((record, index) => ({
          ...record,
          path: scrubToolOutputForSession(record.path),
          text: texts[index]!,
        }));
        const format = {
          paths: targetPath === '.',
          lineNumbers: options.line_numbers === true,
          context: withContext,
        };
        const rendered = renderContentLines(shown, headLimit, format);
        redacted =
          rendered !==
          renderContentLines(records.slice(0, headLimit), headLimit, format);
        // The terminator is measured on the line ripgrep read: the scrubber
        // keeps every length but can mask a CR inside a secret.
        value = dependencies.programmaticExecution
          ? shown.map((record, index) => ({
              ...record,
              path: resolve(cwd, record.path),
              text: record.text.slice(
                0,
                records[index]!.text.replace(/\r?\n$/, '').length
              ),
            }))
          : shown.length === 0
            ? NO_MATCHES_FOUND
            : rendered;
      } else {
        const paths = ripgrepRecords(stdout, output);
        const shown = scrubRecords(paths).slice(0, headLimit);
        redacted = shown.some((file, index) => file !== paths[index]);
        value = dependencies.programmaticExecution
          ? shown.map((file) => resolve(cwd, file))
          : shown.length === 0
            ? NO_MATCHING_FILES_FOUND
            : shown.join('\n');
      }

      // A search seeds discovery for its search root only: a directory's
      // rules load when the model works in it (Read, LS, Edit, Create,
      // ApplyPatch), not when a search merely lists its files. Execute
      // queues nothing: it has no working-directory parameter, so files its
      // commands reach outside the session working directory get no
      // discovery here — an accepted gap.
      await queueDynamicContext({
        touchedDirs: [resolve(cwd)],
        scopedAllowReadPaths: dependencies.sandboxScopedReadPaths,
      });

      const llmReminders = [
        ...(diagnostics ? [diagnostics] : []),
        ...(redacted && !dependencies.programmaticExecution
          ? [formatSecretRedactionReminder()]
          : []),
      ];
      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value,
        ...(llmReminders.length > 0 ? { llmReminders } : {}),
      };
    } catch (error) {
      const ripgrepError = error instanceof RipgrepError ? error : undefined;
      // Neither the cause chain nor the message of a RipgrepError is logged:
      // execFile inlines the command line and the message inlines stderr,
      // both of which can carry the pattern.
      if (warnsAboutFailure(ripgrepError)) {
        logWarn(
          '[Tool] Failed to execute grep search',
          ripgrepError
            ? {
                exitCode: ripgrepError.exitCode,
                errorMessage: ripgrepError.outcome,
              }
            : { cause: error }
        );
      }

      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType:
          ripgrepError?.kind === RipgrepFailure.ReportedErrors
            ? ToolExecutionErrorType.InvalidParameterLLMError
            : ToolExecutionErrorType.ToolInternalError,
        llmError: error instanceof Error ? error.message : 'Unknown error',
        userError: ripgrepError?.userMessage ?? 'Failed to search files',
      };
    }
  }
}
