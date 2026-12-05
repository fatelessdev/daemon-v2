import {
  AutomationRunConfig,
  AutomationTriggerType,
} from '@factory/common/api/v0/automations';
import {
  MAX_CHAIN_DEPTH,
  MAX_NEXT_AUTOMATION_IDS,
} from '@factory/common/automations';

import {
  ChainedShapeRejection,
  ChainSourceRejection,
  ChainTargetRejection,
} from './enums';
import { isLocalAutomation } from './locality';

import type {
  ChainedShapeCandidate,
  ChainSourceCandidate,
  ChainSourceShapeRejection,
  ChainTargetCandidate,
  ChainTargetShapeRejection,
} from './types';

/**
 * Why a record whose trigger type is `Automation` (chained) cannot be
 * persisted as shaped, or `undefined` when it can (or when it is not
 * chained at all). A chained automation has no schedule of its own and
 * a local-class daemon's HEARTBEAT.md contract requires one, so it has no
 * on-disk form: the backend dispatches it doc-sourced onto a computer (a
 * Factory-managed one or a BYOM machine) or an execution template. It
 * receives no payload, so a payload filter can never match. One rule for
 * every writer (create, update, fork) so a record the dispatcher cannot
 * start is never minted.
 *
 * Locality is read from `machineId`. A chained record is remote-class
 * whatever computer it targets: the writers never stamp `LOCAL_MACHINE_ID`
 * on one, even for a BYOM computer (unlike a scheduled record, which that
 * machine's daemon owns on disk), so a local-class chained record is one no
 * daemon can start.
 */
export function getChainedShapeRejection(
  candidate: ChainedShapeCandidate
): ChainedShapeRejection | undefined {
  if (candidate.triggerType !== AutomationTriggerType.Automation) {
    return undefined;
  }
  if (!candidate.computerId && !candidate.executionTemplateId) {
    return ChainedShapeRejection.TargetMissing;
  }
  if (isLocalAutomation(candidate)) {
    return ChainedShapeRejection.TargetLocal;
  }
  if (candidate.schedule) {
    return ChainedShapeRejection.ScheduleUnsupported;
  }
  if (candidate.triggerConfig?.payloadRegex) {
    return ChainedShapeRejection.PayloadFilterUnsupported;
  }
  return undefined;
}

/**
 * Why `target` cannot be chained after another automation as it is shaped,
 * or `undefined` when it can. CI automations run in GitHub Actions, never on
 * a backend-started run, and a GitHub automation's run needs the event
 * that started it. The dispatcher can start a run on a Droid Computer,
 * on an execution template, on the machine the organization's default
 * delegation config resolves for a record on the organization default
 * (`runConfig`), or, over the relay, on the daemon of a BYOM machine the
 * target carries as its `computerId` (`isLocalByomAutomation` in
 * `./locality`). A local-class record is reachable only that way, and
 * only as one the host's daemon owns on disk, which means a
 * Schedule-triggered record: that daemon runs the automations it finds in
 * its HEARTBEAT.md files, and a chained ({@link getChainedShapeRejection}),
 * webhook, or Slack record has no on-disk form, so relaying it there finds
 * nothing to start. A pure-local record (no `computerId`) or one with no
 * run target at all has nothing the backend can reach either. Writers
 * refuse such an automation a new source (it can still keep or drop the
 * ones it has); the dispatcher re-applies the rule through
 * `getChainTargetRejection`.
 */
export function getChainTargetShapeRejection(
  target: Omit<ChainTargetCandidate, 'id' | 'ownerId'>
): ChainTargetShapeRejection | undefined {
  if (
    target.triggerType === AutomationTriggerType.CI ||
    target.triggerType === AutomationTriggerType.Github
  ) {
    return ChainTargetRejection.UnsupportedTriggerType;
  }
  const reachable = isLocalAutomation(target)
    ? Boolean(target.computerId) &&
      target.triggerType === AutomationTriggerType.Schedule
    : Boolean(
        target.computerId ||
        target.executionTemplateId ||
        target.runConfig === AutomationRunConfig.OrgDefault
      );
  if (!reachable) {
    return ChainTargetRejection.LocalOnly;
  }
  return undefined;
}

