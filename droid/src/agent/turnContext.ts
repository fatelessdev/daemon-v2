import { TOOL_CALL_ATTRIBUTION_ROLE } from '@factory/common/api/connectors';
import {
  ROOT_TURN_ID_HEADER,
  TURN_ID_HEADER,
  TURN_TRIGGER_HEADER,
} from '@factory/common/llm';
import { hasBtwForkSessionTag } from '@factory/utils/session';

import type { TurnToolContext, UsageTurnAttribution } from '@/agent/types';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import type { ToolCallAttribution } from '@/tools/types';

import type {
  ToolCallAttributedPerson,
  ToolCallAttributionRole,
} from '@factory/common/api/connectors';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';
import type { MessageAuthor } from '@factory/droid-sdk-core/protocol/sessionV2';

interface TurnToolContextState {
  current: TurnToolContext | undefined;
}

function createState(): TurnToolContextState {
  return { current: undefined };
}

const sharedState = createState();
const turnToolContextDescriptor = createAgentServiceDescriptor({
  name: 'TurnToolContext',
  lifecycle: 'agent',
  create: createState,
});

function getState(): TurnToolContextState {
  return getAgentScopedService(turnToolContextDescriptor) ?? sharedState;
}

interface OpenTurnOptions {
  isSideChat?: boolean;
  messageId?: string;
  goalTurnId?: string;
  author?: MessageAuthor;
  usageTurnAttribution?: UsageTurnAttribution;
}

/**
 * The open turn's origin as the headers a model request reports it on. Empty
 * between turns, so a request no turn made reports none.
 */
export function getUsageTurnAttributionHeaders(): Record<string, string> {
  const usageTurnAttribution = getState().current?.usageTurnAttribution;
  return {
    ...(usageTurnAttribution?.turnId && {
      [TURN_ID_HEADER]: usageTurnAttribution.turnId,
    }),
    ...(usageTurnAttribution?.turnTrigger && {
      [TURN_TRIGGER_HEADER]: usageTurnAttribution.turnTrigger,
    }),
    ...(usageTurnAttribution?.rootTurnId && {
      [ROOT_TURN_ID_HEADER]: usageTurnAttribution.rootTurnId,
    }),
  };
}

function createContext(
  turnId: string | undefined,
  options: OpenTurnOptions = {}
): TurnToolContext {
  return {
    turnId,
    isSideChat: options.isSideChat ?? false,
    messageId: options.messageId,
    goalTurnId: options.goalTurnId,
    author: options.author,
    usageTurnAttribution: options.usageTurnAttribution,
    contributors: [],
    requestPrefixPinModelId: undefined,
    skills: undefined,
    catalog: undefined,
  };
}

/**
 * The context of the open turn (or the unclaimed eager build), or undefined
 * when no turn has opened in this scope. Builders that find none run
 * uncached, so callers outside any turn (tests, headless one-shots) keep
 * read-through semantics.
 */
export function getTurnToolContext(): TurnToolContext | undefined {
  return getState().current;
}

/**
 * Who the open turn's tool calls are attributed to, as a snapshot that later
 * changes to the turn do not affect: the user message that opened it, its
 * verified author, and the others who steered it or answered its questions
 * so far, and the turn a sub-agent the call launches reports as its root.
 * Empty outside a turn.
 */
export function captureTurnAttribution(
  sessionId: string | undefined
): ToolCallAttribution {
  const current = getState().current;
  const rootTurnId =
    current?.usageTurnAttribution?.rootTurnId ??
    current?.usageTurnAttribution?.turnId;
  return {
    sessionId,
    messageId: current?.messageId,
    ...(current?.goalTurnId && { goalTurnId: current.goalTurnId }),
    author: current?.author,
    contributors: [...(current?.contributors ?? [])],
    ...(rootTurnId && { rootTurnId }),
  };
}

/**
 * The people a tool call is attributed to, as its backend request names
 * them: the turn's author and contributors from the call's capture, and the
 * person who approved the call's own permission request. Each keeps the
 * backend receipt the daemon stamped on them, if any.
 */
