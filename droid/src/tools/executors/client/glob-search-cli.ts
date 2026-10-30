import { existsSync, statSync } from 'fs';
import { resolve } from 'path';

import z from 'zod';

import { ToolExecutionErrorType } from '@factory/common/session';
import {
  globSearchCliToolSchema,
  globSearchResultSchema,
} from '@factory/droid-core/tools/definitions';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { ToolAbortError } from '@factory/logging/errors';

import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import {
  CliClientToolDependencies,
  CliClientSpecificToolDependencies,
} from '@/tools/types';
import { queueDynamicContext } from '@/utils/dynamicContextDiscovery';
import { RipgrepFailure, RipgrepOutput } from '@/utils/enums';
import { RipgrepError } from '@/utils/errors';
import { executeRipgrep, ripgrepRecords } from '@/utils/grep-utils';
import { formatRipgrepDiagnosticsReminder } from '@/utils/systemReminderUtils';

const MAX_GLOB_RESULTS = 1000;

// Some models send an array argument as its JSON text; kept as one string it
// becomes a single literal glob such as `["**/*.java"]` that matches nothing.
function toPatternList(
  value: string | string[] | undefined
): string[] | undefined {
  if (typeof value !== 'string') {
    return value;
  }
  const trimmed = value.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        Array.isArray(parsed) &&
        parsed.every((item): item is string => typeof item === 'string')
      ) {
        return parsed;
      }
    } catch {
      // Not JSON: treat it as one literal pattern below.
    }
  }
  return [value];
}

/**
 * Execute ripgrep with multiple glob patterns
 */
async function executeRipgrepGlob(
  patterns: string[],
  excludePatterns: string[] | undefined,
  workingDirectory: string,
  reIncludePatterns?: string[],
  floorExcludePatterns?: string[]
): Promise<{ files: string[]; stderr: string }> {
  // Build ripgrep command arguments
  // --hidden: include hidden files/directories (e.g., .github)
  const args = ['--files', '--hidden'];

  // Add include patterns
  for (const pattern of patterns) {
    args.push('--glob', pattern);
  }

  // Add exclude patterns
  if (excludePatterns) {
    for (const pattern of excludePatterns) {
      args.push('--glob', `!${pattern}`);
    }
  }

  // Add re-include patterns (allowRead carve-outs override excludes).
  // In ripgrep, later globs override earlier ones.
  if (reIncludePatterns) {
    for (const pattern of reIncludePatterns) {
      args.push('--glob', pattern);
      args.push('--glob', `${pattern}/**`);
    }
  }

  // Add the non-overridable credential floor exclusions last so they cannot be
  // re-included by an allowRead carve-out.
  if (floorExcludePatterns) {
    for (const pattern of floorExcludePatterns) {
      args.push('--glob', `!${pattern}`);
      args.push('--glob', `!${pattern}/**`);
    }
  }

  const { stdout, stderr } = await executeRipgrep(args, workingDirectory, {
    positional: ['.'],
    timeout: 30000,
    output: RipgrepOutput.Paths,
    maxRecords: MAX_GLOB_RESULTS,
  });

  return { files: ripgrepRecords(stdout, RipgrepOutput.Paths), stderr };
}

// The direct call still renders its own listing text; a program receives
// the declared paths.
type GlobSearchResult = string | z.infer<typeof globSearchResultSchema>;

export class CliGlobSearchExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  GlobSearchResult,
  never,
  z.infer<typeof globSearchCliToolSchema>
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: z.infer<typeof globSearchCliToolSchema>
  ): AsyncGenerator<DraftToolFeedback<GlobSearchResult>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    const { workingDirectoryFullPath } = dependencies;
    const { patterns, excludePatterns, folder } = parameters;

    // Use folder parameter if provided, otherwise use working directory
    const searchPath = folder || workingDirectoryFullPath;
    await getSpaceSyncService().refreshForRead([
      resolve(workingDirectoryFullPath, searchPath),
    ]);

    // Validate the search path exists before proceeding
    if (!existsSync(searchPath)) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: `Search directory does not exist: ${searchPath}`,
        userError: `The specified directory '${searchPath}' does not exist`,
      };
      return;
    }

    // Validate it's actually a directory
    const stats = statSync(searchPath);
    if (!stats.isDirectory()) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: `Path is not a directory: ${searchPath}`,
        userError: `The specified path '${searchPath}' is not a directory`,
      };
      return;
    }

    // Normalize patterns: string | string[] -> string[]
    const cleanPatterns = (toPatternList(patterns) ?? [])
      .map((p) => p.trim())
      .filter((p) => p.length > 0);

    // Checked after trimming: rg with no include glob lists every file.
    if (cleanPatterns.length === 0) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError:
          'At least one pattern is required for glob search. Please provide a glob pattern string or an array of glob patterns.',
        userError: 'Patterns cannot be empty',
      };
      return;
    }

    try {
      // Normalize excludePatterns: string | string[] -> string[]
      const cleanExcludes = toPatternList(excludePatterns)
        ?.map((p) => p.trim())
        .filter((p) => p.length > 0);

      // Add denyRead exclusions and allowRead re-includes.
      const { getSandboxService } = await import('@/services/SandboxService');
      const { deny, allow, denyFloor } =
        getSandboxService().getReadSubtreeGlobs(searchPath);
      const allExcludes = [
        ...(cleanExcludes ?? []),
        ...deny.flatMap((s) => [s, `${s}/**`]),
      ];

      const { files: matchedFiles, stderr } = await executeRipgrepGlob(
        cleanPatterns,
        allExcludes.length > 0 ? allExcludes : undefined,
        searchPath,
        allow.length > 0 ? allow : undefined,
        denyFloor.length > 0 ? denyFloor : undefined
      );
      const diagnostics = formatRipgrepDiagnosticsReminder(stderr);

      // Programs hand these paths straight to Read and Edit, which take
      // absolute paths.
      const result = dependencies.programmaticExecution
        ? matchedFiles.map((file) => resolve(searchPath, file))
        : matchedFiles.length > 0
          ? matchedFiles.join('\n')
          : 'No matching files found';

      // A search seeds discovery for its search root only: a directory's
      // rules load when the model works in it (Read, LS, Edit, Create,
      // ApplyPatch), not when a search merely lists its files. Execute
      // queues nothing: it has no working-directory parameter, so files its
      // commands reach outside the session working directory get no
      // discovery here — an accepted gap.
      await queueDynamicContext({
        touchedDirs: [resolve(searchPath)],
        scopedAllowReadPaths: dependencies.sandboxScopedReadPaths,
      });

      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: result,
        ...(diagnostics ? { llmReminders: [diagnostics] } : {}),
      };
    } catch (error) {
      const ripgrepError = error instanceof RipgrepError ? error : undefined;

      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        llmError: error instanceof Error ? error.message : 'Unknown error',
        userError: ripgrepError?.userMessage ?? 'Failed to search file',
        errorType:
          ripgrepError?.kind === RipgrepFailure.ReportedErrors
            ? ToolExecutionErrorType.InvalidParameterLLMError
            : ToolExecutionErrorType.ToolInternalError,
      };
    }
  }
}
