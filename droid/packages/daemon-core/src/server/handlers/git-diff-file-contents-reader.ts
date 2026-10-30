import fs from 'fs';
import { execFile } from 'node:child_process';
import path from 'path';

import {
  DaemonGitDiffFileContentsUnavailableReason,
  DaemonGitDiffSource,
} from '@factory/droid-sdk-core/protocol/daemon';
import { MetaError } from '@factory/logging/errors';
import { getProcessEnvironment } from '@factory/runtime/environment';
import { wrapWorkloadCommand } from '@factory/runtime/shell';
import { isErrnoException } from '@factory/utils/errors';

import {
  assertCanonicalPathInsideCwd,
  safeErrorCause,
} from './canonical-path-safety';
import { validateCLIValue, validateGitRef } from './command-sanitization';
import { resolveGitDiffRefs } from './git-diff-data-builder';

import type {
  DaemonGetGitDiffFileContentsRequestParams,
  DaemonGetGitDiffFileContentsResult,
} from '@factory/droid-sdk-core/protocol/daemon';

/**
 * One side of a diffed file: its contents, or the reason the daemon refuses to
 * serve them. Never both, because partial contents misrender a hydrated diff.
 */
interface DiffFileSideRead {
  contents?: string;
  unavailableReason?: DaemonGitDiffFileContentsUnavailableReason;
}

/** Reads revision-checked, bounded file contents for native diff hunk expansion. */
export class GitDiffFileContentsReader {
  private static readonly MAX_DIFF_FILE_CONTENTS_SIZE = 3 * 1024 * 1024;

  /**
   * Serves both sides of one file in a session's diff so the viewer can reveal
   * context the patch never carried. Reads are byte-exact and refuse rather
   * than truncate: hunks are hydrated onto absolute file offsets, so contents
   * that are cut short or taken from another revision misrender the whole
   * file, not just the newly revealed lines.
   */
  static async read({
    params,
    sessionCwd,
    baseBranch,
    runGitCommand,
  }: {
    params: DaemonGetGitDiffFileContentsRequestParams;
    sessionCwd: string;
    baseBranch: string;
    runGitCommand: Parameters<typeof resolveGitDiffRefs>[0]['runGitCommand'];
  }): Promise<DaemonGetGitDiffFileContentsResult> {
    const {
      sessionId,
      source,
      filePath,
      prevFilePath,
      diffCapturedAtMs,
      diffHeadCommitSha,
      diffBaseCommitSha,
    } = params;

    // Repository paths are user-generated content and stay out of telemetry
    // per packages/logging/src/metadata/types.ts.
    const newPath = GitDiffFileContentsReader.assertRepositoryRelativePath(
      sessionId,
      filePath
    );
    const oldPath = prevFilePath
      ? GitDiffFileContentsReader.assertRepositoryRelativePath(
          sessionId,
          prevFilePath
        )
      : newPath;

    const repoRoot =
      await GitDiffFileContentsReader.resolveCanonicalRepositoryRoot(
        sessionId,
        sessionCwd,
        runGitCommand
      );

    const headCommitSha = await runGitCommand(['rev-parse', 'HEAD'], repoRoot);
    if (diffHeadCommitSha && headCommitSha !== diffHeadCommitSha) {
      return {
        unavailableReason: DaemonGitDiffFileContentsUnavailableReason.Stale,
      };
    }

    const refs = await resolveGitDiffRefs({
      baseBranch,
      cwd: repoRoot,
      runGitCommand,
    });

    const oldRef = {
      [DaemonGitDiffSource.Uncommitted]: headCommitSha,
      [DaemonGitDiffSource.Branch]: refs.branchMergeBase,
      [DaemonGitDiffSource.Local]: refs.localDiffRef,
      [DaemonGitDiffSource.Committed]: refs.branchMergeBase,
    }[source];

    // A client may echo the captured revision, but cannot select an arbitrary blob.
    if (!headCommitSha || !diffBaseCommitSha || oldRef !== diffBaseCommitSha) {
      return {
        unavailableReason: DaemonGitDiffFileContentsUnavailableReason.Stale,
      };
    }

    const oldSide = await GitDiffFileContentsReader.readGitDiffBlobSide({
      path: oldPath,
      ref: oldRef,
      repoRoot,
    });
    if (oldSide.unavailableReason) {
      return { unavailableReason: oldSide.unavailableReason };
    }

    // `committed` diffs both sides at a commit, so a dirty working tree is the
    // wrong answer for its new side.
    const newSide =
      source === DaemonGitDiffSource.Committed
        ? await GitDiffFileContentsReader.readGitDiffBlobSide({
            path: newPath,
            ref: headCommitSha,
            repoRoot,
          })
        : await GitDiffFileContentsReader.readGitDiffWorkingTreeSide({
            diffCapturedAtMs,
            path: newPath,
            repoRoot,
            sessionId,
          });
    if (newSide.unavailableReason) {
      return { unavailableReason: newSide.unavailableReason };
    }

    return {
      oldContents: oldSide.contents ?? null,
      newContents: newSide.contents ?? null,
    };
  }

  /**
   * Reads one side of a diff from a commit. A missing blob is the normal answer
   * for a file the revision does not have, so it is reported rather than
   * thrown.
   */
  private static async readGitDiffBlobSide({
    path: blobPath,
    ref,
    repoRoot,
  }: {
    path: string;
    ref: string;
    repoRoot: string;
  }): Promise<DiffFileSideRead> {
    const { bytes, exceededLimit, exitCode } =
      await GitDiffFileContentsReader.runGitCommandBytes(
        ['cat-file', 'blob', `${validateGitRef(ref, 'ref')}:${blobPath}`],
        repoRoot,
        GitDiffFileContentsReader.MAX_DIFF_FILE_CONTENTS_SIZE
      );

    if (exceededLimit) {
      return {
        unavailableReason: DaemonGitDiffFileContentsUnavailableReason.TooLarge,
      };
    }
    if (exitCode !== 0) {
      return {
        unavailableReason: DaemonGitDiffFileContentsUnavailableReason.Missing,
      };
    }

    return GitDiffFileContentsReader.toDiffFileSideRead(bytes);
  }

