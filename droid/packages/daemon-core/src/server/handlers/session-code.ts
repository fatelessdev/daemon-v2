import os from 'node:os';
import path from 'node:path';

import {
  DaemonSessionCodeBlockedReason,
  DaemonSessionCodeStatus,
  DaemonSessionTransferRefusalReason,
  SESSION_CODE_SETUP_TIMEOUT_MS,
} from '@factory/droid-sdk-core/protocol/daemon';
import { JsonRpcErrorCode } from '@factory/droid-sdk-core/protocol/shared';
import { MetaError } from '@factory/logging/errors';
import {
  SESSION_CODE_MAX_BYTES,
  WorkspaceSnapshotAdmissionRefusal,
  WorkspaceSnapshotRefusal,
  admitWorkspaceSnapshot,
  branchExists,
  captureWorkspace,
  findRepositoryClone,
} from '@factory/runtime/git';

import { SESSION_CODE_CHUNK_BYTES } from '../constants/constants';
import { SessionTransferRefusalError } from './errors';

import type { ImportedSessionCode, SessionCodeSource } from './types';
import type {
  DaemonSessionCodeManifest,
  DaemonSessionCodeReadyManifest,
} from '@factory/droid-sdk-core/protocol/daemon';
import type { WorkspaceCapture } from '@factory/runtime/git';

/** The remote a copy's commits are fetched from on the receiving machine. */
const SESSION_CODE_REMOTE = 'origin';
const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const BLOCKED_REASONS: Record<
  Exclude<
    WorkspaceSnapshotRefusal,
    | WorkspaceSnapshotRefusal.MissingDirectory
    | WorkspaceSnapshotRefusal.NotRepository
  >,
  DaemonSessionCodeBlockedReason
> = {
  [WorkspaceSnapshotRefusal.GitNotAvailable]:
    DaemonSessionCodeBlockedReason.GitNotAvailable,
  [WorkspaceSnapshotRefusal.NoRemote]: DaemonSessionCodeBlockedReason.NoRemote,
  [WorkspaceSnapshotRefusal.OperationInProgress]:
    DaemonSessionCodeBlockedReason.OperationInProgress,
  [WorkspaceSnapshotRefusal.SubmoduleChanges]:
    DaemonSessionCodeBlockedReason.SubmoduleChanges,
  [WorkspaceSnapshotRefusal.LfsChanges]:
    DaemonSessionCodeBlockedReason.LfsChanges,
  [WorkspaceSnapshotRefusal.TooLarge]: DaemonSessionCodeBlockedReason.TooLarge,
};

/** What a capture tells another machine about the session's code. */
function toManifest(capture: WorkspaceCapture): DaemonSessionCodeManifest {
  if ('snapshot' in capture) {
    return { status: DaemonSessionCodeStatus.Ready, ...capture.snapshot };
  }
  const { refusal } = capture;
  if (
    refusal === WorkspaceSnapshotRefusal.MissingDirectory ||
    refusal === WorkspaceSnapshotRefusal.NotRepository
  ) {
    return { status: DaemonSessionCodeStatus.None };
  }
  return {
    status: DaemonSessionCodeStatus.Blocked,
    reason: BLOCKED_REASONS[refusal],
  };
}

/**
 * Base64 pieces of `payload`, one empty piece when it is empty. Each piece
 * but the last holds a multiple of 3 bytes, so the pieces are as long as the
 * whole payload's base64.
 */
function chunkPayload(payload: Buffer): string[] {
  if (payload.length === 0) return [''];
  const chunks: string[] = [];
  for (
    let start = 0;
    start < payload.length;
    start += SESSION_CODE_CHUNK_BYTES
  ) {
    chunks.push(
      payload
        .subarray(start, start + SESSION_CODE_CHUNK_BYTES)
        .toString('base64')
    );
  }
  return chunks;
}

/** Whether `manifest` names nothing outside the repository. */
export function staysInRepository(
  manifest: DaemonSessionCodeReadyManifest
): boolean {
  // Git always names directories with `/`, and a `\` is an ordinary
  // filename character on Linux and macOS, so one could hide a symlink from
  // a check that splits on it.
  const escapesRepository =
    path.isAbsolute(manifest.relativeCwd) ||
    manifest.relativeCwd.includes('\\') ||
    manifest.relativeCwd.split('/').includes('..');
  // Each sha reaches git as a revision or a `git fetch` refspec, which must
  // not be able to name refs to write.
  const shas = [
    manifest.headSha,
    manifest.workingTreeSha,
    manifest.indexTreeSha,
    ...manifest.prerequisiteShas,
  ];
  return !escapesRepository && shas.every((sha) => OBJECT_ID_PATTERN.test(sha));
}

/**
 * The repository the session works on: the manifest that says whether its
 * code can be copied and, unless `checkOnly`, the pack of code that can be,
 * in frame-sized base64 pieces. Blocked while the session is not idle.
 */
