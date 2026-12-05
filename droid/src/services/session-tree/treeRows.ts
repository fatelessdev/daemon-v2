import { byRecency } from '@factory/runtime/session-index';
import { assertNever } from '@factory/utils/errors';

import type {
  SubagentPlacement,
  SubagentRow,
  SubagentTree,
  TreeRowBranch,
} from '@/services/session-tree/types';
import type { SessionMetadata } from '@/services/types';

type Nestable = Pick<
  SessionMetadata,
  | 'id'
  | 'isSubagent'
  | 'callingSessionId'
  | 'parentId'
  | 'archivedAt'
  | 'modifiedTime'
>;

/** Where a session with a run shows in one tab. */
type Placement<Session> = 'listed' | { caller: Session } | 'absent';

export function isArchived(
  session: Pick<SessionMetadata, 'archivedAt'>
): boolean {
  return Boolean(session.archivedAt);
}

/**
 * One 3-cell step per indent level: │ where an ancestor branch continues
 * below, ├─ / └─ at the row's own branch point, spaces elsewhere.
 */
export function treeRowPrefix(branch: TreeRowBranch): string {
  let prefix = '';
  for (let level = 0; level < branch.indent; level++) {
    if (branch.showConnector && level === branch.indent - 1) {
      prefix += branch.isLastSibling ? '└─ ' : '├─ ';
    } else {
      prefix += branch.gutters[level] ? '│  ' : '   ';
    }
  }
  return prefix;
}

/**
 * The gutters a row's children inherit: its own, plus a │ at its connector's
 * level while siblings follow it.
 */
export function childGutters(branch: TreeRowBranch): boolean[] {
  const gutters = [...branch.gutters];
  if (branch.showConnector) {
    gutters[branch.indent - 1] = !branch.isLastSibling;
  }
  return gutters;
}

/** A Task subagent rather than the user's own session. */
function isTaskSubagent(session: Nestable): boolean {
  return Boolean(session.isSubagent) && !session.parentId;
}

function indexById<Session extends Nestable>(
  sessions: readonly Session[]
): ReadonlyMap<string, Session> {
  return new Map(sessions.map((session) => [session.id, session]));
}

/** `sessionRuns` over an index the caller already holds. */
function resolveRuns<Session extends Nestable>(
  sessions: readonly Session[],
  byId: ReadonlyMap<string, Session>
): ReadonlyMap<string, Session | undefined> {
  const runs = new Map<string, Session | undefined>();
  const runOf = (session: Session): Session | undefined => {
    if (runs.has(session.id)) return runs.get(session.id);
    if (!isTaskSubagent(session)) {
      runs.set(session.id, session);
      return session;
    }
    // A calling cycle never reaches a session the user started.
    runs.set(session.id, undefined);
    const caller = session.callingSessionId
      ? byId.get(session.callingSessionId)
      : undefined;
    const run = caller ? runOf(caller) : undefined;
    runs.set(session.id, run);
    return run;
  };
  for (const session of sessions) runOf(session);
  return runs;
}

/**
 * Each session's run: the session the user started that it belongs to,
 * which is the session itself or, for a Task subagent, its caller's run. A
 * subagent whose caller is not loaded, or whose calling chain loops, has no
 * run. A /fork of a subagent keeps its source's tag and caller, but it is
 * the user's own session, so it starts its own run.
 */
export function sessionRuns<Session extends Nestable>(
  sessions: readonly Session[]
): ReadonlyMap<string, Session | undefined> {
  return resolveRuns(sessions, indexById(sessions));
}

/**
 * The sessions a tab lists in their own right, and the Task subagents that
 * fold under the session that called them instead, newest first.
 *
 * `inTab` decides with the session's run, which owns its kind and folder: a
 * subagent of an exec session is part of that exec run, and a run stays one
 * run across the folders it moves through. Pins and archiving are each
 * session's own. So a subagent folds wherever its caller shows in the same
 * archive state; elsewhere it lists on its own only for what was done to it
 * alone: pinned, it lists in Favorites without its caller, and archiving or
 * restoring one side lists it on its own tab rather than stranding it on the
 * other's. A subagent with no run is not listed at all.
 */
export function placeSubagents<Session extends Nestable>(
  sessions: readonly Session[],
  inTab: (session: Session, run: Session) => boolean
): SubagentPlacement<Session> {
  const byId = indexById(sessions);
  const runs = resolveRuns(sessions, byId);
  const placements = new Map<string, Placement<Session>>();
  // Only reached for sessions with a run, so every calling chain ends.
  const placementOf = (session: Session, run: Session): Placement<Session> => {
    const known = placements.get(session.id);
    if (known) return known;
    const caller =
      session === run ? undefined : byId.get(session.callingSessionId ?? '');
    const placement: Placement<Session> =
      caller &&
      placementOf(caller, run) !== 'absent' &&
      isArchived(caller) === isArchived(session)
        ? { caller }
        : inTab(session, run)
          ? 'listed'
          : 'absent';
    placements.set(session.id, placement);
    return placement;
  };

  const listed: Session[] = [];
  const subagentsByCaller = new Map<string, Session[]>();
  for (const session of sessions) {
    const run = runs.get(session.id);
    if (!run) continue;
    const placement = placementOf(session, run);
    if (typeof placement === 'object') {
      const siblings = subagentsByCaller.get(placement.caller.id) ?? [];
      siblings.push(session);
      subagentsByCaller.set(placement.caller.id, siblings);
      continue;
    }
    switch (placement) {
      case 'listed':
        listed.push(session);
        break;
      case 'absent':
        break;
      default:
        assertNever(placement);
    }
  }
  for (const siblings of subagentsByCaller.values()) siblings.sort(byRecency);
  const subagentCounts = new Map<string, number>();
  const countBelow = (sessionId: string): number => {
    let count = subagentCounts.get(sessionId);
    if (count === undefined) {
      count = 0;
      for (const subagent of subagentsByCaller.get(sessionId) ?? []) {
        count += 1 + countBelow(subagent.id);
      }
      subagentCounts.set(sessionId, count);
    }
    return count;
  };
  for (const callerId of subagentsByCaller.keys()) countBelow(callerId);
  return { listed, subagentsByCaller, subagentCounts };
}