/**
 * Why an automation cannot be a chain target (`nextAutomationIds` entry) of
 * the given source, or `undefined` when it can. The edge is authored on the
 * target ("chained after"), so this predicate is what the dispatcher applies
 * at fire time (the `target_invalid` skip) against a target that may have
 * drifted since the edge was written (retyped, forked, moved).
 *
 * Existence, deletion, and cycles are the caller's job: they need the
 * owner's whole graph, which a single-target predicate cannot see.
 */
export function getChainTargetRejection({
  sourceId,
  sourceOwnerId,
  target,
}: {
  sourceId: string | undefined;
  sourceOwnerId: string;
  target: ChainTargetCandidate;
}): ChainTargetRejection | undefined {
  if (sourceId !== undefined && target.id === sourceId) {
    return ChainTargetRejection.Self;
  }
  if (target.ownerId !== sourceOwnerId) {
    return ChainTargetRejection.DifferentOwner;
  }
  return getChainTargetShapeRejection(target);
}

/**
 * Whether runs of each trigger type can start the automations chained after
 * it. A CI automation runs in GitHub Actions, so the backend never sees its
 * runs end; every other type's runs end through a backend terminal writer,
 * Slack runs included. Complete, so a new trigger type must decide; a value
 * this build does not know (written by a newer one) reads as unable.
 */
const TRIGGER_TYPE_STARTS_CHAIN: Record<AutomationTriggerType, boolean> = {
  [AutomationTriggerType.Schedule]: true,
  [AutomationTriggerType.CI]: false,
  [AutomationTriggerType.Slack]: true,
  [AutomationTriggerType.Webhook]: true,
  [AutomationTriggerType.Automation]: true,
  [AutomationTriggerType.Github]: true,
};

/**
 * Why runs of `source` can never start a chained automation, whatever the
 * target, or `undefined` when they can: the source-side counterpart of
 * `getChainTargetShapeRejection`.
 */
export function getChainSourceShapeRejection(
  source: Pick<ChainSourceCandidate, 'triggerType' | 'targetSessionId'>
): ChainSourceShapeRejection | undefined {
  // A record written before trigger types existed has none and has always
  // been a valid source.
  if (
    source.triggerType !== undefined &&
    TRIGGER_TYPE_STARTS_CHAIN[source.triggerType] !== true
  ) {
    return ChainSourceRejection.UnsupportedTriggerType;
  }
  // A shared-session automation delivers each run into one existing session,
  // where the run settles as a delivery and never fires a chain.
  if (source.targetSessionId) {
    return ChainSourceRejection.SharedSessionSource;
  }
  return undefined;
}

/**
 * Why an automation cannot be a chain source ("chained after" entry) of the
 * given target, or `undefined` when it can. Applied at write time
 * (create/update validation and the picker's client-side filter). A source
 * can be any scheduled, webhook, Slack, or chained automation of the same
 * owner that does not deliver into a shared session, whatever its locality:
 * its runs reach the backend either way.
 *
 * Existence, deletion, and cycles are the caller's job.
 */
