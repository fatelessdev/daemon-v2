import { logWarn, type LogMetadata } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors';
import { sleep } from '@factory/utils/time';

import { OwnedFamilyReapOutcome } from '@/services/enums';
import { isPidGone, sendSignal } from '@/utils/process-utils';
import {
  groupMembersLeft,
  isRunningAs,
  readProcessRow,
  walkLiveDescendants,
} from '@/utils/processTable';
import type {
  OwnedTree,
  ProcessEvidence,
  ProcessIdentity,
  ProcessRow,
  ProcessTableEntry,
  ProcessTableIndex,
  SignalTarget,
  TreeEnd,
  TreeEndOptions,
} from '@/utils/types';

/**
 * POSIX: how the owners of a process tree (the process tracker, a terminal,
 * an exit courier) tell whether a signal they are about to send reaches
 * what they own.
 */

function processRuns(
  evidence: ProcessEvidence,
  row: ProcessRow | undefined
): boolean | undefined {
  if (evidence.startToken !== undefined && row !== undefined) {
    return isRunningAs(
      { pid: evidence.pid, startToken: evidence.startToken },
      row
    );
  }
  if (evidence.exitShown) return !evidence.exitShown();
  return isPidGone(evidence.pid) ? false : undefined;
}

/**
 * Whether the group `leader` created still answers as that group once the
 * leader itself does not show running. The group answers a probe; then
 * either no process holds the leader's PID, so the group can only be the
 * leader's, or the one holding it is the leader, exited and not yet
 * collected. A process holding the PID that is not the leader shows the
 * group ended: POSIX gives a new process no PID that is the number of a
 * group with a member, so the leader's group was empty when that process
 * got the number.
 *
 * What this cannot show: a later leader given the same number after this
 * group ended, which has itself exited and left members. That takes the PID
 * counter coming round. And the probe and a signal after it are separate
 * system calls.
 */
function leftGroupRuns(leader: ProcessEvidence): boolean | undefined {
  if (isPidGone(-leader.pid)) return false;
  try {
    process.kill(leader.pid, 0);
  } catch (error) {
    return getErrorCode(error) === 'ESRCH' ? true : undefined;
  }
  const row = readProcessRow(leader.pid);
  if (row === undefined) return undefined;
  if (leader.startToken !== undefined) {
    return row.startToken === leader.startToken;
  }
  return leader.exitShown?.() === true ? false : undefined;
}

/**
 * Whether a signal sent to `target` in this synchronous run reaches it:
 * true when it does, false when it has ended, undefined when that cannot be
 * told. An undefined target is neither signalled nor taken to have ended.
 *
 * A process is told by its row read now, which has to show the process that
 * started at its token and has not exited. Without a token, or without a
 * readable row, a child of this process is told by whether its exit has
 * been shown, and any other process only by its PID being free.
 *
 * A group runs while its leader does, and after that while what the leader
 * left in it answers as its own (`leftGroupRuns`).
 */
export function runs(target: SignalTarget): boolean | undefined {
  if (target.kind === 'process') {
    return processRuns(target.process, readProcessRow(target.process.pid));
  }
  return processRuns(target.leader, readProcessRow(target.leader.pid)) === true
    ? true
    : leftGroupRuns(target.leader);
}

/**
 * The descendants of `root` one table read shows its own: each recorded
 * descendant still running as recorded, and every process below such a
 * descendant or below the live root, when a root is given to link below.
 * A child still naming a parent that has exited is never adopted: a
 * short-lived process can take that PID, spawn it and exit between two
 * reads, so no read shows who created it. A PID
 * `isBoundary` names belongs to another owner, and so does all below it;
 * a recorded one is kept, for its owner's stop to decide. Each is kept as
 * this read shows it.
 */
export function reconcileFamily(
  root: ProcessEvidence | undefined,
  recorded: Iterable<ProcessIdentity>,
  { byPid, childrenByParent }: ProcessTableIndex,
  isBoundary: (pid: number) => boolean
): Map<number, ProcessTableEntry> {
  const family = new Map<number, ProcessTableEntry>();
  for (const owned of recorded) {
    const row = byPid.get(owned.pid);
    if (row && isRunningAs(owned, row)) family.set(owned.pid, row);
  }
  const visited = new Set<number>(
    root ? [root.pid, process.pid] : [process.pid]
  );
  const adopt = (child: ProcessTableEntry): boolean => {
    if (visited.has(child.pid)) return false;
    visited.add(child.pid);
    if (isBoundary(child.pid)) return false;
    family.set(child.pid, child);
    return true;
  };
  const parents = Array.from(family.values()).filter(
    (owned) => !isBoundary(owned.pid)
  );
  const liveRoot = root && byPid.get(root.pid);
  if (liveRoot && liveRoot.startToken === root?.startToken) {
    walkLiveDescendants(liveRoot, childrenByParent, adopt);
  }
  for (const owned of parents) {
    walkLiveDescendants(owned, childrenByParent, adopt);
  }
  return family;
}