/** A session and every subagent folded below it, at any depth. */
export function branchSessionIds(
  sessionId: string,
  subagentsByCaller: ReadonlyMap<string, readonly Nestable[]>
): string[] {
  return [
    sessionId,
    ...(subagentsByCaller.get(sessionId) ?? []).flatMap((subagent) =>
      branchSessionIds(subagent.id, subagentsByCaller)
    ),
  ];
}

/**
 * The sessions above a Task subagent's row, nearest first: its caller, its
 * caller's caller, and so on up to the session the user started.
 */
export function callerChain<Session extends Nestable>(
  sessionId: string | undefined,
  sessions: readonly Session[]
): string[] {
  const byId = indexById(sessions);
  const chain: string[] = [];
  let session = sessionId ? byId.get(sessionId) : undefined;
  while (
    session?.callingSessionId &&
    isTaskSubagent(session) &&
    !chain.includes(session.callingSessionId)
  ) {
    chain.push(session.callingSessionId);
    session = byId.get(session.callingSessionId);
  }
  return chain;
}

/**
 * The session archiving or restoring `sessionId` acts on: its highest caller
 * in the same archive state, so the run goes as one. That is normally the run
 * itself, but a Task archived apart from its caller acts on itself.
 */
export function archiveRoot<Session extends Nestable>(
  sessionId: string,
  sessions: readonly Session[]
): string {
  const byId = indexById(sessions);
  const session = byId.get(sessionId);
  let root = sessionId;
  for (const callerId of callerChain(sessionId, sessions)) {
    const caller = byId.get(callerId);
    if (!caller || !session || isArchived(caller) !== isArchived(session)) {
      break;
    }
    root = callerId;
  }
  return root;
}

/** The row `rows[index]` hangs from at indent 0: itself when it is listed. */
export function listedRowIndex(
  rows: readonly TreeRowBranch[],
  index: number
): number {
  let listed = index;
  while (listed > 0 && rows[listed].indent > 0) listed--;
  return listed;
}

/**
 * Waits for every session in a branch to finish its write, then rethrows the
 * first failure, so the caller reconciles only once nothing is pending.
 */
export async function settleBranch(
  writes: readonly Promise<unknown>[]
): Promise<void> {
  const failure = (await Promise.allSettled(writes)).find(
    (result): result is PromiseRejectedResult => result.status === 'rejected'
  );
  if (failure) throw failure.reason;
}

/**
 * The listed sessions with a subagent below them, at any depth, that
 * `matches`, so a search keeps them listed and unfolds them to the match.
 *
 * Walking down from listed sessions cannot loop: a listed session is never
 * folded under a caller, and a folded one has exactly one caller.
 */
export function findCallersOfMatches<Session extends Nestable>(
  listed: readonly Session[],
  subagentsByCaller: ReadonlyMap<string, readonly Session[]>,
  matches: (session: Session) => boolean
): ReadonlySet<string> {
  const callers = new Set<string>();
  const hasMatchBelow = (sessionId: string): boolean => {
    let found = false;
    for (const subagent of subagentsByCaller.get(sessionId) ?? []) {
      // Every subagent is visited, so each caller of a match is recorded.
      if (hasMatchBelow(subagent.id) || matches(subagent)) found = true;
    }
    if (found) callers.add(sessionId);
    return found;
  };
  for (const session of listed) hasMatchBelow(session.id);
  return callers;
}

/**
 * Each listed session's row, followed by the rows of the subagents `unfolded`
 * shows below it, branched as the session tree draws its forks. A row counts
 * its whole branch, as archiving it does, and the part of it shown.
 */
export function flattenSubagentRows<Session extends Nestable>(
  listed: readonly Session[],
  { subagentsByCaller, subagentCounts }: SubagentTree<Session>,
  unfolded: (
    sessionId: string,
    subagents: readonly Session[]
  ) => readonly Session[]
): SubagentRow<Session>[] {
  const rows: SubagentRow<Session>[] = [];
  const push = (session: Session, branch: TreeRowBranch): void => {
    const subagents = subagentsByCaller.get(session.id) ?? [];
    const shown = subagents.length > 0 ? unfolded(session.id, subagents) : [];
    const row: SubagentRow<Session> = {
      session,
      ...branch,
      subagentCount: subagentCounts.get(session.id) ?? 0,
      shownSubagentCount: 0,
    };
    const rowCount = rows.push(row);
    const gutters = childGutters(branch);
    shown.forEach((subagent, index) =>
      push(subagent, {
        indent: branch.indent + 1,
        showConnector: true,
        isLastSibling: index === shown.length - 1,
        gutters,
      })
    );
    row.shownSubagentCount = rows.length - rowCount;
  };
  listed.forEach((session, index) =>
    push(session, {
      indent: 0,
      showConnector: false,
      isLastSibling: index === listed.length - 1,
      gutters: [],
    })
  );
  return rows;
}
