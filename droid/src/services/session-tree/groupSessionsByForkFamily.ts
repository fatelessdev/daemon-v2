import type { SessionMetadata } from '@/services/types';

/**
 * Groups the visible sessions into fork families: each renders adjacently
 * under its nearest visible ancestor, and families are ordered by their most
 * recent visible member's activity, so a recency-sorted input keeps its order
 * when nothing is forked. Ancestry is resolved through `ancestrySource`, every
 * session whose parent link is known, so a fork stays under a visible
 * grandparent when a search or tab filter hides the session in between.
 * Purely a display reordering: the output always contains exactly the visible
 * sessions (a session whose ancestry loops, from corrupt data, is its own
 * family), plus an indent level for every non-root row. The level is 1 under
 * a root and grows by one only under a nested branch point (a non-root with
 * several visible children), not per generation: a parent link also records
 * compaction handoffs and spec-mode implementation sessions, and such a
 * linear lineage should read as one flat run, not a staircase.
 */
type FamilyMember = Pick<SessionMetadata, 'id' | 'parentId' | 'modifiedTime'>;

export function groupSessionsByForkFamily<Session extends FamilyMember>(
  visibleSessions: readonly Session[],
  ancestrySource: readonly Pick<SessionMetadata, 'id' | 'parentId'>[]
): { sessions: Session[]; forkIndentById: Map<string, number> } {
  const visibleIds = new Set(visibleSessions.map((session) => session.id));
  const parentIdById = new Map(
    ancestrySource.map((session) => [session.id, session.parentId])
  );

  const nearestVisibleAncestorId = (session: Session): string | undefined => {
    const walked = new Set([session.id]);
    let ancestorId = session.parentId;
    while (ancestorId && !walked.has(ancestorId)) {
      if (visibleIds.has(ancestorId)) {
        return ancestorId;
      }
      walked.add(ancestorId);
      ancestorId = parentIdById.get(ancestorId);
    }
    return undefined;
  };

  const visibleParentIdById = new Map(
    visibleSessions.map((session) => [
      session.id,
      nearestVisibleAncestorId(session),
    ])
  );
  // Only an edge whose chain ends at a root may join the family forest; an
  // edge into a parent cycle would leave its whole family unreachable.
  const reachesRoot = (sessionId: string): boolean => {
    const walked = new Set<string>();
    for (
      let id: string | undefined = sessionId;
      id !== undefined;
      id = visibleParentIdById.get(id)
    ) {
      if (walked.has(id)) {
        return false;
      }
      walked.add(id);
    }
    return true;
  };

  const childrenByParentId = new Map<string, Session[]>();
  const roots: Session[] = [];
  for (const session of visibleSessions) {
    const parentId = visibleParentIdById.get(session.id);
    if (parentId && reachesRoot(session.id)) {
      const siblings = childrenByParentId.get(parentId) ?? [];
      siblings.push(session);
      childrenByParentId.set(parentId, siblings);
    } else {
      roots.push(session);
    }
  }

  const byRecencyDesc = (a: Session, b: Session): number =>
    b.modifiedTime.getTime() - a.modifiedTime.getTime();

  const familyRecency = (root: Session): number => {
    let recency = root.modifiedTime.getTime();
    const stack = [...(childrenByParentId.get(root.id) ?? [])];
    while (stack.length > 0) {
      const member = stack.pop()!;
      recency = Math.max(recency, member.modifiedTime.getTime());
      stack.push(...(childrenByParentId.get(member.id) ?? []));
    }
    return recency;
  };

  const sortedRoots = roots
    .map((root) => ({ root, recency: familyRecency(root) }))
    .sort((a, b) => b.recency - a.recency);

  const orderedSessions: Session[] = [];
  const forkIndentById = new Map<string, number>();
  for (const { root } of sortedRoots) {
    // Iterative pre-order: the root row, then each subtree recent-first.
    const stack: Array<{ node: Session; indent: number }> = [
      { node: root, indent: 0 },
    ];
    while (stack.length > 0) {
      const { node, indent } = stack.pop()!;
      orderedSessions.push(node);
      if (indent > 0) {
        forkIndentById.set(node.id, indent);
      }
      const children = (childrenByParentId.get(node.id) ?? []).sort(
        byRecencyDesc
      );
      const childIndent =
        indent === 0 || children.length > 1 ? indent + 1 : indent;
      for (let index = children.length - 1; index >= 0; index--) {
        stack.push({ node: children[index], indent: childIndent });
      }
    }
  }

  return { sessions: orderedSessions, forkIndentById };
}