const PASS_FIRST_INTERVAL_MS = 1;
const PASS_MAX_INTERVAL_MS = 25;

/** A target of one pass, with the row it was chosen by. */
type Chosen = { target: SignalTarget; row?: ProcessRow };

function answerOf({ target, row }: Chosen): boolean | undefined {
  return target.kind === 'process' && row !== undefined
    ? processRuns(target.process, row)
    : runs(target);
}

function keyOf({ target }: Chosen): string {
  return target.kind === 'group'
    ? 'group'
    : `${target.process.pid}:${target.process.startToken ?? ''}`;
}

/**
 * The targets of one pass, deepest recorded descendant first and the root,
 * or its group, last; and the descendants left running that a stop counts.
 * While the group runs (`groupShown`, the answer `answer` gives for it), a
 * descendant whose row shows it in the group is reached by the group signal
 * and is no target of its own.
 */
function choose(
  tree: OwnedTree,
  table: ProcessTableIndex | undefined,
  { scope, escaped }: Required<Pick<TreeEndOptions, 'scope' | 'escaped'>>,
  answer: (group: Chosen) => boolean | undefined
): { targets: Chosen[]; counted: Chosen[]; groupShown?: boolean } {
  const group: Chosen | undefined =
    tree.leadsGroup && scope === 'tree'
      ? { target: { kind: 'group', leader: tree.root } }
      : undefined;
  const groupShown = group && answer(group);
  const targets: Chosen[] = [];
  const counted: Chosen[] = [];
  for (const descendant of Array.from(tree.descendants()).reverse()) {
    if (tree.spares(descendant, table)) continue;
    const row = readProcessRow(descendant.pid);
    if (groupShown === true && row?.processGroupId === tree.root.pid) continue;
    const chosen: Chosen = {
      target: { kind: 'process', process: descendant },
      row,
    };
    if (
      tree.leadsGroup &&
      escaped !== 'end' &&
      row !== undefined &&
      row.processGroupId !== tree.root.pid
    ) {
      if (escaped === 'count') counted.push(chosen);
      continue;
    }
    targets.push(chosen);
  }
  if (group) {
    targets.push(group);
  } else if (scope === 'tree') {
    targets.push({ target: { kind: 'process', process: tree.root } });
  }
  return { targets, counted, groupShown };
}

function send(
  { target }: Chosen,
  signal: NodeJS.Signals,
  logContext: LogMetadata | undefined
): boolean {
  const pid = target.kind === 'group' ? -target.leader.pid : target.process.pid;
  const failure = sendSignal(pid, signal);
  if (failure) {
    // A negative `pid` names the group.
    logWarn('[ProcessTree] The OS refused a signal to an owned process', {
      pid,
      signal,
      ...failure,
      ...logContext,
    });
  }
  return failure === undefined;
}

/**
 * Ends `tree`: `signal`, then SIGKILL once `graceMs` has passed, each sent
 * once to every target that shows running (`runs`) in the synchronous run
 * that sends it. A root that leads a group is signalled as its group, and
 * so is a recorded descendant in the group while the group runs; once the
 * group does not, such a descendant is signalled by its own PID.
 *
 * Every pass of a round begins with one table read (`OwnedTree.read`) and
 * then, with no await, chooses its targets, asks each one, and signals,
 * deepest recorded descendant first and the root last: so a child a target
 * forks while the stop runs is linked by the next read, while its parent
 * still runs, and gets the round's signal in that pass. Passes go on while
 * a target runs and the round's grace lasts.
 *
 * A table that cannot be read never shows the stop complete: rows still
 * answer for what is recorded, and the outcome is `InspectionFailed`.
 *
 * A group still answering after the OS took its SIGKILL, only through
 * exited members nothing collects, counts as ended once a read shows no
 * member running; one whose SIGKILL was refused may hold a member no read
 * lists. A target once shown ended stays ended: a process is not started
 * again at its token, and a group's number is given to a new group only by
 * a process of that PID, which the group would then show.
 */
