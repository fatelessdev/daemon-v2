import { SessionProjectKind } from '@factory/common/sessionV2';
import { MachineType } from '@factory/droid-sdk-core/protocol/daemon';
import { WorktreeLifecycle } from '@factory/droid-sdk-core/protocol/droid';

import { getShortestUniquePathSuffixes } from '../paths';

import type { ProjectIdentitySession, SessionProjectIdentity } from './types';

export function normalizeSessionPath(
  path: string | undefined
): string | undefined {
  const normalized = path?.replace(/[\\/]+$/, '');
  return normalized || path;
}

export function getSessionPathBasename(
  path: string | undefined
): string | undefined {
  const normalized = normalizeSessionPath(path);
  if (!normalized) {
    return undefined;
  }
  return normalized.split(/[\\/]/).pop() || normalized;
}

/**
 * Shortest trailing run of segments that tells each path apart from the rest
 * of the list: the basename alone, with parent directories added only where
 * another path ends the same way (`web`, `api/client`, `admin/client`).
 * A label in `reservedLabels` is already taken by an item that is not a path
 * (such as a renamed project), so a path that would read the same widens too.
 */
export function getShortestUniquePathLabels(
  paths: readonly string[],
  { reservedLabels }: { reservedLabels?: ReadonlySet<string> } = {}
): Map<string, string> {
  return getShortestUniquePathSuffixes(paths, {
    getSegments: (path) =>
      (normalizeSessionPath(path) ?? path).split(/[\\/]/).filter(Boolean),
    getSeparator: (path) => {
      const normalized = normalizeSessionPath(path) ?? path;
      return normalized.includes('\\') && !normalized.includes('/')
        ? '\\'
        : '/';
    },
    reservedLabels,
  });
}
function getPathDisplayName(path: string | undefined): string {
  return getSessionPathBasename(path) ?? 'project';
}

/**
 * Token identifying a worktree checkout that has no branch to name it: the
 * per-worktree directory holding the checkout (`<root>/<token>/<repo>`).
 */
function getWorktreePathToken(worktreePath: string): string | undefined {
  const segments = (normalizeSessionPath(worktreePath) ?? worktreePath).split(
    /[\\/]/
  );
  return segments.length > 1 ? segments[segments.length - 2] : undefined;
}

function resolveWorktreeProjectIdentity({
  branch,
  identityPath,
  path,
  repoRoot,
}: {
  branch?: string;
  identityPath: string;
  path?: string;
  repoRoot: string | undefined;
}): SessionProjectIdentity {
  return {
    ...(branch ? { branch } : {}),
    cwd: path,
    key: `worktree:${normalizeSessionPath(identityPath) ?? identityPath}`,
    kind: SessionProjectKind.Worktree,
    name: getPathDisplayName(repoRoot ?? path),
    // The branch is shown on its own line in the sidebar rather than folded
    // into the label, so only the checkout's directory qualifies the name.
    qualifier: path ? getWorktreePathToken(path) : undefined,
    repoRoot,
    tooltip: path,
    worktreeRemoved: false,
  };
}

/**
 * Resolve the project a session belongs to: workspace, persistent worktree,
 * repository/directory, or unknown. Shared so every surface that buckets or
 * labels sessions by project agrees on the answer.
 */
export function resolveSessionProjectIdentity(
  session: ProjectIdentitySession,
  { workspaceName }: { workspaceName?: string } = {}
): SessionProjectIdentity {
  const { worktree } = session;
  const worktreeRemoved = Boolean(worktree?.removedAt);

  if (
    session.selectedWorkspaceId &&
    (session.machineType === MachineType.Ephemeral ||
      (!session.cwd && !session.repoRoot))
  ) {
    return {
      key: `workspace:${session.selectedWorkspaceId}`,
      kind: SessionProjectKind.Workspace,
      name: workspaceName ?? 'Workspace',
      worktreeRemoved: false,
    };
  }

  const repoRoot = worktree?.repoRoot ?? session.repoRoot;

  // An ephemeral worktree created from a persistent checkout belongs to that
  // checkout's project, not to the main repository. The parent checkout path
  // is durable even when its older sessions are archived, so it can stand in
  // for a live parent session while restoring the sidebar hierarchy.
  if (
    worktree?.lifecycle === WorktreeLifecycle.Ephemeral &&
    worktree.parentWorktreePath &&
    !worktreeRemoved
  ) {
    const parentWorktreePath =
      normalizeSessionPath(worktree.parentWorktreePath) ??
      worktree.parentWorktreePath;
    return resolveWorktreeProjectIdentity({
      identityPath: parentWorktreePath,
      path: parentWorktreePath,
      repoRoot,
    });
  }

  // A persistent worktree is a project of its own. Ephemeral worktrees, and any
  // worktree whose checkout is gone, belong to the repository they came from.
  if (
    worktree?.lifecycle === WorktreeLifecycle.Persistent &&
    !worktreeRemoved
  ) {
    // Older persisted metadata can identify a persistent checkout without
    // carrying its path. The session cwd is that checkout's live directory,
    // so keep the project key actionable and stable instead of falling back to
    // the session id.
    const worktreePath = worktree.path ?? session.cwd;
    const identity = worktreePath ?? session.sessionId ?? repoRoot ?? '';
    return resolveWorktreeProjectIdentity({
      branch: worktree.branch,
      identityPath: identity,
      path: worktreePath,
      repoRoot,
    });
  }

  const groupingPath = repoRoot ?? session.cwd;
  if (groupingPath) {
    const normalizedPath = normalizeSessionPath(groupingPath) ?? '/';
    return {
      cwd: normalizedPath,
      key: normalizedPath,
      kind: SessionProjectKind.Directory,
      name: getPathDisplayName(normalizedPath),
      repoRoot,
      worktreeRemoved,
    };
  }

  return {
    key: 'ungrouped',
    kind: SessionProjectKind.Unknown,
    name: 'Sessions',
    worktreeRemoved,
  };
}

/**
 * The label shown for a project group: the resolved name, qualified when a
 * sibling group would otherwise carry the same name.
 */
export function formatSessionProjectLabel({
  name,
  qualifier,
}: Pick<SessionProjectIdentity, 'name' | 'qualifier'>): string {
  return qualifier ? `${name} (${qualifier})` : name;
}