export function getChainSourceRejection({
  targetId,
  targetOwnerId,
  source,
}: {
  /** Undefined on create when the client did not supply an id. */
  targetId: string | undefined;
  targetOwnerId: string;
  source: ChainSourceCandidate;
}): ChainSourceRejection | undefined {
  if (targetId !== undefined && source.id === targetId) {
    return ChainSourceRejection.Self;
  }
  if (source.ownerId !== targetOwnerId) {
    return ChainSourceRejection.DifferentOwner;
  }
  const shapeRejection = getChainSourceShapeRejection(source);
  if (shapeRejection) {
    return shapeRejection;
  }
  // The edge lands on the source's `nextAutomationIds`, so the source's
  // fan-out cap is what bounds it. An edge already present costs nothing.
  // Candidates come from persistence projections too, where a doc written
  // before the field existed has no `nextAutomationIds` at all.
  const edges = source.nextAutomationIds ?? [];
  if (
    edges.length >= MAX_NEXT_AUTOMATION_IDS &&
    (targetId === undefined || !edges.includes(targetId))
  ) {
    return ChainSourceRejection.AtCapacity;
  }
  return undefined;
}

/**
 * The owner's chain graph as it will read once `targetId` is triggered by
 * exactly `sourceIds`: the target is added to each listed source's edges and
 * removed from every other automation's. `graph` maps automation id -> its
 * persisted `nextAutomationIds`; entries are copied, never mutated.
 */
function applyChainSources({
  targetId,
  sourceIds,
  graph,
}: {
  targetId: string;
  sourceIds: readonly string[];
  graph: ReadonlyMap<string, readonly string[] | undefined>;
}): Map<string, readonly string[]> {
  const wanted = new Set(sourceIds);
  const next = new Map<string, readonly string[]>();
  for (const [id, edges] of graph) {
    const without = (edges ?? []).filter((edge) => edge !== targetId);
    next.set(id, wanted.has(id) ? [...without, targetId] : without);
  }
  // A source the graph does not know (the caller should have rejected it)
  // still gets its edge so the cycle check sees the write as it would land.
  for (const id of sourceIds) {
    if (!next.has(id)) {
      next.set(id, [targetId]);
    }
  }
  return next;
}

/**
 * Whether adding `edges` from `sourceId` would close a cycle over the owner's
 * chain graph. `graph` maps automation id -> its persisted `nextAutomationIds`;
 * the source's persisted edges are replaced by `edges`, so a pending edit is
 * checked as it will be written. Ids absent from `graph` (deleted, or another
 * owner's) are leaves.
 */
function wouldCreateChainCycle({
  sourceId,
  edges,
  graph,
}: {
  sourceId: string;
  edges: readonly string[];
  graph: ReadonlyMap<string, readonly string[] | undefined>;
}): boolean {
  const next = (id: string): readonly string[] =>
    id === sourceId ? edges : (graph.get(id) ?? []);
  // A cycle through the source exists iff the source is reachable from one
  // of its own out-edges. Iterative DFS with a visited set bounds the walk
  // to the owner's graph even when it already contains a cycle elsewhere.
  const visited = new Set<string>();
  const stack = [...edges];
  for (
    let current = stack.pop();
    current !== undefined;
    current = stack.pop()
  ) {
    if (current === sourceId) {
      return true;
    }
    if (visited.has(current)) {
      continue;
    }
    visited.add(current);
    stack.push(...next(current));
  }
  return false;
}

/**
 * Whether making `targetId` triggered by exactly `sourceIds` would close a
 * cycle over the owner's chain graph: after the edges are applied, the
 * target can reach itself through its own out-edges. A target with no
 * out-edges (a fresh create, or a leaf) can never be part of a cycle.
 */
export function wouldChainSourcesCreateCycle({
  targetId,
  sourceIds,
  graph,
}: {
  targetId: string;
  sourceIds: readonly string[];
  graph: ReadonlyMap<string, readonly string[] | undefined>;
}): boolean {
  if (sourceIds.includes(targetId)) {
    return true;
  }
  const applied = applyChainSources({ targetId, sourceIds, graph });
  return wouldCreateChainCycle({
    sourceId: targetId,
    edges: applied.get(targetId) ?? [],
    graph: applied,
  });
}

