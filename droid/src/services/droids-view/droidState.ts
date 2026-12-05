import { isDeepStrictEqual } from 'node:util';

import { PullRequestState } from '@factory/common/api/pull-requests';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  MISSION_SESSION_TAG,
  MISSION_V2_SESSION_TAG,
  MissionV2SessionKind,
  SESSION_TAG_AUTOMATION,
  SESSION_TAG_BTW_FORK,
  SESSION_TAG_EXEC,
  SESSION_TAG_MISSION_ORCHESTRATOR,
  SESSION_TAG_MISSION_WORKER,
  SESSION_TAG_PULL_REQUEST_REVIEW,
  SESSION_TAG_REMOTE_DELEGATION_LIFECYCLE,
  SESSION_TAG_SOFTWARE_FACTORY_AUTOMATION,
  SESSION_TAG_SOFTWARE_FACTORY_WORKER,
  SESSION_TAG_SUBAGENT,
} from '@factory/common/session';
import { ActivitySource } from '@factory/daemon-sdk/activity';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import {
  DroidIdleActivity,
  DroidWorkingState,
  toTurnState,
  type AskUserQuestion,
  type DroidDisplayState,
  type SubagentInvocationSummary,
} from '@factory/droid-sdk-core/protocol/droid';
import { SessionArtifactKind } from '@factory/droid-sdk-core/protocol/session';
import {
  MessageContentBlockType,
  MessageRole,
  MessageRoleNoSystem,
  type FactoryDroidMessage,
  type RuntimeContentBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { DroidInteractionMode } from '@factory/droid-sdk-core/protocol/shared';
import {
  TOOL_LLM_ID_ASK_USER,
  TOOL_LLM_ID_MESSAGE_USER,
  TOOL_LLM_ID_SEND_MESSAGE,
} from '@factory/droid-sdk-core/protocol/tools';
import { logInfo, logWarn } from '@factory/logging';
import { getFlag } from '@factory/runtime/feature-flags';
import { readSavedAskUserQuestions } from '@factory/utils/askUser';
import {
  formatPullRequestReference,
  parseSupportedPullRequest,
} from '@factory/utils/git';
import { shouldBeVisibleToUI } from '@factory/utils/messages';
import {
  getMissionV2SessionTagMetadata,
  getSubagentSessionTaskTitle,
  isMissionV2OrchestratorSession,
} from '@factory/utils/session';
import {
  getActedOnPullRequests,
  getActedOnPullRequestState,
} from '@factory/utils/sessionArtifacts';

import {
  DROID_GROUP_ORDER,
  DROIDS_VIEW_PREVIEW_MAX_CHARS,
  DROIDS_VIEW_PREVIEW_READ_LIMIT,
  EMPTY_PREVIEW,
  DROIDS_VIEW_READY_LIMIT,
  TEMPLATE_LAUNCH_MACHINE_ID_PREFIX,
} from '@/services/droids-view/constants';
import {
  DroidEligibility,
  DroidGroup,
  DroidPromptKind,
  DroidSource,
  PendingDroidPromptKind,
} from '@/services/droids-view/enums';
import type {
  Droid,
  DroidComparator,
  DroidPullRequest,
  DroidRank,
  DroidsExitImpact,
  DroidGroupSection,
  DroidNode,
  DroidPreview,
  DroidPrompt,
  DroidSeenSnapshot,
  HeardActivity,
  PendingDroidPrompt,
  PullRequestSession,
  RemoteCall,
  SessionPreviewRead,
  SessionPreviewReader,
  SessionPullRequest,
  SessionRun,
} from '@/services/droids-view/types';
import { MachineKind, MachineState } from '@/services/machines/enums';
import type { MachineEntry } from '@/services/machines/types';
import { isByomDialPending } from '@/services/machines/utils';
import { getTaskInvocationByChildSessionId } from '@/services/task-invocations/taskInvocationStore';
import type { SessionMetadata } from '@/services/types';
import { createTranscriptBlockFilter } from '@/utils/deriveCliMessages';
import { isVisibleUserMessage } from '@/utils/sessionTitleSource';
import { drawsNoTranscriptRow } from '@/utils/transcriptLiveness';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type {
  MultiSessionStateManager,
  PendingPermission,
} from '@factory/daemon-sdk';
import type { ActivitySnapshot } from '@factory/daemon-sdk/activity';
import type {
  SessionArtifact,
  SessionTag,
} from '@factory/droid-sdk-core/protocol/session';
import type {
  ActedOnPullRequest,
  SessionArtifactLists,
} from '@factory/utils/sessionArtifacts';

/**
 * The newest Task invocation that started `sessionId` on this host, for the
 * views and recovery that can do without it: a ledger that can't be read is
 * logged and reads as no invocation, like one that has none. A caller that
 * must tell the two apart reads `getTaskInvocationByChildSessionId`.
 */
export function readSubagentInvocation(sessionId: string) {
  try {
    return getTaskInvocationByChildSessionId(sessionId);
  } catch (error) {
    logWarn('[DroidsView] Could not read the subagent invocation', {
      sessionId,
      cause: error,
    });
  }
}

const EXCLUDED_SESSION_TAGS: ReadonlySet<string> = new Set([
  MISSION_SESSION_TAG,
  MISSION_V2_SESSION_TAG,
  SESSION_TAG_AUTOMATION,
  SESSION_TAG_BTW_FORK,
  SESSION_TAG_EXEC,
  SESSION_TAG_MISSION_ORCHESTRATOR,
  SESSION_TAG_MISSION_WORKER,
  SESSION_TAG_PULL_REQUEST_REVIEW,
  SESSION_TAG_REMOTE_DELEGATION_LIFECYCLE,
  // Persisted Software Factory sessions still come back from the backend
  // session list.
  SESSION_TAG_SOFTWARE_FACTORY_WORKER,
  SESSION_TAG_SOFTWARE_FACTORY_AUTOMATION,
]);

let droidsViewFlag: boolean | undefined;
const droidsViewFlagLatched = Promise.withResolvers<void>();

/**
 * Reads `droids_view` once, after the startup flag fetch, and keeps the value
 * for the life of the process so the view never appears or disappears while
 * droids are running. A startup fetch that ended without a remote answer (a
 * failed load, or an expired principal budget) latches what was in force
 * then, the compiled default included: a later commit would make the view
 * appear mid-process, which is the flip this latch exists to prevent.
 */
export function latchDroidsViewFlag(): void {
  droidsViewFlag ??= getFlag(FactoryFeatureFlags.DroidsView);
  droidsViewFlagLatched.resolve();
}

/**
 * Resolves once `droids_view` is latched. Routing a session to another
 * machine reads the flag, so it waits for this: routed before the latch, a
 * session would miss the Droids view the flag turns on.
 */
export function whenDroidsViewFlagLatched(): Promise<void> {
  return droidsViewFlagLatched.promise;
}

export function isDroidsViewEnabled(): boolean {
  return droidsViewFlag ?? false;
}

/** The Missions 2.0 mission the session's tags place it in. */
export function getDroidMission(
  tags: readonly SessionTag[] | null | undefined
): MissionV2SessionTagMetadata | null {
  return getMissionV2SessionTagMetadata(tags ?? undefined) ?? null;
}

export function getDroidEligibility(session: {
  tags?: readonly SessionTag[] | null;
  interactionMode?: DroidInteractionMode | null;
  decompSessionType?: unknown;
}): DroidEligibility {
  // A lead lists as a droid, so every mission can be reached from the Droids
  // view; its agents nest under it from the mission's roster.
  if (isMissionV2OrchestratorSession(session.tags ?? undefined)) {
    return DroidEligibility.Droid;
  }
  if (
    (session.decompSessionType !== undefined &&
      session.decompSessionType !== null) ||
    session.interactionMode === DroidInteractionMode.Mission ||
    session.tags?.some((tag) => EXCLUDED_SESSION_TAGS.has(tag.name))
  ) {
    return DroidEligibility.Excluded;
  }
  if (session.tags?.some((tag) => tag.name === SESSION_TAG_SUBAGENT)) {
    return DroidEligibility.Child;
  }
  return DroidEligibility.Droid;
}

/**
 * Whether a session matches a filter's search of older droids: its title
 * contains `query`, ignoring case, or its id starts with it, as the list
 * filter matches an id.
 */
export function matchesDroidSearch(
  session: { id: string; title?: string | null },
  query: string
): boolean {
  const needle = query.toLowerCase();
  return (
    session.id.toLowerCase().startsWith(needle) ||
    (session.title ?? '').toLowerCase().includes(needle)
  );
}

/**
 * The sessions in this machine's index that match a filter's search of
 * older droids, as idle droids on this machine, kept by the rules that
 * list a droid. The index keeps tag names without their metadata, so a
 * Missions 2.0 lead can't be told from its agents and is left out.
 */
export function findLocalDroidMatches(
  sessions: readonly SessionMetadata[],
  query: string
): Droid[] {
  return sessions.flatMap((session) => {
    if (
      getDroidEligibility({
        tags: session.tags?.map((name) => ({ name })),
        decompSessionType: session.decompSessionType,
      }) !== DroidEligibility.Droid ||
      !matchesDroidSearch(session, query)
    ) {
      return [];
    }
    return [
      {
        sessionId: session.id,
        parentSessionId: null,
        machineId: LOCAL_MACHINE_ID,
        // Opening it resumes it in this TUI, as picking it in /sessions does.
        source: DroidSource.ThisTui,
        joinOrdinal: session.createdTime.getTime(),
        title: session.title,
        cwd: session.cwd ?? '',
        worktree: null,
        workingState: DroidWorkingState.Idle,
        queuedCount: 0,
        prompt: null,
        preview: EMPTY_PREVIEW,
        stopping: false,
        starting: false,
        startFailure: null,
        lastActivityAt: session.modifiedTime.getTime(),
        titlePending: false,
        firstMessage: '',
        subagentType: null,
        mission: null,
        pullRequest: null,
      },
    ];
  });
}

/**
 * A subagent row's type, shown in a column of its own, and its task title.
 * Until the subagent's session has a title, the title is its Task call's
 * description.
 */
export function getSubagentRowLabel(
  title: string,
  summary: SubagentInvocationSummary | undefined
): { title: string; subagentType: string | null } {
  const subagentType = summary?.subagentType || null;
  const task = subagentType
    ? getSubagentSessionTaskTitle({ title, subagentType })
    : title;
  return { title: task || summary?.description || '', subagentType };
}

/**
 * The requests the sessions acted on that the CLI can name. It names one by
 * its URL alone, which cannot say which provider a self-hosted instance
 * runs, so those are left out.
 */
function getNamedActedOnPullRequests(
  artifactLists: SessionArtifactLists
): ActedOnPullRequest[] {
  return getActedOnPullRequests(artifactLists).filter(
    ({ url }) => parseSupportedPullRequest(url) !== null
  );
}

/**
 * The droid's pull or merge request: the newest open one it created or
 * updated, else the newest it acted on at all (created, updated, closed or
 * merged). Droids often work in a worktree they made under their folder, so
 * the request is read from what the session recorded rather than from the
 * folder's branch.
 */
export function getDroidPullRequest(
  artifacts: readonly SessionArtifact[] | null | undefined
): DroidPullRequest | null {
  let newest: ActedOnPullRequest | null = null;
  let newestOpen: ActedOnPullRequest | null = null;
  for (const pullRequest of getNamedActedOnPullRequests([
    artifacts ?? undefined,
  ])) {
    const at = pullRequest.recordedAtMs;
    if (Number.isNaN(at)) continue;
    // Requests recorded at the same time keep the order they first appeared
    // in, so the later one wins.
    if (!newest || at >= newest.recordedAtMs) newest = pullRequest;
    // A session keeps one record per request, and its `create` outranks a
    // later merge or close, so a request it opened reads as open for good.
    const open =
      getActedOnPullRequestState({
        lastAction: pullRequest.lastAction,
        state: undefined,
      }) === PullRequestState.Open;
    if (open && (!newestOpen || at >= newestOpen.recordedAtMs)) {
      newestOpen = pullRequest;
    }
  }
  const chosen = newestOpen ?? newest;
  const reference = chosen && parseSupportedPullRequest(chosen.url);
  if (!chosen || !reference) return null;
  return { label: formatPullRequestReference(reference), url: chosen.url };
}

/**
 * Every pull request the sessions acted on, folded by URL as the desktop's
 * PRs pane folds them. Each shows under the first session, in the order
 * given, that acted on it.
 */
export function collectSessionPullRequests<S extends PullRequestSession>(
  sessions: readonly S[]
): SessionPullRequest<S>[] {
  const owners = new Map<string, S>();
  for (const session of sessions) {
    for (const { url } of getNamedActedOnPullRequests([
      session.pullRequestArtifacts,
    ])) {
      if (!owners.has(url)) owners.set(url, session);
    }
  }
  // Every folded URL came from some session's own fold above.
  return getNamedActedOnPullRequests(
    sessions.map(({ pullRequestArtifacts }) => pullRequestArtifacts)
  ).flatMap((pullRequest) => {
    const session = owners.get(pullRequest.url);
    return session ? [{ pullRequest, session }] : [];
  });
}

/**
 * A session's pull request artifacts; rosters keep only these, since nothing
 * else reads the rest.
 */
export function getPullRequestArtifacts(
  artifacts: readonly SessionArtifact[] | null | undefined
): SessionArtifact[] {
  return (
    artifacts?.filter(
      (artifact) => artifact.kind === SessionArtifactKind.PullRequest
    ) ?? []
  );
}

export function samePullRequest(
  left: DroidPullRequest | null,
  right: DroidPullRequest | null
): boolean {
  // The label is derived from the URL.
  return left?.url === right?.url;
}

export function samePreview(left: DroidPreview, right: DroidPreview): boolean {
  return (
    left.text === right.text &&
    left.toolName === right.toolName &&
    left.awaitingFirstStep === right.awaitingFirstStep
  );
}

export function samePrompt(
  left: DroidPrompt | null,
  right: DroidPrompt | null
): boolean {
  return (
    left?.kind === right?.kind &&
    left?.text === right?.text &&
    left?.sessionId === right?.sessionId &&
    left?.toolCallId === right?.toolCallId
  );
}

export function sameItems<T>(
  left: readonly T[],
  right: readonly T[],
  same: (one: T, other: T) => boolean
): boolean {
  return (
    left.length === right.length &&
    left.every((item, index) => same(item, right[index]))
  );
}

/** Whether two snapshots of a droid render the same, so the older one can be kept. */
export function sameDroid(left: Droid, right: Droid): boolean {
  return (
    left.parentSessionId === right.parentSessionId &&
    left.machineId === right.machineId &&
    left.source === right.source &&
    left.joinOrdinal === right.joinOrdinal &&
    left.title === right.title &&
    left.cwd === right.cwd &&
    left.worktree === right.worktree &&
    left.workingState === right.workingState &&
    left.queuedCount === right.queuedCount &&
    samePreview(left.preview, right.preview) &&
    left.stopping === right.stopping &&
    left.starting === right.starting &&
    left.startFailure === right.startFailure &&
    left.lastActivityAt === right.lastActivityAt &&
    left.titlePending === right.titlePending &&
    left.firstMessage === right.firstMessage &&
    left.subagentType === right.subagentType &&
    left.archived === right.archived &&
    // Parsed from tags on each read, so compared by value.
    isDeepStrictEqual(left.mission, right.mission) &&
    samePullRequest(left.pullRequest, right.pullRequest) &&
    samePrompt(left.prompt, right.prompt)
  );
}

/**
 * A lazily created service that lives as long as `getOwner` returns the
 * same owner. Logging out or switching organization replaces the daemon
 * adapter, so a service of the previous adapter, which holds its account's
 * state and listens to its events, is disposed and created again.
 */
export function scopedToOwner<Owner, Service extends { dispose(): void }>(
  getOwner: () => Owner,
  create: (owner: Owner) => Service
): () => Service {
  let current: { owner: Owner; service: Service } | null = null;
  return () => {
    const owner = getOwner();
    if (current?.owner !== owner) {
      const previous = current?.service;
      // Replaced before the dispose: a disposing service tells listeners that
      // may read this getter again, and they must get the new service rather
      // than dispose the old one again without end.
      current = { owner, service: create(owner) };
      previous?.dispose();
    }
    return current.service;
  };
}

/** A droid works, or waits on the user. */
export function isDroidActive(
  workingState: DroidDisplayState,
  prompt: DroidPrompt | null
): boolean {
  return workingState !== DroidWorkingState.Idle || prompt !== null;
}

/**
 * A session read for the first time, or one that started working or saved a
 * step since: either means its machine is up. One that stays working doesn't
 * count, since a paused machine's last record can say so for hours.
 */
export function ranSince(
  stored: SessionRun | undefined,
  read: SessionRun
): boolean {
  return (
    !stored ||
    (read.working && !stored.working) ||
    read.progress > stored.progress
  );
}

/**
 * A remote droid's last activity once the activity store wrote `next` for it
 * from `machineId`, or undefined when that machine's report is gone. A
 * daemon's notification is dated `now`, since a repeat is activity the
 * store's change time doesn't show; any other write keeps the store's change
 * time, so a disconnect or an unload that leaves a report in place is no
 * activity. A listing or a report that is not current replaces the machine's
 * report, and an Idle never counts, however it displays: a closing worker and
 * a reconnect send one.
 */
export function nextHeardActivity({
  heard,
  machineId,
  next,
  source,
  now,
}: {
  heard: HeardActivity | undefined;
  machineId: string;
  next: ActivitySnapshot | undefined;
  source: ActivitySource;
  now: number;
}): HeardActivity | undefined {
  const own = heard?.machineId === machineId ? heard : undefined;
  if (
    next === undefined ||
    next.source === ActivitySource.Listing ||
    !next.current
  ) {
    return own === undefined ? heard : undefined;
  }
  if (toTurnState(next.state) === DroidWorkingState.Idle) return heard;
  if (
    source === ActivitySource.Notification &&
    next.source === ActivitySource.Notification
  ) {
    return { machineId, at: now };
  }
  return { machineId, at: Math.max(own?.at ?? 0, next.changedAtMs) };
}

/**
 * Whether a droid runs a turn, or is about to. Waiting on background work
 * runs none, so it has no turn to steer or stop.
 */
export function isDroidInTurn(droid: Droid): boolean {
  return (
    droid.stopping ||
    droid.starting ||
    droid.queuedCount > 0 ||
    toTurnState(droid.workingState) !== DroidWorkingState.Idle
  );
}

/** A droid in a turn, or waiting on background work it started. */
export function isDroidBusy(droid: Droid): boolean {
  return (
    isDroidInTurn(droid) ||
    droid.workingState === DroidIdleActivity.AwaitingBackgroundWork
  );
}

/**
 * Whether someone has taken a turn. An LLM-only notice recorded before the
 * first prompt is not one, and a resume cut at a compaction can hold replies
 * without the user's prompts.
 */
export function hasConversation(
  messages: readonly FactoryDroidMessage[]
): boolean {
  return messages.some(
    (message) =>
      message.role === MessageRole.Assistant || isVisibleUserMessage(message)
  );
}

/** Markdown that would show as literal symbols on a one-line preview. */
const LINE_MARKDOWN_PREFIX = /^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)+/;
const INLINE_MARKDOWN = /\*\*|__|`/g;

/**
 * What a content block says to a reader: its text, or a sent message. A
 * MessageUser post whose call failed reached no one.
 */
function blockResponseText(
  block: FactoryDroidMessage['content'][number],
  failedCalls: ReadonlySet<string>
): string {
  if (block.type === MessageContentBlockType.Text) return block.text;
  if (block.type !== MessageContentBlockType.ToolUse) return '';
  const sent =
    block.name === TOOL_LLM_ID_SEND_MESSAGE
      ? block.input.message
      : block.name === TOOL_LLM_ID_MESSAGE_USER && !failedCalls.has(block.id)
        ? block.input.text
        : undefined;
  return typeof sent === 'string' ? sent : '';
}

/**
 * Reply text as a preview shows it, from its beginning: on one line, lines
 * joined with spaces, without markdown markers.
 */
function toPreviewText(text: string): string {
  return text
    .split('\n')
    .map((line) =>
      line.trim().replace(LINE_MARKDOWN_PREFIX, '').replace(INLINE_MARKDOWN, '')
    )
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, DROIDS_VIEW_PREVIEW_MAX_CHARS);
}

/** The latest text block or sent message of a message, as preview text. */
function latestResponseText(
  message: Readonly<FactoryDroidMessage>,
  failedCalls: ReadonlySet<string>
): string {
  for (let index = message.content.length - 1; index >= 0; index -= 1) {
    const block = message.content[index];
    if (!block) continue;
    const text = toPreviewText(blockResponseText(block, failedCalls));
    if (text) return text;
  }
  return '';
}

/**
 * Bounds the messages a preview reads when it finds neither text nor a turn
 * start, as in a long run of tool-only steps.
 */
const PREVIEW_MESSAGE_LIMIT = 500;

function hasToolUse(message: Readonly<FactoryDroidMessage>): boolean {
  return message.content.some(
    (block) => block.type === MessageContentBlockType.ToolUse
  );
}

/**
 * Whether a step without text draws nothing in the transcript though it
 * calls tools, like a Script that only calls TodoWrite.
 */
function drawsNoCall(
  message: Readonly<FactoryDroidMessage>,
  isDrawn: (block: RuntimeContentBlock) => boolean
): boolean {
  return (
    hasToolUse(message) &&
    !message.content.some(
      (block) =>
        block.type === MessageContentBlockType.ToolUse && isDrawn(block)
    )
  );
}

/** The tool a step ends on, skipping calls the transcript draws no row for. */
function runningToolName(
  message: Readonly<FactoryDroidMessage>
): string | null {
  const lastBlock = message.content.findLast(
    (block) =>
      block.type !== MessageContentBlockType.ToolUse ||
      !drawsNoTranscriptRow(block.name)
  );
  return lastBlock?.type === MessageContentBlockType.ToolUse
    ? lastBlock.name
    : null;
}

/** A user or system message that is not only tool results. */
function isInput(message: Readonly<FactoryDroidMessage>): boolean {
  return (
    (message.role === MessageRole.User ||
      message.role === MessageRole.System) &&
    message.content.some(
      (block) => block.type !== MessageContentBlockType.ToolResult
    )
  );
}

/** A prompt the user sees, which starts a turn wherever it appears. */
function isTurnPrompt(message: Readonly<FactoryDroidMessage>): boolean {
  return isVisibleUserMessage(message) && isInput(message);
}

/** The Script that made a message's call, by its tool use id. */
function callingScriptId(
  message: Readonly<FactoryDroidMessage>
): string | undefined {
  for (const block of message.content) {
    if (
      block.type === MessageContentBlockType.ToolUse &&
      block.scriptExecution
    ) {
      return block.scriptExecution.outerToolUseId;
    }
  }
  return undefined;
}

/**
 * The preview for a droid from its messages, newest first: the running tool
 * when the latest assistant step is a tool call, and the latest response
 * text of the current turn, which may come from a step before that tool
 * call. A turn with neither text nor a tool call yet awaits its first step
 * and keeps the previous turn's text. Steps the transcript draws nothing for,
 * like a TodoWrite after the final reply, are skipped. A Script's calls
 * belong to the step that started the Script, so the calls of one left
 * running in the background keep the reply that ended its turn.
 */
export function previewFromMessages(
  newestFirst: Iterable<Readonly<FactoryDroidMessage>>
): DroidPreview {
  let toolName: string | null | undefined;
  let stepped = false;
  let awaitingFirstStep = false;
  let afterInput = false;
  // A Script's calls come after it, one message each as it makes them, so
  // the walk reads them before the step that started the Script.
  const scriptsWithCalls = new Set<string>();
  const failedCalls = new Set<string>();
  const recent: Readonly<FactoryDroidMessage>[] = [];
  const messages = newestFirst[Symbol.iterator]();
  let prompts = 0;
  // The walk never reads past the second turn prompt.
  const readMore = (): boolean => {
    if (recent.length === PREVIEW_MESSAGE_LIMIT || prompts === 2) return false;
    const next = messages.next();
    if (next.done) return false;
    recent.push(next.value);
    if (isTurnPrompt(next.value)) prompts += 1;
    return true;
  };
  let filter: ((block: RuntimeContentBlock) => boolean) | undefined;
  // Built once a step without text calls tools, over every message the walk
  // may read: nested calls come after their Script, so those hold the nested
  // calls of every Script among them.
  const isDrawn = (block: RuntimeContentBlock): boolean => {
    if (!filter) {
      while (readMore());
      filter = createTranscriptBlockFilter(recent.toReversed());
    }
    return filter(block);
  };
  for (let index = 0; index < recent.length || readMore(); index += 1) {
    const message = recent[index];
    if (!message) break;
    if (isTurnPrompt(message)) {
      if (stepped || awaitingFirstStep) break;
      awaitingFirstStep = true;
      afterInput = false;
      continue;
    }
    if (message.role !== MessageRole.Assistant) {
      afterInput ||= isInput(message);
      // Newest first: a call's result is read before the step that made it.
      for (const block of message.content) {
        if (
          block.type === MessageContentBlockType.ToolResult &&
          block.isError
        ) {
          failedCalls.add(block.toolUseId);
        }
      }
      continue;
    }
    if (!shouldBeVisibleToUI(message)) continue;
    const text = latestResponseText(message, failedCalls);
    if (!text && drawsNoCall(message, isDrawn)) {
      // A hidden Script whose calls the walk already read is still a step of
      // the turn those calls belong to.
      stepped ||= message.content.some(
        (block) =>
          block.type === MessageContentBlockType.ToolUse &&
          scriptsWithCalls.has(block.id)
      );
      continue;
    }
    const scriptId = text ? undefined : callingScriptId(message);
    if (scriptId !== undefined) {
      // A Script's calls are not steps of their own: they neither end a turn
      // nor separate earlier input from the step before them.
      scriptsWithCalls.add(scriptId);
      if (toolName === undefined && !awaitingFirstStep) {
        toolName = runningToolName(message);
      }
      continue;
    }
    // A step that calls no tool ended its turn, so behind a tool call it
    // belongs to the previous turn. Reads of assistant steps alone carry no
    // other boundary.
    if (stepped && !hasToolUse(message)) break;
    // Every step but a turn's last calls a tool, so input after a step that
    // calls none started a new turn, even when hidden like queued Script
    // output or a background Task completion.
    if (afterInput && !hasToolUse(message)) {
      if (stepped || awaitingFirstStep) break;
      awaitingFirstStep = true;
    }
    afterInput = false;
    if (awaitingFirstStep) {
      if (text) return { text, toolName: null, awaitingFirstStep };
      continue;
    }
    if (toolName === undefined) toolName = runningToolName(message);
    if (text) return { text, toolName, awaitingFirstStep };
    stepped ||= hasToolUse(message);
  }
  return { text: '', toolName: toolName ?? null, awaitingFirstStep };
}

export function isEmptyPreview(preview: DroidPreview): boolean {
  return !preview.text && !preview.toolName && !preview.awaitingFirstStep;
}

function permissionSubject(
  details: PendingPermission['toolUses'][number]['details']
): string {
  // Execute details carry only the program name in `command`.
  for (const key of [
    'fullCommand',
    'command',
    'filePath',
    'fileName',
    'url',
  ] as const) {
    const value: unknown = Reflect.get(details, key);
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

/**
 * The first question of the AskUser call in a session's newest step, empty
 * when that step asks none. Only the newest step counts, so a question
 * already answered never reads as the pending one.
 */
function pendingQuestion(
  newestFirst: readonly Readonly<FactoryDroidMessage>[]
): string {
  const call = newestFirst[0]?.content.find(
    (block) =>
      block.type === MessageContentBlockType.ToolUse &&
      block.name === TOOL_LLM_ID_ASK_USER
  );
  if (call?.type !== MessageContentBlockType.ToolUse) return '';
  return readSavedAskUserQuestions(call.input)[0]?.question ?? '';
}

/**
 * A session's latest assistant reply, read through the daemon that runs it
 * when its machine is connected, else as the backend recorded it. Never dials
 * a machine. A read without the daemon that finds nothing, or fails, is
 * marked `readOnConnect`: the daemon may hold what the backend lacks. A
 * failed read reports to `onError` and resolves empty.
 */
export async function readSessionPreview({
  sessionId,
  readDaemonMessages,
  readBackendMessages,
  onError,
}: {
  sessionId: string;
  /** Null when the session's machine isn't connected. */
  readDaemonMessages: SessionPreviewReader | null;
  /** Null when the backend can't list the session. */
  readBackendMessages: SessionPreviewReader | null;
  onError: (error: unknown) => void;
}): Promise<SessionPreviewRead> {
  const read = readDaemonMessages ?? readBackendMessages;
  let preview = EMPTY_PREVIEW;
  let question = '';
  let latestAt: number | null = null;
  if (read) {
    try {
      const newestFirst = await read({
        sessionId,
        limit: DROIDS_VIEW_PREVIEW_READ_LIMIT,
        role: MessageRoleNoSystem.Assistant,
      });
      const found = previewFromMessages(newestFirst);
      if (found.text || found.toolName) preview = found;
      question = pendingQuestion(newestFirst);
      latestAt = newestFirst[0]?.updatedAt ?? null;
    } catch (error) {
      onError(error);
    }
  }
  return {
    preview,
    question,
    latestAt,
    readOnConnect: !readDaemonMessages && preview === EMPTY_PREVIEW,
  };
}

export function permissionPrompt(permission: PendingPermission): DroidPrompt {
  const toolUse = permission.toolUses[0];
  const subject = toolUse ? permissionSubject(toolUse.details) : '';
  const toolName = toolUse?.toolUse.name ?? '';
  return {
    kind: DroidPromptKind.Permission,
    text: [toolName, subject].filter(Boolean).join(' '),
    sessionId: permission.sessionId,
  };
}

function askUserPrompt(request: {
  sessionId: string;
  toolCallId: string;
  questions: readonly AskUserQuestion[];
}): DroidPrompt {
  return {
    kind: DroidPromptKind.AskUser,
    text: request.questions[0]?.question ?? '',
    sessionId: request.sessionId,
    toolCallId: request.toolCallId,
  };
}

/**
 * A picker is a question whose choices are the rows, so it reads as an
 * AskUser prompt titled by the panel header.
 */
function pickerPrompt(request: {
  sessionId: string;
  title: string;
}): DroidPrompt {
  return {
    kind: DroidPromptKind.AskUser,
    text: request.title,
    sessionId: request.sessionId,
  };
}

/**
 * Most recent activity first, taking a droid's activity time from `ranks`
 * when it has one there; ties keep the order the droids joined.
 */
export function compareDroidsByActivity(
  ranks: ReadonlyMap<string, DroidRank> = new Map()
): DroidComparator {
  const activity = (node: DroidNode) =>
    ranks.get(node.droid.sessionId)?.lastActivityAt ??
    node.droid.lastActivityAt;
  return (left, right) =>
    activity(right) - activity(left) ||
    left.droid.joinOrdinal - right.droid.joinOrdinal;
}

export const compareNewestDroids = compareDroidsByActivity();

/** Status group order first, then `compare`. */
export function compareDroidsByGroup(
  compare: DroidComparator = compareNewestDroids
): DroidComparator {
  return (left, right) =>
    DROID_GROUP_ORDER.indexOf(left.group) -
      DROID_GROUP_ORDER.indexOf(right.group) || compare(left, right);
}

const compareNewestByGroup = compareDroidsByGroup();

/**
 * The prompt a session waits on, in the order the user answers them: a
 * permission, then a question, then a picker. A queued question set waits on
 * the user only once the agent is idle, as the daemon counts it.
 */
export function getPendingDroidPrompt(
  ssm: Pick<
    MultiSessionStateManager,
    | 'getPendingPermissionsForSession'
    | 'getPendingAskUserRequestsForSession'
    | 'getSessionManager'
    | 'pickOptionsRequests'
  >,
  sessionId: string
): DroidPrompt | null {
  const permission = ssm.getPendingPermissionsForSession(sessionId)[0];
  if (permission) return permissionPrompt(permission);
  const idle =
    (ssm.getSessionManager(sessionId)?.getDroidWorkingState() ??
      DroidWorkingState.Idle) === DroidWorkingState.Idle;
  const question = ssm
    .getPendingAskUserRequestsForSession(sessionId)
    .find((request) => request.blocking !== false || idle);
  if (question) return askUserPrompt(question);
  const picker =
    ssm.pickOptionsRequests.getPendingPickOptionsRequestsForSession(
      sessionId
    )[0];
  return picker ? pickerPrompt(picker) : null;
}

type PendingPromptReader = Pick<
  MultiSessionStateManager,
  'getPendingPermissionsForSession' | 'getPendingAskUserRequestsForSession'
> & {
  pickOptionsRequests: Pick<
    MultiSessionStateManager['pickOptionsRequests'],
    'getPendingPickOptionsRequestsForSession'
  >;
};

/**
 * The prompts a session waits on, in the order the user answers them:
 * permissions, then questions, queued sets included, then pickers.
 */
export function getPendingDroidPrompts(
  ssm: PendingPromptReader,
  sessionId: string
): PendingDroidPrompt[] {
  return [
    ...ssm
      .getPendingPermissionsForSession(sessionId)
      .map((request): PendingDroidPrompt => ({
        kind: PendingDroidPromptKind.Permission,
        request,
      })),
    ...ssm
      .getPendingAskUserRequestsForSession(sessionId)
      .map((request): PendingDroidPrompt => ({
        kind: PendingDroidPromptKind.AskUser,
        request,
      })),
    ...ssm.pickOptionsRequests
      .getPendingPickOptionsRequestsForSession(sessionId)
      .map((request): PendingDroidPrompt => ({
        kind: PendingDroidPromptKind.Picker,
        request,
      })),
  ];
}

type PendingPromptLookup = {
  permissionRequests: Pick<
    MultiSessionStateManager['permissionRequests'],
    'getPendingPermission'
  >;
  askUserRequests: Pick<
    MultiSessionStateManager['askUserRequests'],
    'getPendingAskUserRequest'
  >;
  pickOptionsRequests: Pick<
    MultiSessionStateManager['pickOptionsRequests'],
    'getPendingPickOptionsRequest'
  >;
};

/** Whether the daemon still holds a prompt, whichever session it is for. */
export function isDroidPromptPending(
  ssm: PendingPromptLookup,
  requestId: string
): boolean {
  return (
    ssm.permissionRequests.getPendingPermission(requestId) !== undefined ||
    ssm.askUserRequests.getPendingAskUserRequest(requestId) !== undefined ||
    ssm.pickOptionsRequests.getPendingPickOptionsRequest(requestId) !==
      undefined
  );
}

interface DroidTreeContext {
  childrenByParent: ReadonlyMap<string, Droid[]>;
  titles: ReadonlyMap<string, string>;
  unreachableMachines: ReadonlySet<string>;
  pausedMachines: ReadonlySet<string>;
  visited: Set<string>;
}

function buildNode(droid: Droid, context: DroidTreeContext): DroidNode {
  context.visited.add(droid.sessionId);
  const children = (context.childrenByParent.get(droid.sessionId) ?? [])
    .filter((child) => !context.visited.has(child.sessionId))
    .map((child) => buildNode(child, context))
    .sort(compareNewestByGroup);
  // A paused machine runs nothing, so a working state recorded before it
  // paused is stale, but a prompt still waits for the user; opening the droid
  // wakes the machine. A droid that is starting is waking its machine.
  const self =
    context.pausedMachines.has(droid.machineId) &&
    !droid.starting &&
    droid.prompt === null
      ? {
          ...droid,
          workingState: DroidWorkingState.Idle,
          queuedCount: 0,
          stopping: false,
        }
      : droid;
  const promptChild = self.prompt
    ? undefined
    : children.find((child) => child.prompt !== null);
  const prompt = self.prompt ?? promptChild?.prompt ?? null;
  // An archived or unreachable droid's last prompt or status can't be acted on.
  const group = droid.archived
    ? DroidGroup.Archived
    : droid.startFailure ||
        (context.unreachableMachines.has(droid.machineId) && !droid.starting)
      ? DroidGroup.Unavailable
      : prompt
        ? DroidGroup.NeedsAttention
        : isDroidBusy(self) ||
            children.some(
              (child) =>
                child.group === DroidGroup.Working ||
                child.group === DroidGroup.NeedsAttention
            )
          ? DroidGroup.Working
          : DroidGroup.Ready;
  return {
    droid: self,
    group,
    prompt,
    promptFrom:
      prompt && prompt.sessionId !== droid.sessionId
        ? (context.titles.get(prompt.sessionId) ??
          promptChild?.promptFrom ??
          '')
        : null,
    children,
  };
}

const byJoinOrdinal = (left: Droid, right: Droid): number =>
  left.joinOrdinal - right.joinOrdinal;

/**
 * Nests subagents under the droid that started them and rolls their state
 * up: a waiting subagent puts its parent in Needs attention, a working one
 * keeps its parent in Working. Subagents list in group order, most recent
 * activity first within each. Subagents whose parent is not listed are
 * dropped. Archived mission agents are Archived; droids that didn't start and
 * droids on `unreachableMachines` are Unavailable; those on `pausedMachines`
 * are idle until their machine wakes, unless they wait on the user.
 */
export function buildDroidTree(
  droids: readonly Droid[],
  unreachableMachines: ReadonlySet<string> = new Set(),
  pausedMachines: ReadonlySet<string> = new Set()
): DroidNode[] {
  const ids = new Set(droids.map((droid) => droid.sessionId));
  const titles = new Map(droids.map((droid) => [droid.sessionId, droid.title]));
  const childrenByParent = new Map<string, Droid[]>();
  const roots: Droid[] = [];
  for (const droid of [...droids].sort(byJoinOrdinal)) {
    if (droid.parentSessionId === null) {
      roots.push(droid);
    } else if (ids.has(droid.parentSessionId)) {
      const siblings = childrenByParent.get(droid.parentSessionId) ?? [];
      siblings.push(droid);
      childrenByParent.set(droid.parentSessionId, siblings);
    }
  }
  const context: DroidTreeContext = {
    childrenByParent,
    titles,
    unreachableMachines,
    pausedMachines,
    visited: new Set(),
  };
  return roots.map((root) => buildNode(root, context));
}

/**
 * Ready droids past the limit, oldest first; their sessions get closed. A
 * mission lead is never one: its agents report to it while it is idle.
 */
export function selectDroidsOverReadyLimit(
  nodes: readonly DroidNode[],
  readyLimit = DROIDS_VIEW_READY_LIMIT
): string[] {
  return nodes
    .filter(
      (node) =>
        node.group === DroidGroup.Ready &&
        node.droid.mission?.kind !== MissionV2SessionKind.Orchestrator
    )
    .sort(compareNewestDroids)
    .slice(readyLimit)
    .reverse()
    .map((node) => node.droid.sessionId);
}

/**
 * Splits top-level droids into groups, newest first, dropping empty ones.
 * Ready keeps only the newest `readyLimit` local droids. Droids on other
 * machines are not closed past the limit, so they all stay listed.
 */
export function groupDroidNodes(
  nodes: readonly DroidNode[],
  readyLimit = DROIDS_VIEW_READY_LIMIT
): DroidGroupSection[] {
  const sections: DroidGroupSection[] = DROID_GROUP_ORDER.map((group) => ({
    group,
    nodes: nodes
      .filter((node) => node.group === group)
      .sort(compareNewestDroids),
  }));
  const ready = sections.find((section) => section.group === DroidGroup.Ready);
  if (ready) {
    const hidden = new Set(
      selectDroidsOverReadyLimit(
        ready.nodes.filter((node) => node.droid.machineId === LOCAL_MACHINE_ID),
        readyLimit
      )
    );
    ready.nodes = ready.nodes.filter(
      (node) => !hidden.has(node.droid.sessionId)
    );
  }
  return sections.filter((section) => section.nodes.length > 0);
}

/** How many of `nodes` are in each group. */
export function countDroidGroups(
  nodes: readonly DroidNode[]
): Record<DroidGroup, number> {
  const counts: Record<DroidGroup, number> = {
    [DroidGroup.NeedsAttention]: 0,
    [DroidGroup.Working]: 0,
    [DroidGroup.Ready]: 0,
    [DroidGroup.Unavailable]: 0,
    [DroidGroup.Archived]: 0,
  };
  for (const node of nodes) counts[node.group] += 1;
  return counts;
}

/** Groups of droids that work or wait on the user. */
export function isActiveDroidGroup(group: DroidGroup): boolean {
  return group === DroidGroup.Working || group === DroidGroup.NeedsAttention;
}

/**
 * Top-level idle droids active since the user last had them on screen. A
 * droid that works or waits shows that instead, so it is never new. Nor is
 * one on a BYOM machine whose dial hasn't settled: it may be Unavailable.
 */
export function getUnseenDroidIds(
  sections: readonly DroidGroupSection[],
  { baselineAt, seen }: DroidSeenSnapshot,
  machines: readonly MachineEntry[]
): ReadonlySet<string> {
  const ready = sections.find((section) => section.group === DroidGroup.Ready);
  const dialPending = new Set(
    machines.filter(isByomDialPending).map((machine) => machine.id)
  );
  return new Set(
    (ready?.nodes ?? [])
      .filter(
        ({ droid }) =>
          !dialPending.has(droid.machineId) &&
          droid.lastActivityAt > (seen.get(droid.sessionId) ?? baselineAt)
      )
      .map(({ droid }) => droid.sessionId)
  );
}

/**
 * Machine id of a droid whose template computer is still being created. It
 * names the template so the droid is labeled and grouped by it meanwhile.
 * The session id goes last because it has no `:`, and a template id may.
 */
export function getTemplateLaunchMachineId(
  templateId: string,
  sessionId: string
): string {
  return `${TEMPLATE_LAUNCH_MACHINE_ID_PREFIX}${templateId}:${sessionId}`;
}

export function isTemplateLaunchMachineId(machineId: string): boolean {
  return machineId.startsWith(TEMPLATE_LAUNCH_MACHINE_ID_PREFIX);
}

/** The template a launch placeholder names; undefined for any other machine. */
export function getTemplateLaunchTemplateId(
  machineId: string
): string | undefined {
  if (!isTemplateLaunchMachineId(machineId)) return undefined;
  const rest = machineId.slice(TEMPLATE_LAUNCH_MACHINE_ID_PREFIX.length);
  const end = rest.lastIndexOf(':');
  return end > 0 ? rest.slice(0, end) : undefined;
}

/**
 * The remote daemon a droid runs on. Undefined on this machine, and for a
 * template launch, whose placeholder names no daemon yet.
 */
export function getRemoteDaemonMachineId(
  machineId: string
): string | undefined {
  return machineId === LOCAL_MACHINE_ID || isTemplateLaunchMachineId(machineId)
    ? undefined
    : machineId;
}

/** The kind of machine `machineId` names; an unlisted one, such as a template computer, is a Droid computer. */
export function getRemoteCallMachineKind(
  machineId: string,
  machines: readonly MachineEntry[]
): MachineKind {
  if (machineId === LOCAL_MACHINE_ID) return MachineKind.ThisMachine;
  return (
    machines.find((machine) => machine.id === machineId)?.kind ??
    MachineKind.DroidComputer
  );
}

/**
 * Logs one backend or daemon call a live view makes, so the calls a view
 * costs can be counted. Carries no user content.
 */
export function logRemoteCall({ machine, ...call }: RemoteCall): void {
  logInfo('[mv2-live] call', {
    ...call,
    ...(machine && {
      machineKind: getRemoteCallMachineKind(machine.id, machine.machines),
      computerId: getRemoteDaemonMachineId(machine.id),
    }),
  });
}

/**
 * Machines whose droids can't be reached, so they are listed as Unavailable.
 * A paused machine isn't one: opening a droid wakes it.
 */
export function getUnreachableMachines(
  machines: readonly MachineEntry[]
): ReadonlySet<string> {
  return new Set(
    machines
      .filter(
        (machine) =>
          machine.state === MachineState.Offline ||
          machine.state === MachineState.Unavailable ||
          machine.state === MachineState.Deleted
      )
      .map((machine) => machine.id)
  );
}

/**
 * The prompt a listed session waits on. A pending prompt count names the
 * prompt; a daemon that predates the counts only reports that the session
 * waits. Counts also catch prompts a restarted daemon restored before any
 * worker is attached.
 */
export function getListedPromptKind({
  pendingPermissions,
  pendingQuestions,
  workingState,
}: {
  pendingPermissions: number | undefined;
  pendingQuestions: number | undefined;
  workingState: DroidDisplayState;
}): DroidPromptKind | null {
  if ((pendingPermissions ?? 0) > 0) return DroidPromptKind.Permission;
  if ((pendingQuestions ?? 0) > 0) return DroidPromptKind.AskUser;
  return workingState === DroidWorkingState.WaitingForToolConfirmation
    ? DroidPromptKind.Waiting
    : null;
}

/**
 * Paused machines, whose droids are listed as Ready until one is opened,
 * unless they wait on the user.
 */
export function getPausedMachines(
  machines: readonly MachineEntry[]
): ReadonlySet<string> {
  return new Set(
    machines
      .filter((machine) => machine.state === MachineState.Paused)
      .map((machine) => machine.id)
  );
}

/**
 * The droids the view lists: this TUI's own, then those other clients
 * started that this TUI hasn't joined.
 */
export function mergeElsewhereDroids(
  owned: readonly Droid[],
  elsewhere: readonly Droid[]
): readonly Droid[] {
  if (elsewhere.length === 0) return owned;
  const ownedIds = new Set(owned.map((droid) => droid.sessionId));
  return [
    ...owned,
    ...elsewhere.filter((droid) => !ownedIds.has(droid.sessionId)),
  ];
}

/**
 * What exiting would stop: top-level droids on this machine that work or
 * wait on the user, and those on other machines, which keep running, apart
 * from the `launching` sessions, whose template launches exiting cancels.
 * Null when no droid anywhere works, waits or launches.
 */
export function getDroidsExitImpact(
  droids: readonly Droid[],
  machines: readonly MachineEntry[],
  launching: ReadonlySet<string>
): DroidsExitImpact | null {
  const stopping: Droid[] = [];
  const byMachine = new Map<string, Droid[]>();
  for (const { droid, group } of buildDroidTree(
    droids,
    getUnreachableMachines(machines),
    getPausedMachines(machines)
  )) {
    if (!isActiveDroidGroup(group)) continue;
    if (droid.machineId === LOCAL_MACHINE_ID) {
      stopping.push(droid);
      continue;
    }
    if (
      !getRemoteDaemonMachineId(droid.machineId) ||
      launching.has(droid.sessionId)
    ) {
      continue;
    }
    const onMachine = byMachine.get(droid.machineId) ?? [];
    onMachine.push(droid);
    byMachine.set(droid.machineId, onMachine);
  }
  if (stopping.length === 0 && byMachine.size === 0 && launching.size === 0) {
    return null;
  }
  const names = new Map(machines.map((machine) => [machine.id, machine.name]));
  return {
    stopping,
    remote: [...byMachine].map(([machineId, remoteDroids]) => ({
      machineName: names.get(machineId) ?? machineId,
      droids: remoteDroids,
    })),
    starting: launching.size,
  };
}
