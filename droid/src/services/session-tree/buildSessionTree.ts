import {
  MessageRole,
  MessageVisibility,
  isSystemNotice,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { isForkSidebandMessage } from '@factory/runtime/session-paths/fork';
import { isImportedMessageId } from '@factory/utils/session';

import {
  SESSION_TREE_LABEL_MAX_LENGTH,
  SESSION_TREE_PREVIEW_LENGTH,
  SESSION_TREE_TOOL_ARGS_PREVIEW_LENGTH,
  SESSION_TREE_TOOL_PREVIEW_KEYS,
  SESSION_TREE_VISIBLE_KINDS,
} from '@/services/session-tree/constants';
import {
  SessionTreeFilterMode,
  SessionTreeNodeKind,
  SessionTreeSelectionKind,
} from '@/services/session-tree/enums';
import type {
  BuildSessionTreeParams,
  SessionFamilyMember,
  SessionTree,
  SessionTreeEvent,
  SessionTreeNode,
  SessionTreeSelection,
  SessionTreeToolCall,
  SessionTreeVisibleNode,
} from '@/services/session-tree/types';
import type { DroidMessageEvent } from '@/services/types';
import { stripUserMessageSystemBlocks } from '@/utils/escapeUserMessageSystemTags';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type { LocallyPersistedDroidMessage } from '@factory/common/session';

/** Display-safe string for terminal rendering: persisted session content can
 * carry ANSI/OSC escape sequences (conceal, OSC side effects). */
function sanitizeForDisplay(text: string): string {
  return sanitizeTerminalDisplayText(text, { stripSgr: true });
}

/** Truncate at a code-point boundary so surrogate pairs are never split. */
function truncateWithEllipsis(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  const codePoints = [...text];
  if (codePoints.length <= maxLength) {
    return text;
  }
  return `${codePoints.slice(0, maxLength - 1).join('')}…`;
}

function normalizePreview(text: string): string {
  const normalized = sanitizeForDisplay(stripUserMessageSystemBlocks(text))
    .replace(/\s+/g, ' ')
    .trim();
  return truncateWithEllipsis(normalized, SESSION_TREE_PREVIEW_LENGTH);
}

/** One display line for a user-assigned row label; empty clears the label. */
export function normalizeLabel(text: string): string {
  const normalized = sanitizeForDisplay(text).replace(/\s+/g, ' ').trim();
  return truncateWithEllipsis(normalized, SESSION_TREE_LABEL_MAX_LENGTH);
}

function extractText(message: LocallyPersistedDroidMessage): string {
  if (typeof message.content === 'string') {
    return message.content;
  }
  return message.content
    .map((block) => (block.type === 'text' ? block.text : ''))
    .filter((text) => text.trim().length > 0)
    .join('\n');
}

function buildToolArgsPreview(input: Record<string, unknown>): string {
  let value: string | undefined;
  for (const key of SESSION_TREE_TOOL_PREVIEW_KEYS) {
    const candidate = input[key];
    if (typeof candidate === 'string' && candidate.trim()) {
      value = candidate;
      break;
    }
  }
  // No fallback to arbitrary string values: an unrelated field (e.g. a large
  // old_str) makes a misleading preview; the tool name alone is clearer.
  if (value === undefined) {
    return '';
  }
  const normalized = sanitizeForDisplay(value).replace(/\s+/g, ' ').trim();
  return truncateWithEllipsis(
    normalized,
    SESSION_TREE_TOOL_ARGS_PREVIEW_LENGTH
  );
}

function extractToolCalls(
  message: LocallyPersistedDroidMessage
): SessionTreeToolCall[] {
  if (typeof message.content === 'string') {
    return [];
  }
  return message.content.flatMap((block) =>
    block.type === 'tool_use'
      ? [{ name: block.name, argsPreview: buildToolArgsPreview(block.input) }]
      : []
  );
}

function countToolResults(message: LocallyPersistedDroidMessage): number {
  if (typeof message.content === 'string') {
    return 0;
  }
  return message.content.filter((block) => block.type === 'tool_result').length;
}

function isLlmOnly(message: LocallyPersistedDroidMessage): boolean {
  return (
    message.visibility === MessageVisibility.LLMOnly ||
    message.isUserVisible === false
  );
}

function classifyMessageEvent(
  event: DroidMessageEvent
): Pick<
  SessionTreeNode,
  | 'kind'
  | 'textPreview'
  | 'editorText'
  | 'toolCalls'
  | 'toolResultCount'
  | 'selection'
> {
  const { message } = event;

  if (message.role === MessageRole.User) {
    const toolResultCount = countToolResults(message);
    if (toolResultCount > 0) {
      // Keep tool-result messages unselectable (cutting before them would
      // dangle the preceding tool_use), but surface any visible text.
      const textPreview = normalizePreview(extractText(message));
      return {
        kind: SessionTreeNodeKind.ToolActivity,
        ...(textPreview ? { textPreview } : {}),
        toolResultCount,
        selection: SessionTreeSelectionKind.None,
      };
    }
    const rawText = extractText(message);
    const textPreview = normalizePreview(rawText);
    if (isSystemNotice(message) || isLlmOnly(message)) {
      return {
        kind: SessionTreeNodeKind.ToolActivity,
        textPreview,
        selection: SessionTreeSelectionKind.None,
      };
    }
    return {
      kind: SessionTreeNodeKind.UserPrompt,
      textPreview,
      editorText: stripUserMessageSystemBlocks(rawText).trim(),
      selection: SessionTreeSelectionKind.EditResubmit,
    };
  }

  const textPreview = normalizePreview(extractText(message));
  const toolCalls = extractToolCalls(message);
  if (!textPreview) {
    return {
      kind: SessionTreeNodeKind.ToolActivity,
      toolCalls,
      selection: SessionTreeSelectionKind.None,
    };
  }
  return {
    kind: SessionTreeNodeKind.AssistantText,
    textPreview,
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    // Cutting after a message with pending tool calls would dangle them.
    selection:
      toolCalls.length === 0
        ? SessionTreeSelectionKind.ContinueAfter
        : SessionTreeSelectionKind.None,
  };
}

function createNode(event: SessionTreeEvent): SessionTreeNode {
  const base = {
    id: event.id,
    timestamp: event.timestamp,
    sessionIds: [],
    leafOfSessionIds: [],
    isCurrentPosition: false,
    children: [],
  };
  if (event.type === 'compaction_state') {
    return {
      ...base,
      kind: SessionTreeNodeKind.Compaction,
      compactionRemovedCount: event.removedCount,
      selection: SessionTreeSelectionKind.None,
    };
  }
  return { ...base, ...classifyMessageEvent(event) };
}

/**
 * The exclusive cut boundary for "continue after" the event at `eventIndex`:
 * the next user-visible message. LLM-only messages (injected context such as
 * `context-…` events) are skipped so the cut lands on the same id a classic
 * /rewind would use — the snapshot manifest only knows user-visible boundaries,
 * and the LLM-only event rides inside the copy either way. Transcript-only
 * notices are skipped too, since a fork cannot cut before one.
 */
function findForkBoundary(
  member: SessionFamilyMember,
  eventIndex: number
): string | null {
  for (let i = eventIndex + 1; i < member.events.length; i++) {
    const event = member.events[i];
    if (
      event.type === 'message' &&
      !isLlmOnly(event.message) &&
      !isForkSidebandMessage(event.message)
    ) {
      return event.id;
    }
  }
  return null;
}

function byTimestamp(a: SessionTreeNode, b: SessionTreeNode): number {
  // Date-based compare: string compare mis-orders mixed-precision ISO
  // timestamps ('…00Z' vs '…00.500Z'); tiebreak keeps the sort total.
  return (
    Date.parse(a.timestamp) - Date.parse(b.timestamp) ||
    a.timestamp.localeCompare(b.timestamp)
  );
}

/**
 * Merges the fork family into a single DAG keyed by event id. Fork copies
 * preserve event ids, so shared prefixes dedupe into one path and divergence
 * points emerge as nodes with multiple children — no file diffing required.
 */
export function buildSessionTree(params: BuildSessionTreeParams): SessionTree {
  const { members, currentSessionId } = params;

  // Iterate the current session first so sessionIds ordering (and therefore
  // fork-point session preference) favors the session the user is in.
  const orderedMembers = [...members].sort((a, b) => {
    if (a.sessionId === currentSessionId) return -1;
    if (b.sessionId === currentSessionId) return 1;
    return 0;
  });

  const nodesById = new Map<string, SessionTreeNode>();
  const parentByNodeId = new Map<string, string | null>();
  const eventPositionBySession = new Map<
    string,
    { member: SessionFamilyMember; index: number }
  >();

  for (const member of orderedMembers) {
    let previous: SessionTreeNode | null = null;
    for (let index = 0; index < member.events.length; index++) {
      const event = member.events[index];
      // A rename notice is not a turn and no fork can cut at it.
      if (event.type === 'message' && event.message.sessionRename) {
        continue;
      }
      let node = nodesById.get(event.id);
      if (!node) {
        node = createNode(event);
        nodesById.set(event.id, node);
        parentByNodeId.set(node.id, previous?.id ?? null);
        previous?.children.push(node);
      }
      if (!node.sessionIds.includes(member.sessionId)) {
        node.sessionIds.push(member.sessionId);
      }
      const positionKey = `${member.sessionId}:${event.id}`;
      if (!eventPositionBySession.has(positionKey)) {
        eventPositionBySession.set(positionKey, { member, index });
      }
      previous = node;
    }
    if (previous) {
      previous.leafOfSessionIds.push(member.sessionId);
    }
  }

  // Resolve fork points now that ownership is final.
  for (const node of nodesById.values()) {
    if (node.selection === SessionTreeSelectionKind.None) {
      continue;
    }
    const owningSessionId = node.sessionIds[0];
    if (!owningSessionId) {
      node.selection = SessionTreeSelectionKind.None;
      continue;
    }
    if (node.selection === SessionTreeSelectionKind.EditResubmit) {
      if (isImportedMessageId(node.id)) {
        node.selection = SessionTreeSelectionKind.None;
        continue;
      }
      node.forkPoint = { sessionId: owningSessionId, beforeMessageId: node.id };
      continue;
    }
    const position = eventPositionBySession.get(
      `${owningSessionId}:${node.id}`
    );
    if (!position) {
      node.selection = SessionTreeSelectionKind.None;
      continue;
    }
    const beforeMessageId = findForkBoundary(position.member, position.index);
    if (isImportedMessageId(beforeMessageId)) {
      node.selection = SessionTreeSelectionKind.None;
      continue;
    }
    node.forkPoint = { sessionId: owningSessionId, beforeMessageId };
  }

  const roots: SessionTreeNode[] = [];
  for (const node of nodesById.values()) {
    if (parentByNodeId.get(node.id) === null) {
      roots.push(node);
    }
    node.children.sort(byTimestamp);
  }
  roots.sort(byTimestamp);

  const currentMember = orderedMembers.find(
    (member) => member.sessionId === currentSessionId
  );
  // The current position is a conversational position: a trailing meta event
  // (e.g. an appended compaction_state or its saved notice) must not un-mark
  // the last message, or the real tip would stay selectable and Enter would
  // clone the session.
  const currentLeafEvent =
    currentMember?.events.findLast(
      (event) =>
        event.type === 'message' && !isForkSidebandMessage(event.message)
    ) ?? currentMember?.events.at(-1);
  const currentPositionNodeId = currentLeafEvent?.id ?? null;
  if (currentPositionNodeId) {
    const node = nodesById.get(currentPositionNodeId);
    if (node) {
      node.isCurrentPosition = true;
    }
  }

  const sessions = new Map(
    orderedMembers.map((member) => [
      member.sessionId,
      {
        sessionId: member.sessionId,
        title: sanitizeForDisplay(
          member.summary.title?.trim() || member.sessionId
        ),
        isCurrent: member.sessionId === currentSessionId,
        isHidden: member.isHidden,
        eventCount: member.events.length,
      },
    ])
  );

  return { roots, nodesById, sessions, currentPositionNodeId };
}

/**
 * Translates a filter mode into a visibility predicate for
 * projectVisibleTree. LabeledOnly is strict membership in `labeledIds`,
 * matching pi: no kind set and no tip override, so an empty label set renders
 * the empty state rather than the tree skeleton.
 */
export function isNodeVisible(
  node: SessionTreeNode,
  mode: SessionTreeFilterMode,
  labeledIds: ReadonlySet<string>
): boolean {
  if (mode === SessionTreeFilterMode.LabeledOnly) {
    return labeledIds.has(node.id);
  }
  if (SESSION_TREE_VISIBLE_KINDS[mode].has(node.kind)) {
    return true;
  }
  // Always keep the current position and session tips so branches cannot
  // vanish entirely under a narrow filter.
  return node.isCurrentPosition || node.leafOfSessionIds.length > 0;
}

/**
 * Resolves what selecting a node should do:
 * 1. Tip of another session → resume it (no new session created). This wins
 *    even at the current position or on tool/compaction nodes: after a
 *    full-copy fork the shared tip is the only handle on the twin session,
 *    and a session ending in tool activity is only reachable via its tip.
 * 2. The current position → nothing (already here).
 * 3. Editable / continuable node → fork at its fork point.
 */
export function resolveNodeSelection(
  node: SessionTreeNode,
  currentSessionId: string
): SessionTreeSelection | null {
  const resumableSessionId = node.leafOfSessionIds.find(
    (sessionId) => sessionId !== currentSessionId
  );
  if (resumableSessionId) {
    return { type: 'resume', sessionId: resumableSessionId };
  }
  if (node.isCurrentPosition) {
    return null;
  }
  if (
    node.selection === SessionTreeSelectionKind.EditResubmit &&
    node.forkPoint
  ) {
    return { type: 'edit-resubmit', node, forkPoint: node.forkPoint };
  }
  if (
    node.selection === SessionTreeSelectionKind.ContinueAfter &&
    node.forkPoint
  ) {
    return { type: 'continue-after', node, forkPoint: node.forkPoint };
  }
  return null;
}

/**
 * Projects the tree for a visibility predicate: hidden nodes are spliced out
 * and their visible descendants are promoted to the nearest visible ancestor.
 * Iterative post-order: tree depth equals the event count on long sessions,
 * so a recursive projection can overflow the call stack.
 * Callers derive the predicate from UI state — see isNodeVisible for the
 * filter-mode translation.
 */
export function projectVisibleTree(
  roots: readonly SessionTreeNode[],
  isVisible: (node: SessionTreeNode) => boolean
): SessionTreeVisibleNode[] {
  const byNodeTimestamp = (
    a: SessionTreeVisibleNode,
    b: SessionTreeVisibleNode
  ): number => byTimestamp(a.node, b.node);

  // Pre-order collection; processing it in reverse visits children before
  // their parents, which is all the post-order guarantee the splice needs.
  const ordered: SessionTreeNode[] = [];
  const collectStack: SessionTreeNode[] = [];
  for (let index = roots.length - 1; index >= 0; index--) {
    collectStack.push(roots[index]);
  }
  while (collectStack.length > 0) {
    const node = collectStack.pop()!;
    ordered.push(node);
    for (let index = node.children.length - 1; index >= 0; index--) {
      collectStack.push(node.children[index]);
    }
  }

  const projectedById = new Map<string, SessionTreeVisibleNode[]>();
  for (let index = ordered.length - 1; index >= 0; index--) {
    const node = ordered[index];
    // Re-sort after promotion: a promoted grandchild should order by its own
    // timestamp, not by its hidden parent's position among the siblings.
    const children = node.children
      .flatMap((child) => projectedById.get(child.id) ?? [])
      .sort(byNodeTimestamp);
    projectedById.set(
      node.id,
      isVisible(node) ? [{ node, children }] : children
    );
  }

  return roots
    .flatMap((root) => projectedById.get(root.id) ?? [])
    .sort(byNodeTimestamp);
}