/**
 * How many automations the longest run of edges from an automation holds,
 * itself included, walking `next` (each automation's edges in the direction
 * walked). Lengths are memoized across calls.
 *
 * A loop that predates the cycle check counts whole: every automation in a
 * strongly connected group gets the group's size plus the longest run leaving
 * the group. That is exact on a graph without loops and never under-counts
 * one with them. Cutting the walk where it re-enters itself instead would
 * memoize a length that depends on which automation was asked about first.
 */
function chainLengthCounter(
  next: (id: string) => readonly string[]
): (id: string) => number {
  const order = new Map<string, number>();
  const open: string[] = [];
  const lengths = new Map<string, number>();
  // Tarjan's algorithm. Returns the earliest walk order `id` loops back to,
  // and closes `id`'s group once nothing in it loops back past `id`. Groups
  // close after every group they lead to, so those lengths are known.
  const visit = (id: string): number => {
    const index = order.size;
    order.set(id, index);
    open.push(id);
    let low = index;
    for (const child of next(id)) {
      const reached = order.get(child);
      if (reached === undefined) {
        low = Math.min(low, visit(child));
      } else if (!lengths.has(child)) {
        // Reached but not closed: still open in this walk, so a loop.
        low = Math.min(low, reached);
      }
    }
    if (low < index) {
      return low;
    }
    const group = open.splice(open.lastIndexOf(id));
    let beyond = 0;
    for (const member of group) {
      for (const child of next(member)) {
        // Members have no length yet, so only edges leaving the group count.
        beyond = Math.max(beyond, lengths.get(child) ?? 0);
      }
    }
    for (const member of group) {
      lengths.set(member, group.length + beyond);
    }
    return low;
  };
  return (id) => {
    if (!order.has(id)) {
      visit(id);
    }
    return lengths.get(id) ?? 1;
  };
}

/**
 * The sources in `sourceIds` whose edge to `targetId` would make a chain more
 * than `MAX_CHAIN_DEPTH` automations deep once the target is chained after
 * exactly `sourceIds`: the longest chain ending at the source plus the longest
 * one starting at the target. `graph` maps automation id -> its persisted
 * `nextAutomationIds`. Both are measured on the graph as the write leaves it,
 * so an edge into the target that the edit drops no longer counts, even one
 * that closed a loop that predates the cycle check.
 *
 * Only new edges are checked: rewriting the target's sources cannot lengthen
 * a chain through an edge it keeps, so a chain built before the limit stays
 * editable. Without a `targetId` (a create) the target starts no chain yet.
 * An edge to an id absent from `graph` (deleted) is not counted, since the
 * dispatcher never starts it. Cycles are `wouldChainSourcesCreateCycle`'s job.
 */
export function findChainSourcesOverDepthLimit({
  targetId,
  sourceIds,
  graph,
}: {
  targetId: string | undefined;
  sourceIds: readonly string[];
  graph: ReadonlyMap<string, readonly string[] | undefined>;
}): string[] {
  const added =
    targetId === undefined
      ? sourceIds
      : sourceIds.filter((id) => !(graph.get(id) ?? []).includes(targetId));
  if (added.length === 0) {
    return [];
  }
  const applied: ReadonlyMap<string, readonly string[] | undefined> =
    targetId === undefined
      ? graph
      : applyChainSources({ targetId, sourceIds, graph });
  const parents = new Map<string, string[]>();
  for (const [id, edges] of applied) {
    for (const edge of edges ?? []) {
      const listed = parents.get(edge);
      if (listed) {
        listed.push(id);
      } else {
        parents.set(edge, [id]);
      }
    }
  }
  const longestEndingAt = chainLengthCounter((id) => parents.get(id) ?? []);
  const longestStartingAt =
    targetId === undefined
      ? 1
      : chainLengthCounter((id) =>
          (applied.get(id) ?? []).filter((edge) => graph.has(edge))
        )(targetId);
  return added.filter(
    (id) => longestEndingAt(id) + longestStartingAt > MAX_CHAIN_DEPTH
  );
}