export function toolCallAttributedPeople(
  attribution: ToolCallAttribution | undefined,
  approvedBy: MessageAuthor | undefined
): ToolCallAttributedPerson[] {
  const person = (
    { userId, receipt }: MessageAuthor,
    role: ToolCallAttributionRole
  ): ToolCallAttributedPerson => ({
    userId,
    role,
    ...(receipt && { receipt }),
  });
  return [
    ...(attribution?.author
      ? [person(attribution.author, TOOL_CALL_ATTRIBUTION_ROLE.Author)]
      : []),
    ...(attribution?.contributors ?? []).map((contributor) =>
      person(contributor, TOOL_CALL_ATTRIBUTION_ROLE.Contributor)
    ),
    ...(approvedBy
      ? [person(approvedBy, TOOL_CALL_ATTRIBUTION_ROLE.Approver)]
      : []),
  ];
}
/**
 * Record people who just took part in the open turn: authors of messages
 * folded into it, and people who answered one of its questions. The turn's own
 * author and authors already recorded are skipped, so the list names each
 * other participant once, in arrival order. Nothing is recorded outside a
 * turn.
 */
export function addTurnContributors(
  authors: readonly (MessageAuthor | undefined)[]
): void {
  const { current } = getState();
  if (current === undefined) return;
  for (const author of authors) {
    if (
      author === undefined ||
      author.userId === current.author?.userId ||
      current.contributors.some((known) => known.userId === author.userId)
    ) {
      continue;
    }
    current.contributors.push(author);
  }
}

let currentSessionTagsSource:
  | (() => readonly SessionTag[] | undefined)
  | undefined;

/**
 * The session service registers the current session's live tags here, for
 * services it imports that cannot import it back.
 */
export function setCurrentSessionTagsSource(
  source: () => readonly SessionTag[] | undefined
): void {
  currentSessionTagsSource = source;
}

/** Reads the current session's live tags registered by SessionService. */
export function getCurrentSessionTagsFromSource():
  | readonly SessionTag[]
  | undefined {
  return currentSessionTagsSource?.();
}

/**
 * Whether a call made now belongs to a /btw side chat: the open turn's
 * captured flag, or the current session's tags, so a tag dropped mid-turn
 * cannot loosen the side chat's boundary.
 */
export function isSideChatTurn(
  currentSessionTags: readonly SessionTag[] | undefined
): boolean {
  return (
    getState().current?.isSideChat === true ||
    hasBtwForkSessionTag(currentSessionTags)
  );
}

/** {@link isSideChatTurn} with the registered session tags. */
export function isInSideChat(): boolean {
  return isSideChatTurn(currentSessionTagsSource?.());
}

/**
 * Start `turnId`. An eagerly built, unclaimed context is adopted as this
 * turn's state; any other context is replaced so the new turn re-resolves
 * skills and rebuilds the catalog against current runtime state. Re-opening
 * the current turn (tool rounds within one turn) is a no-op, except that a
 * turn resumed after its captures retired reports its origin again.
 */
export function openTurnToolContext(
  turnId: string,
  options?: OpenTurnOptions
): TurnToolContext {
  const state = getState();
  const { current } = state;
  if (current && current.turnId === turnId) {
    current.usageTurnAttribution ??= options?.usageTurnAttribution;
    return current;
  }
  if (current && current.turnId === undefined) {
    current.turnId = turnId;
    current.isSideChat = options?.isSideChat ?? false;
    current.messageId = options?.messageId;
    current.goalTurnId = options?.goalTurnId;
    current.author = options?.author;
    current.usageTurnAttribution = options?.usageTurnAttribution;
    current.contributors = [];
    return current;
  }
  state.current = createContext(turnId, options);
  return state.current;
}

/**
 * Retire a finished turn's per-turn captures: the side-chat flag, the
 * opening message, the goal turn id, the author, the contributors and the
 * origin. Work that runs before the next turn opens, such as that turn's
 * prompt hooks, then follows the session's live tags rather than a side chat
 * the session has since left, is no longer attributed to the people who took
 * part in the previous turn, and reports no turn with its model requests. The
 * memo stays, so a builder between turns behaves as before.
 */
export function retireTurnCapture(context: TurnToolContext): void {
  context.isSideChat = false;
  context.messageId = undefined;
  context.goalTurnId = undefined;
  context.author = undefined;
  context.usageTurnAttribution = undefined;
  context.contributors = [];
}

/**
 * Open an unclaimed context for a build that runs before a session's first
 * turn (session initialize). A previous session's turn context in the same
 * scope is replaced; an existing unclaimed context is reused so two eager
 * builds share one resolution.
 */
export function openEagerTurnToolContext(): TurnToolContext {
  const state = getState();
  if (state.current === undefined || state.current.turnId !== undefined) {
    state.current = createContext(undefined);
  }
  return state.current;
}

/** Test-only: forget the current context in this scope. */
export function resetTurnToolContextForTests(): void {
  getState().current = undefined;
}