  /**
   * Reads one side of a diff from the working tree. Refuses when the file was
   * written after the patch was captured, because the hunks the client is
   * about to hydrate describe the older contents.
   */
  private static async readGitDiffWorkingTreeSide({
    diffCapturedAtMs,
    path: filePath,
    repoRoot,
    sessionId,
  }: {
    diffCapturedAtMs: number | undefined;
    path: string;
    repoRoot: string;
    sessionId: string;
  }): Promise<DiffFileSideRead> {
    let canonicalTarget: string;
    try {
      canonicalTarget = await fs.promises.realpath(
        path.resolve(repoRoot, filePath)
      );
    } catch (error) {
      // A path the working tree no longer has is the ordinary answer for a
      // deleted or moved file, not a fault worth failing the request over.
      if (isErrnoException(error) && error.code === 'ENOENT') {
        return {
          unavailableReason: DaemonGitDiffFileContentsUnavailableReason.Missing,
        };
      }
      throw new MetaError('Failed to resolve diff file path', {
        sessionId,
        cause: safeErrorCause(error),
      });
    }

    assertCanonicalPathInsideCwd({
      sessionId,
      canonicalCwd: repoRoot,
      canonicalTarget,
      outsideCwdMessage: 'Refusing to read a file outside the repository',
    });

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(canonicalTarget);
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        return {
          unavailableReason: DaemonGitDiffFileContentsUnavailableReason.Missing,
        };
      }
      throw new MetaError('Failed to stat diff file', {
        sessionId,
        cause: safeErrorCause(error),
      });
    }

    if (!stat.isFile()) {
      return {
        unavailableReason: DaemonGitDiffFileContentsUnavailableReason.Missing,
      };
    }
    if (stat.size > GitDiffFileContentsReader.MAX_DIFF_FILE_CONTENTS_SIZE) {
      return {
        unavailableReason: DaemonGitDiffFileContentsUnavailableReason.TooLarge,
      };
    }
    if (diffCapturedAtMs !== undefined && stat.mtimeMs > diffCapturedAtMs) {
      return {
        unavailableReason: DaemonGitDiffFileContentsUnavailableReason.Stale,
      };
    }

    let bytes: Buffer;
    try {
      bytes = await fs.promises.readFile(canonicalTarget);
    } catch (error) {
      throw new MetaError('Failed to read diff file contents', {
        sessionId,
        cause: safeErrorCause(error),
      });
    }

    return GitDiffFileContentsReader.toDiffFileSideRead(bytes);
  }

  private static toDiffFileSideRead(bytes: Buffer): DiffFileSideRead {
    // A NUL byte in the leading sample means the bytes are not text, and a
    // diff of them carries no lines to reveal.
    const sampleLength = Math.min(bytes.byteLength, 8000);
    for (let index = 0; index < sampleLength; index++) {
      if (bytes[index] === 0) {
        return {
          unavailableReason: DaemonGitDiffFileContentsUnavailableReason.Binary,
        };
      }
    }

    return { contents: bytes.toString('utf-8') };
  }

  /** The repository the session's diffs are cut from, which diff paths are relative to. */
  private static async resolveCanonicalRepositoryRoot(
    sessionId: string,
    sessionCwd: string,
    runGitCommand: Parameters<typeof resolveGitDiffRefs>[0]['runGitCommand']
  ): Promise<string> {
    const toplevel = await runGitCommand(
      ['rev-parse', '--show-toplevel'],
      sessionCwd
    );
    if (!toplevel) {
      throw new MetaError('Session working directory is not a Git repository', {
        sessionId,
      });
    }

    try {
      return await fs.promises.realpath(toplevel);
    } catch (error) {
      throw new MetaError('Failed to resolve repository root', {
        sessionId,
        cause: safeErrorCause(error),
      });
    }
  }

  /**
   * Diff paths are always repository-relative. Anything else is rejected before
   * it can reach a `git cat-file` argument or a filesystem read.
   */
  private static assertRepositoryRelativePath(
    sessionId: string,
    filePath: string
  ): string {
    const trimmed = filePath.trim();
    if (!trimmed) {
      throw new MetaError('filePath is required', { sessionId });
    }

    validateCLIValue(trimmed, 'filePath');

    if (path.isAbsolute(trimmed) || trimmed.startsWith('-')) {
      throw new MetaError('filePath must be repository-relative', {
        sessionId,
      });
    }

    if (trimmed.split(/[/\\]/).includes('..')) {
      throw new MetaError('filePath must stay inside the repository', {
        sessionId,
      });
    }

    return trimmed;
  }

  private static async runGitCommandBytes(
    args: string[],
    cwd: string,
    maxOutputSize: number
  ): Promise<{ bytes: Buffer; exitCode: number; exceededLimit: boolean }> {
    const env = { ...getProcessEnvironment(), LC_ALL: 'C' };
    const workload = wrapWorkloadCommand('git', args, { cwd, env });
    return await new Promise((resolve) => {
      execFile(
        workload.command,
        workload.args,
        {
          cwd,
          encoding: 'buffer',
          maxBuffer: maxOutputSize,
          env,
        },
        (error, stdout) => {
          resolve({
            bytes: stdout,
            exitCode: error ? 1 : 0,
            exceededLimit: error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
          });
        }
      );
    });
  }
}