export async function readSessionCode(
  sessionId: string,
  { resolveCwd, isIdle }: SessionCodeSource,
  { checkOnly }: { checkOnly: boolean }
): Promise<{ manifest: DaemonSessionCodeManifest; pieces?: string[] }> {
  if (!isIdle(sessionId)) {
    return {
      manifest: {
        status: DaemonSessionCodeStatus.Blocked,
        reason: DaemonSessionCodeBlockedReason.TurnInProgress,
      },
    };
  }
  const capture = await captureWorkspace({
    cwd: await resolveCwd(sessionId),
    remote: SESSION_CODE_REMOTE,
    maxBytes: SESSION_CODE_MAX_BYTES,
    manifestOnly: checkOnly,
  });
  return {
    manifest: toManifest(capture),
    ...('pack' in capture && { pieces: chunkPayload(capture.pack) }),
  };
}

const ADMISSION_REFUSALS: Record<
  WorkspaceSnapshotAdmissionRefusal,
  { reason: DaemonSessionTransferRefusalReason; message: string }
> = {
  [WorkspaceSnapshotAdmissionRefusal.FetchFailed]: {
    reason: DaemonSessionTransferRefusalReason.CodeNotApplicable,
    message: "The session code's commits could not be fetched",
  },
  [WorkspaceSnapshotAdmissionRefusal.UnreadablePack]: {
    reason: DaemonSessionTransferRefusalReason.CodeNotApplicable,
    message: "The session code's commits could not be read",
  },
  [WorkspaceSnapshotAdmissionRefusal.NotOnHead]: {
    reason: DaemonSessionTransferRefusalReason.CodeNotApplicable,
    message: "The session code's changes are not on its HEAD",
  },
  [WorkspaceSnapshotAdmissionRefusal.TooLarge]: {
    reason: DaemonSessionTransferRefusalReason.TooLarge,
    message: 'Session code is too large to import',
  },
};

/**
 * This machine's clone of imported code's repository under `reposDir`, where
 * provisioning clones a computer's repositories. Refuses code whose
 * repository has no clone there.
 */
export async function findSessionCodeClone(
  manifest: DaemonSessionCodeReadyManifest,
  sessionId: string,
  reposDir = path.join(os.homedir(), 'repos')
): Promise<string> {
  const repoRoot = await findRepositoryClone({
    reposDir,
    repository: manifest.repository,
    remote: SESSION_CODE_REMOTE,
  });
  if (!repoRoot) {
    throw new SessionTransferRefusalError(
      "No clone of the session code's repository is on this machine",
      {
        code: JsonRpcErrorCode.ENTITY_NOT_FOUND,
        reason: DaemonSessionTransferRefusalReason.RepositoryNotFound,
        sessionId,
      }
    );
  }
  return repoRoot;
}

/**
 * Puts imported code's commits in the object store of `repoRoot`, its
 * repository's clone, so the session's worktree can be cut from the clone.
 * Refuses code that does not build on its HEAD or is too large once inflated,
 * and stops once it has taken `timeoutMs`.
 */
export async function prepareSessionCode(
  { manifest, pack }: ImportedSessionCode,
  sessionId: string,
  {
    repoRoot,
    buildFetchEnv,
    timeoutMs = SESSION_CODE_SETUP_TIMEOUT_MS,
  }: {
    repoRoot: string;
    /** Environment that keeps `git fetch` from prompting. */
    buildFetchEnv: (cwd: string) => Promise<Record<string, string>>;
    timeoutMs?: number;
  }
): Promise<void> {
  const deadline = new AbortController();
  const timer = setTimeout(
    () =>
      deadline.abort(
        new MetaError(
          `Copying session code took longer than ${timeoutMs / 60_000} minutes and was stopped`,
          { sessionId }
        )
      ),
    timeoutMs
  );
  let refusal: WorkspaceSnapshotAdmissionRefusal | undefined;
  try {
    refusal = await admitWorkspaceSnapshot({
      repoRoot,
      snapshot: manifest,
      pack,
      remote: SESSION_CODE_REMOTE,
      fetchEnv: await buildFetchEnv(repoRoot),
      maxBytes: SESSION_CODE_MAX_BYTES,
      signal: deadline.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  if (refusal) {
    const { reason, message } = ADMISSION_REFUSALS[refusal];
    throw new SessionTransferRefusalError(message, {
      code: JsonRpcErrorCode.INVALID_PARAMS,
      reason,
      sessionId,
    });
  }
}
/** `<repoRoot>\0<branch>` for each shared branch a launch is creating. */
const reservedSharedBranches = new Set<string>();

/**
 * Reserves the branch a copy of `branch` gets: `<branch>-shared`, numbered
 * past branches of that name and names other launches hold. The caller
 * releases it once the branch exists or its launch failed.
 */
export async function reserveSharedBranchName(
  repoRoot: string,
  branch: string
): Promise<{ name: string; release: () => void }> {
  for (let attempt = 1; attempt <= 100; attempt++) {
    const name =
      attempt === 1 ? `${branch}-shared` : `${branch}-shared-${attempt}`;
    const key = `${repoRoot}\0${name}`;
    if (reservedSharedBranches.has(key)) continue;
    reservedSharedBranches.add(key);
    if (!(await branchExists(repoRoot, name))) {
      return { name, release: () => reservedSharedBranches.delete(key) };
    }
    reservedSharedBranches.delete(key);
  }
  throw new MetaError('Unable to name a branch for copied session code');
}