export async function endTree(
  tree: OwnedTree,
  {
    signal = 'SIGTERM',
    graceMs,
    scope = 'tree',
    escaped = 'end',
    logContext,
  }: TreeEndOptions
): Promise<TreeEnd> {
  let readFailed = false;
  let signalled = false;
  let killedGroup = false;
  let last: {
    table?: ProcessTableIndex;
    targets: Chosen[];
    counted: Chosen[];
  } = { targets: [], counted: [] };
  const ended = new Set<string>();
  const answer = (
    chosen: Chosen,
    table: ProcessTableIndex | undefined,
    fresh = false
  ) => {
    const key = keyOf(chosen);
    if (ended.has(key)) return false;
    const shown = fresh ? runs(chosen.target) : answerOf(chosen);
    const left =
      shown === true &&
      chosen.target.kind === 'group' &&
      killedGroup &&
      table !== undefined &&
      groupMembersLeft(table.byPid.values(), tree.root.pid).length === 0
        ? false
        : shown;
    if (left === false) ended.add(key);
    return left;
  };
  let running = true;
  for (const round of new Set<NodeJS.Signals>([signal, 'SIGKILL'])) {
    if (!running) break;
    const sent = new Set<string>();
    const deadline = performance.now() + graceMs;
    for (let intervalMs = PASS_FIRST_INTERVAL_MS; ;) {
      const table = await tree.read();
      readFailed ||= table === undefined;
      if (!tree.stillOwned()) {
        return {
          outcome: OwnedFamilyReapOutcome.None,
          survivors: {},
          signalled,
        };
      }
      const pass = choose(tree, table, { scope, escaped }, (group) =>
        answer(group, table)
      );
      last = { table, ...pass };
      running = false;
      for (const chosen of pass.targets) {
        const shown =
          chosen.target.kind === 'group'
            ? pass.groupShown
            : answer(chosen, table);
        running ||= shown !== false;
        const key = keyOf(chosen);
        if (shown !== true || sent.has(key)) continue;
        sent.add(key);
        const accepted = send(chosen, round, logContext);
        signalled ||= accepted;
        killedGroup ||=
          accepted && round === 'SIGKILL' && chosen.target.kind === 'group';
      }
      if (!running || performance.now() >= deadline) break;
      await sleep(intervalMs);
      intervalMs = Math.min(intervalMs * 2, PASS_MAX_INTERVAL_MS);
    }
  }
  const answers = last.targets.map((chosen) =>
    answer(chosen, last.table, true)
  );
  const counted = last.counted.map((chosen) =>
    answer(chosen, last.table, true)
  );
  const stillRuns = (shown: boolean | undefined) => shown === true;
  // A group left running counts the members the last read lists in it, and
  // one when that read lists none: something answers as the group.
  const processesOf = ({ target }: Chosen) =>
    target.kind === 'group' && last.table
      ? Math.max(
          1,
          groupMembersLeft(last.table.byPid.values(), tree.root.pid).length
        )
      : 1;
  const survivors = {
    targeted: last.targets.reduce(
      (sum, chosen, index) =>
        stillRuns(answers[index]) ? sum + processesOf(chosen) : sum,
      0
    ),
    ...(escaped === 'count' && { escaped: counted.filter(stillRuns).length }),
  };
  const outcome =
    readFailed || [...answers, ...counted].includes(undefined)
      ? OwnedFamilyReapOutcome.InspectionFailed
      : survivors.targeted > 0 || (survivors.escaped ?? 0) > 0
        ? OwnedFamilyReapOutcome.Survivors
        : signalled
          ? OwnedFamilyReapOutcome.Terminated
          : OwnedFamilyReapOutcome.None;
  return { outcome, survivors, signalled };
}

/**
 * One synchronous SIGKILL to what `tree` has recorded, for an owner that
 * is gone and cannot wait for a read: the root, or its group, and every
 * recorded descendant the group signal does not reach. Returns the targets
 * that could not be told, which the caller hands to a courier.
 */
export function killTreeNow(tree: OwnedTree): SignalTarget[] {
  const unknown: SignalTarget[] = [];
  const { targets, groupShown } = choose(
    tree,
    undefined,
    { scope: 'tree', escaped: 'end' },
    answerOf
  );
  for (const chosen of targets) {
    const answer =
      chosen.target.kind === 'group' ? groupShown : answerOf(chosen);
    if (answer === true) send(chosen, 'SIGKILL', undefined);
    else if (answer === undefined) unknown.push(chosen.target);
  }
  return unknown;
}
