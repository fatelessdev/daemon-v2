import {
  DaemonSpecificNotificationType,
  DaemonTerminalEvent,
  SessionLoadState,
  type DaemonGetMessageBlocksResult,
  type DaemonSessionNotificationParams,
} from '@factory/droid-sdk-core/protocol/daemon';
import { TerminalStatus } from '@factory/droid-sdk-core/protocol/daemon';
import {
  DROID_RUNNING_STATES,
  DroidErrorType,
  DroidIdleActivity,
  McpStatus,
  SessionNotificationType,
  DroidWorkingState,
  ToolExecutionLifecyclePhase,
  decodeDisplayState,
  decodeWorkingState,
  getHandedBackRequestIds,
  settleToolExecutionLifecyclePhase,
  type AvailableModelConfig,
  type DiscardedQueuedMessage,
  type DroidDisplayState,
  type ErrorNotification,
  type McpServerStatusInfo,
  type SessionPage,
  type SettingsUpdatedNotification,
  type WorkingStateActivity,
} from '@factory/droid-sdk-core/protocol/droid';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import {
  applySessionTagPatch,
  SESSION_TAG_EXTERNAL_IMPORT,
  type SessionTagPatch,
} from '@factory/droid-sdk-core/protocol/session';
import {
  MessageContentBlockType,
  MessageRole,
  type ScriptOracleState,
  type ToolResultBlock,
  type ToolUseBlock,
  type ContentBlock,
  type DocumentBlock,
  type FactoryDroidMessage,
  type ImageBlock,
  type RuntimeContentBlock,
  type StreamingThinkingBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';

import { filterMessagesForUI, logError, logInfo, logWarn } from '../../deps';
import { deriveMcpStatusFromSummary } from '../mcpStatus';
import { resolveInteractionSettings } from '../utils/resolveInteractionSettings';
import { QueuedUserMessageKind, SessionStateEvent } from './enums';
import { SessionQueue } from './SessionQueue';
import {
  canonicalizeSessionMessages,
  isTranscriptSidebandMessage,
  isUserOnlySystemMessage,
  SessionStore,
} from './SessionStore';
import { SessionTerminals } from './SessionTerminals';
import { SessionTodoTracker } from './todoState';

import type { LogMetadata } from '../../types';
import type { TerminalMetadata, TerminalSerializedState } from '../types';
import type {
  PauseAfterEscOptions,
  QueuedMessagesHandBackNotice,
  QueuedMessageViewer,
  QueuedUserMessageState,
  SessionLoad,
  SessionPromptAnswer,
  SessionTodoList,
  TerminalExit,
} from './types';

// Shared across managers so a session removed and re-created cannot present a
// revision an earlier holder already saw.
let lastLoadStateRevision = 0;

/**
 * An optimistic message and where it renders. `leadingOrder` marks the
 * message as transcript preamble rather than a pending turn; see
 * `addOptimisticMessage`.
 */
interface OptimisticMessageEntry {
  leadingOrder?: number;
  messages: FactoryDroidMessage[];
}

/**
 * Settings a client sets with a settings command and the daemon reports back
 * in SETTINGS_UPDATED, as the store holds them: `null` is a cleared field.
 */
type SessionSettingsFields = {
  modelId?: string | null;
  reasoningEffort?: string | null;
  interactionMode?: DroidInteractionMode | null;
  autonomyLevel?: AutonomyLevel | null;
  specModeModelId?: string | null;
  specModeReasoningEffort?: string | null;
  missionSettings?: Parameters<SessionStore['setMissionSettings']>[0];
  tags?: ReturnType<SessionStore['getTags']>;
  compactionThresholdCheckEnabled?: boolean | null;
};
type SessionSettingsField = keyof SessionSettingsFields;
const SESSION_SETTINGS_FIELDS = [
  'modelId',
  'reasoningEffort',
  'interactionMode',
  'autonomyLevel',
  'specModeModelId',
  'specModeReasoningEffort',
  'missionSettings',
  'tags',
  'compactionThresholdCheckEnabled',
] as const satisfies readonly SessionSettingsField[];

type SessionSettingsValue =
  Required<SessionSettingsFields>[SessionSettingsField];

/** A tags command sends the whole list or a patch by tag name. */
type SettingCommandValue = SessionSettingsValue | SessionTagPatch;

/**
 * A field with settings commands from this client that the daemon has not
 * answered, oldest first. `daemonValue` is what the daemon holds meanwhile;
 * the store shows it with the commands overlaid in order. A field with no
 * pending command shows the daemon's value in the store itself. The daemon
 * runs settings commands concurrently, so each command retires on its own
 * answer or response, never on another command's.
 *
 * `value` is what the command sent and is what the daemon applied if the
 * command succeeds. `precedence` is the part of it the store still shows
 * ahead of the daemon's value: all of it at first, less whatever a later
 * command for the field succeeded with (a mission or tag patch keeps its
 * other keys), none once fully superseded. A superseded command stays
 * pending until its own outcome.
 *
 * `reportedAfterBegin`: a report with no request id mentioned the field after
 * the command began. Current daemons answer every command with a report
 * tagged by its request id, so a response with no answer only happens with a
 * daemon that predates tagging; such a daemon reports what it applied
 * (clamping included) before it responds, and that report is the best
 * evidence of the command's result. A report tagged with any request id,
 * this client's or another's, describes that request and never counts.
 */
type PendingSetting = {
  daemonValue: SessionSettingsValue;
  commands: {
    requestId: string;
    value: SettingCommandValue;
    precedence: SettingCommandValue | undefined;
    reportedAfterBegin: boolean;
  }[];
};

type SettingPatch =
  | SessionTagPatch
  | Exclude<Extract<SessionSettingsValue, object>, readonly unknown[]>;

/** A cached row with no seq, which follows every chain row up to `afterSeq`. */
type UnconfirmedRow = { message: FactoryDroidMessage; afterSeq: number };

/**
 * Inserts each unconfirmed row after the chain rows whose seq is at most its
 * `afterSeq`. Both inputs ascend: the chain by seq, unconfirmed rows by
 * `afterSeq` in cache order.
 */
function insertUnconfirmedRows(
  persistedChain: readonly FactoryDroidMessage[],
  unconfirmed: readonly UnconfirmedRow[]
): FactoryDroidMessage[] {
  const merged: FactoryDroidMessage[] = [];
  let next = 0;
  for (const message of persistedChain) {
    while (
      message.seq !== undefined &&
      next < unconfirmed.length &&
      unconfirmed[next]!.afterSeq < message.seq
    ) {
      merged.push(unconfirmed[next]!.message);
      next += 1;
    }
    merged.push(message);
  }
  for (; next < unconfirmed.length; next += 1) {
    merged.push(unconfirmed[next]!.message);
  }
  return merged;
}

/** Mission settings and tag patch commands carry only the changed keys. */
function isSettingPatch(value: SettingCommandValue): value is SettingPatch {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Only a tags command carries a tag patch. */
function isTagPatch(
  field: SessionSettingsField,
  command: SettingCommandValue
): command is SessionTagPatch {
  return field === 'tags' && isSettingPatch(command);
}

/** A patch overlays the daemon's value by key; any other value replaces it. */
function overlaySetting(
  field: SessionSettingsField,
  base: SessionSettingsValue,
  command: SettingCommandValue
): SessionSettingsValue {
  if (isTagPatch(field, command)) {
    return applySessionTagPatch(
      Array.isArray(base) ? base : undefined,
      command
    );
  }
  return isSettingPatch(base) && isSettingPatch(command)
    ? { ...base, ...command }
    : command;
}

/**
 * The part of an older tag patch a later one leaves: the later patch covers
 * the metadata keys it names, and a removal on either side covers the whole
 * tag.
 */
function subtractTagPatch(
  older: SessionTagPatch,
  newer: SessionTagPatch
): SessionTagPatch {
  const covering = new Map(Object.entries(newer));
  const remaining: SessionTagPatch = {};
  for (const [name, change] of Object.entries(older)) {
    const covered = covering.get(name);
    if (covered === undefined) {
      remaining[name] = change;
      continue;
    }
    if (change === null || covered === null) continue;
    const keys = Object.entries(change).filter(
      ([key]) => !Object.hasOwn(covered, key)
    );
    if (keys.length > 0) remaining[name] = Object.fromEntries(keys);
  }
  return remaining;
}

/**
 * A command succeeded, so the `olderCount` commands before it lose precedence
 * for what it covered: an older patch keeps the keys it did not cover, a tag
 * patch down to its metadata keys; anything else keeps nothing.
 */
function supersedeOlderCommands(
  field: SessionSettingsField,
  commands: PendingSetting['commands'],
  olderCount: number,
  succeeded: SettingCommandValue
): void {
  for (const older of commands.slice(0, olderCount)) {
    if (
      older.precedence === undefined ||
      !isSettingPatch(older.precedence) ||
      !isSettingPatch(succeeded)
    ) {
      older.precedence = undefined;
      continue;
    }
    let remaining: SettingPatch;
    if (isTagPatch(field, older.precedence) && isTagPatch(field, succeeded)) {
      remaining = subtractTagPatch(older.precedence, succeeded);
    } else {
      remaining = { ...older.precedence };
      for (const key of Object.keys(succeeded)) {
        Reflect.deleteProperty(remaining, key);
      }
    }
    older.precedence =
      Object.keys(remaining).length === 0 ? undefined : remaining;
  }
}

function effectiveSetting(
  field: SessionSettingsField,
  { daemonValue, commands }: PendingSetting
): SessionSettingsValue {
  return commands.reduce<SessionSettingsValue>(
    (value, { precedence }) =>
      precedence === undefined
        ? value
        : overlaySetting(field, value, precedence),
    daemonValue
  );
}

/** The store holds reasoning efforts as strings; only enum values are reported. */
function reportedReasoningEffort(
  value: string | null
): ReasoningEffort | undefined {
  return Object.values(ReasoningEffort).find((effort) => effort === value);
}

/**
 * A SETTINGS_UPDATED notification's command fields as the store holds them.
 * Spec mode and mission fields are always present when set, so their absence
 * clears them; every other field is absent when it did not change.
 */
function settingsFieldsFromNotification(
  settings: SettingsUpdatedNotification['settings']
): SessionSettingsFields {
  return {
    modelId: settings.modelId,
    reasoningEffort: settings.reasoningEffort,
    interactionMode: settings.interactionMode,
    autonomyLevel: settings.autonomyLevel,
    specModeModelId: settings.specModeModelId ?? null,
    specModeReasoningEffort: settings.specModeReasoningEffort ?? null,
    missionSettings: settings.missionSettings ?? null,
    tags: settings.tags,
    compactionThresholdCheckEnabled: settings.compactionThresholdCheckEnabled,
  };
}

/**
 * What the settings-updated log records for a SETTINGS_UPDATED notification.
 * Custom model names are admin- and user-authored, so the pushed model list is
 * logged only as a count. The migration and shared folder paths hold the
 * user's home directory, so they are left out. The import tag's metadata names
 * the other tool's session, so only its name is logged.
 */
function settingsUpdateLogMetadata(
  sessionId: string,
  settings: SettingsUpdatedNotification['settings']
): LogMetadata {
  const {
    availableModels,
    migrationDirectory: _migrationDirectory,
    sharedFolderPath: _sharedFolderPath,
    ...loggedSettings
  } = settings;
  return {
    sessionId,
    value:
      loggedSettings.tags === undefined
        ? loggedSettings
        : {
            ...loggedSettings,
            tags: loggedSettings.tags.map((tag) =>
              tag.name === SESSION_TAG_EXTERNAL_IMPORT
                ? { name: tag.name }
                : tag
            ),
          },
    ...(availableModels !== undefined && { count: availableModels.length }),
  };
}

// Notification types that indicate the agent has made progress or terminally
// failed, and therefore clear any in-flight LLM retry status. Passive events
// that can arrive mid-backoff (title/mcp/heartbeat/token-usage) are excluded so
// the "retrying" status survives until the next attempt resolves.
// Declared against the full notification-type union so `.has()` accepts any
// incoming notification, while the initializer stays `SessionNotificationType`
// so a mistyped member is a compile error.
const LLM_RETRY_CLEARING_NOTIFICATION_TYPES: ReadonlySet<
  DaemonSessionNotificationParams['notification']['type']
> = new Set<SessionNotificationType>([
  SessionNotificationType.ASSISTANT_TEXT_DELTA,
  SessionNotificationType.THINKING_TEXT_DELTA,
  SessionNotificationType.CREATE_MESSAGE,
  SessionNotificationType.TOOL_CALL,
  SessionNotificationType.TOOL_RESULT,
  SessionNotificationType.TOOL_PROGRESS_UPDATE,
  SessionNotificationType.TOOL_EXECUTION_PHASE_CHANGED,
  SessionNotificationType.DROID_WORKING_STATE_CHANGED,
  SessionNotificationType.AGENT_TURN_COMPLETED,
  SessionNotificationType.ERROR,
]);

type StreamingBlockType =
  | MessageContentBlockType.Text
  | MessageContentBlockType.Thinking;

const isOpenBlock = (
  block: RuntimeContentBlock
): block is Extract<RuntimeContentBlock, { type: StreamingBlockType }> =>
  (block.type === MessageContentBlockType.Text ||
    block.type === MessageContentBlockType.Thinking) &&
  block.isStreaming === true;

/**
 * Whether `block` is the in-flight text of a load snapshot from a daemon
 * that strips `isStreaming` when it serves a live session: every daemon
 * released before `RuntimeContentBlockSchema` carried the flag. Such a
 * block has no flag at all, where a current daemon writes `true` or
 * `false`. Serves desktop, web and the TUI against a daemon not yet
 * updated; delete with the last such daemon.
 */
const isFlaglessText = (block: RuntimeContentBlock): boolean =>
  block.type === MessageContentBlockType.Text && !('isStreaming' in block);

/** How long a thinking block has streamed, from the start time it carries. */
const thinkingDurationMs = (
  block: StreamingThinkingBlock
): number | undefined =>
  block.startedAtMs === undefined
    ? undefined
    : Math.max(0, Date.now() - block.startedAtMs);

const isToolResultBlock = (block: ContentBlock): block is ToolResultBlock =>
  block.type === MessageContentBlockType.ToolResult;

const isAttachmentBlock = (
  block: ContentBlock
): block is ImageBlock | DocumentBlock =>
  block.type === MessageContentBlockType.Image ||
  block.type === MessageContentBlockType.Document;

/** Whether display projection emptied this block's payload. */
function hasElidedPayload(block: ContentBlock): boolean {
  return (
    (isAttachmentBlock(block) || isToolResultBlock(block)) &&
    block.elided !== undefined
  );
}

const utf8Encoder = new TextEncoder();

// `elided.bytes` is the UTF-8 size of the payload projection emptied: an
// attachment's base64 data, or a tool result's content as serialized JSON.
function attachmentPayloadBytes(
  block: ImageBlock | DocumentBlock
): number | undefined {
  return block.source.type === 'base64'
    ? utf8Encoder.encode(block.source.data).byteLength
    : undefined;
}

function toolResultPayloadBytes(block: ToolResultBlock): number | undefined {
  if (block.content === undefined) return undefined;
  return utf8Encoder.encode(
    typeof block.content === 'string'
      ? block.content
      : JSON.stringify(block.content)
  ).byteLength;
}

/** Whether `full` is the unelided block that projection turned into `elided`. */
function isHydrationOf(elided: ContentBlock, full: ContentBlock): boolean {
  if (hasElidedPayload(full)) return false;
  if (isAttachmentBlock(elided)) {
    return (
      isAttachmentBlock(full) &&
      full.type === elided.type &&
      elided.elided !== undefined &&
      attachmentPayloadBytes(full) === elided.elided.bytes
    );
  }
  if (
    !isToolResultBlock(elided) ||
    !isToolResultBlock(full) ||
    full.toolUseId !== elided.toolUseId
  ) {
    return false;
  }
  return (
    elided.elided !== undefined &&
    toolResultPayloadBytes(full) === elided.elided.bytes
  );
}

/**
 * Keep blocks the client already hydrated when a newer display projection of
 * the same message elides them again, so visible attachments do not refetch.
 */
function keepHydratedBlocks(
  message: FactoryDroidMessage,
  previous: FactoryDroidMessage | undefined
): FactoryDroidMessage {
  if (!previous) return message;
  let content: ContentBlock[] | undefined;
  message.content.forEach((block, index) => {
    const previousBlock = previous.content[index];
    if (
      previousBlock !== undefined &&
      hasElidedPayload(block) &&
      isHydrationOf(block, previousBlock)
    ) {
      content ??= [...message.content];
      content[index] = previousBlock;
    }
  });
  return content ? { ...message, content } : message;
}

/**
 * The oracle's rows reach a Script's tool-use block out of band of the
 * model's own blocks, so a block that replaces it (a streamed input update,
 * or the final message for the streamed one) carries the rows over.
 */
function keepScriptOracles(
  content: ContentBlock[],
  previous: readonly ContentBlock[] | undefined
): ContentBlock[] {
  const oracles = new Map<string, ScriptOracleState>();
  for (const block of previous ?? []) {
    if (block.type === MessageContentBlockType.ToolUse && block.scriptOracle) {
      oracles.set(block.id, block.scriptOracle);
    }
  }
  if (oracles.size === 0) return content;
  return content.map((block) => {
    const scriptOracle =
      block.type === MessageContentBlockType.ToolUse && !block.scriptOracle
        ? oracles.get(block.id)
        : undefined;
    return scriptOracle ? { ...block, scriptOracle } : block;
  });
}

// Helper to detect abort errors from user interruption
const isUserAbort = (error: ErrorNotification['error']): boolean =>
  error?.name === 'AbortError' ||
  // The provider SDKs' abort class sets no name beyond "Error".
  error?.message === 'Request was aborted.';

/**
 * SessionStateManager handles complex business logic and mutations
 * for session state, working on top of the primitive SessionStore.
 *
 * This layer is responsible for:
 * - Processing notifications and updating messages accordingly
 * - Managing relationships between tool calls and tool results
 * - Handling streaming updates
 * - Coordinating complex message mutations
 */
export class SessionStateManager {
  private store: SessionStore;

  private streamingMessageIds: Set<string> = new Set();

  private readonly queue: SessionQueue;

  private readonly terminals: SessionTerminals;

  private readonly todos: SessionTodoTracker;

  /**
   * Ids of the real messages that replaced a leading optimistic card. The
   * launch records its steps one at a time, so this is what keeps the cards
   * still waiting for their record below the ones already recorded instead of
   * jumping back above them. Bounded by the number of leading cards a launch
   * stages (one per launch step).
   */
  private confirmedLeadingMessageIds: Set<string> = new Set();

  // Track tool messages that arrived before their parent assistant message
  // Key: toolUseId, Value: tool result message
  /** Results that arrived before their call, by call id, with their carrier. */
  private orphanedToolResults = new Map<
    string,
    { messageId: string; toolResult: ToolResultBlock }
  >();

  // Track the pending assistant message created from TOOL_CALL notifications.
  // TOOL_CALL notifications arrive individually before the authoritative
  // CREATE_MESSAGE (assistant). We buffer them into a single pending message
  // and replace it when CREATE_MESSAGE arrives.
  private pendingAssistantMessageId: string | null = null;

  /** Oracle rows whose Script block has not arrived yet, by Script tool use id. */
  private readonly pendingScriptOracles = new Map<string, ScriptOracleState>();

  /**
   * The live oracle rows that arrived while a load was pending, with the
   * revision each arrived at. A load replaces the blocks they were applied
   * to, so rows newer than its start are applied again over its snapshot. A
   * row is kept until no pending load began before it, so a session with no
   * load pending keeps none.
   */
  private readonly liveScriptOracles = new Map<
    string,
    { oracle: ScriptOracleState; revision: number }
  >();

  private readonly pendingLoads = new Set<SessionLoad>();

  private liveRevision = 0;

  private droidWorkingState: DroidWorkingState = DroidWorkingState.Idle;

  // Set by worker reports alone (apply/hydrate). They clear it too, and so do
  // an unload and a session settled as finished. A local transition such as
  // the Idle an ERROR forces never clears it, so a late error cannot hide
  // work the worker still owes; the worker's next report settles it.
  private idleActivity: DroidIdleActivity | undefined;

  // The turn startStreamingForTurn is streaming for, until a frame naming it
  // ends that stream or a running state replaces it.
  private anticipatedTurnId: string | undefined;

  private droidWorkingStateChangedAtMs = Date.now();

  // The user's latest decision on a prompt this session surfaced. Unset until
  // one is made here, so a reload leaves the time to what the transcript
  // persists.
  private lastPromptAnswer: SessionPromptAnswer | undefined;

  // Bumped whenever a live DROID_WORKING_STATE_CHANGED notification is
  // processed, and when a turn ends. A load captures it before its request
  // and drops its answer's working state if it advanced, since the live word
  // is fresher; a resting answer is still applied after turns that only
  // ended (idleActivityRevision).
  private workingStateRevision = 0;

  // Advanced at every write of idleActivity: a worker report, a load's sample,
  // an unload, a session settled as finished. A turn's end writes none, so a
  // load can tell turns that ended from a newer word about what is owed.
  private idleActivityRevision = 0;

  // Track whether the last notification was a streaming text/thinking delta
  // so we can flush pending throttled notifications when transitioning to
  // a discrete event type.
  private lastNotificationWasStreamingDelta = false;

  // Per message, the content index each producer block index streams into.
  private streamingBlockContentIndices: Map<string, Map<number, number>> =
    new Map();

  private rememberStreamingBlock(
    messageId: string,
    blockIndex: number,
    contentIndex: number
  ): void {
    const contentIndices =
      this.streamingBlockContentIndices.get(messageId) ?? new Map();
    contentIndices.set(blockIndex, contentIndex);
    this.streamingBlockContentIndices.set(messageId, contentIndices);
  }

  /**
   * The content index of the block a producer block index streams into. An
   * index seen for the first time adopts the message's open block of its type
   * that no other index claims: a live session's load snapshot carries the
   * in-flight reply with its open blocks, and the deltas that follow continue
   * them. Text without one adopts the message's final block when it is
   * {@link isFlaglessText} and unclaimed: an older daemon's snapshot of the
   * text it is streaming. Thinking never does, so a new producer index cannot
   * join completed reasoning and inherit its signature.
   */
  private resolveStreamingBlock(
    messageId: string,
    blockIndex: number,
    type: StreamingBlockType,
    content: readonly ContentBlock[]
  ): number | undefined {
    const contentIndices = this.streamingBlockContentIndices.get(messageId);
    const contentIndex = contentIndices?.get(blockIndex);
    if (contentIndex !== undefined && content[contentIndex]?.type === type) {
      return contentIndex;
    }
    const claimed = new Set(contentIndices?.values());
    let open: number | undefined;
    for (const [index, block] of content.entries()) {
      if (block.type === type && isOpenBlock(block) && !claimed.has(index)) {
        open = index;
      }
    }
    const last = content.length - 1;
    const adopted =
      open ??
      (type === MessageContentBlockType.Text &&
      last >= 0 &&
      isFlaglessText(content[last]!) &&
      !claimed.has(last)
        ? last
        : undefined);
    if (adopted === undefined) return undefined;
    this.rememberStreamingBlock(messageId, blockIndex, adopted);
    return adopted;
  }

  private completeStreamingContentBlocks(options?: { silent?: boolean }): void {
    for (const message of this.store.getMessages()) {
      if (!message.content.some(isOpenBlock)) continue;
      const content = message.content.map((block): RuntimeContentBlock => {
        if (!isOpenBlock(block)) return block;
        if (block.type === MessageContentBlockType.Text) {
          return { ...block, isStreaming: false };
        }
        const durationMs = thinkingDurationMs(block);
        return {
          ...block,
          isStreaming: false,
          ...(durationMs === undefined ? {} : { durationMs }),
        };
      });
      this.store.updateMessage(
        message.id,
        { content, updatedAt: Date.now() },
        options
      );
    }

    this.streamingMessageIds.clear();
    this.streamingBlockContentIndices.clear();
  }

  private loadState: SessionLoadState = SessionLoadState.NotLoaded;

  // Loading that no load owns: set by an optimistic disk read, or handed over
  // by an abandoned load attempt that never started its load. Every
  // load-state transition clears it, so it cannot outlive that state.
  private loadingWithoutOwner = false;

  // Advanced on every load-state transition so a caller can tell whether
  // anyone else changed the state since it last did.
  private loadStateRevision = 0;

  // The revision of this session's last write of NotLoaded, 0 before the
  // first. A later write of Loading or Loaded leaves it, so a holder of an
  // earlier revision can tell the session was unloaded since, also once it is
  // loaded again.
  private notLoadedRevision = 0;

  private hasOlderMessages = false;

  /**
   * Id of the oldest message the daemon has served for this session, used as
   * the cursor for the next older history page. Tracked separately from the
   * message list because merged history may be re-sorted for display.
   */
  private olderMessagesCursor: string | undefined;

  // Optimistic messages that are shown immediately before server confirmation
  // Key: requestId, Value: the optimistic message and where it belongs
  private optimisticMessages: Map<string, OptimisticMessageEntry> = new Map();

  // Streaming-assistant placeholder bubble id rendered while the user's
  // submitted turn is in flight. Set synchronously by
  // MultiSessionStateManager.registerOptimisticSubmit alongside the user
  // bubble (which lives in optimisticMessages). Cleared on
  // confirm/cancel via the same path. The user bubble itself is
  // rendered via getDisplayMessages → optimisticMessages, so this field
  // is just for the (empty) assistant streaming placeholder slot.
  private optimisticAssistantBubbleId: string | null = null;

  // Progressive UI rendering (on by default, used by the Ink CLI): when
  // enabled, initializeSession bounds the initially rendered tail of large
  // transcripts and the consumer expands via expandUiMessages(). Web/desktop
  // opt out and render the full transcript, relying on settled-row
  // memoization instead.
  private readonly isProgressiveUiRenderingEnabled: boolean;

  private readonly getQueueViewer: () => QueuedMessageViewer | undefined;

  // When non-null, limits how many messages are rendered (from the tail).
  // null means "show all" (fully expanded).
  private renderLimit: number | null = null;

  private static readonly INITIAL_UI_RENDER_LIMIT = 30;

  private pendingSettings = new Map<SessionSettingsField, PendingSetting>();

  constructor(
    store: SessionStore,
    options?: {
      enableProgressiveUiRendering?: boolean;
      /** Who views a shared session's queue; absent for every other session. */
      getQueueViewer?: () => QueuedMessageViewer | undefined;
    }
  ) {
    this.store = store;
    this.isProgressiveUiRenderingEnabled =
      options?.enableProgressiveUiRendering ?? true;
    this.getQueueViewer = options?.getQueueViewer ?? (() => undefined);
    this.queue = new SessionQueue({
      store,
      getQueueViewer: () => this.getQueueViewer(),
      dropOptimisticMessage: (requestId) =>
        this.optimisticMessages.delete(requestId),
      notifyOptimisticMessageWithdrawn: () =>
        this.notifyOptimisticMessageWithdrawn(),
    });
    this.terminals = new SessionTerminals(store);
    this.todos = new SessionTodoTracker(() =>
      this.store.notify(SessionStateEvent.TodoListUpdated)
    );
  }

  /** Whether the viewer queued this entry; always true outside shared sessions. */
  isOwnQueuedMessage(message: Pick<QueuedUserMessageState, 'loaded'>): boolean {
    return this.queue.isOwnQueuedMessage(message);
  }

  /**
   * Whether a prompt the daemon handed back is the viewer's to restore. In a
   * shared session the daemon hands every member the same notice, so only the
   * client that queued or submitted the prompt takes it back.
   */
  isOwnHandedBackRequest(requestId: string | undefined): boolean {
    if (requestId === undefined || this.getQueueViewer() === undefined) {
      return true;
    }
    const queuedMessage = this.queue.getQueuedMessage(requestId);
    return queuedMessage
      ? this.isOwnQueuedMessage(queuedMessage)
      : this.optimisticMessages.has(requestId);
  }

  setOptimisticAssistantBubbleId(id: string): void {
    this.optimisticAssistantBubbleId = id;
    this.store.notify(SessionStateEvent.StreamingPlaceholderUpdated);
  }

  clearOptimisticAssistantBubbleId(): void {
    if (this.optimisticAssistantBubbleId === null) return;
    this.optimisticAssistantBubbleId = null;
    this.store.notify(SessionStateEvent.StreamingPlaceholderUpdated);
  }

  getOptimisticAssistantBubbleId(): string | null {
    return this.optimisticAssistantBubbleId;
  }

  getCurrentTodos(): SessionTodoList | null {
    return this.todos.getCurrentTodos();
  }

  /**
   * A Script-owned call's result says nothing about the turn: the outer Script
   * call holds the working state while it is observed, and a detached run's
   * calls finish outside any turn.
   */
  private isScriptOwnedToolUse(toolUseId: string): boolean {
    const messages = this.store.getMessages();
    for (let i = messages.length - 1; i >= 0; i--) {
      const toolUse = messages[i]?.content.find(
        (block): block is ToolUseBlock =>
          block.type === MessageContentBlockType.ToolUse &&
          block.id === toolUseId
      );
      if (toolUse) return toolUse.scriptExecution !== undefined;
    }
    return false;
  }

  /**
   * Handle incoming tool result notification.
   * Creates or updates a tool message with the result.
   *
   * The messageId parameter names the message that carries this result: a
   * tool message, or a user message in an older transcript.
   */
  handleToolResultNotification(
    messageId: string,
    toolResult: ToolResultBlock
  ): void {
    this.todos.updateTodoStateForToolResult(toolResult);
    if (
      this.droidWorkingState !== DroidWorkingState.Authenticating &&
      !this.isScriptOwnedToolUse(toolResult.toolUseId)
    ) {
      this.updateDroidWorkingState(DroidWorkingState.ExecutingTool);
      this.store.notify(SessionStateEvent.WorkingStateChanged);
    }
    this.placeToolResult(messageId, toolResult);
  }

  /**
   * Puts a result on its carrier message: into it when the store holds it,
   * else on a new tool message under the assistant message that made the
   * call, else aside until that message arrives.
   */
  private placeToolResult(
    messageId: string,
    toolResult: ToolResultBlock
  ): void {
    const existing = this.store.getMessage(messageId);

    if (existing) {
      // Results are carried by tool messages, and by user messages in older
      // transcripts; an assistant message only issues calls.
      if (existing.role === MessageRole.Assistant) {
        logError('[Daemon] Tool result notification for an assistant message', {
          messageId,
          role: existing.role,
        });
        return;
      }

      // Check if this tool result already exists
      const existingResultIndex = existing.content.findIndex(
        (block) =>
          block.type === MessageContentBlockType.ToolResult &&
          block.toolUseId === toolResult.toolUseId
      );

      let updatedContent: ContentBlock[];
      if (existingResultIndex >= 0) {
        // Update existing result
        updatedContent = [...existing.content];
        updatedContent[existingResultIndex] = toolResult;
      } else {
        // Add new result
        updatedContent = [...existing.content, toolResult];
      }

      this.store.updateMessage(messageId, {
        content: updatedContent,
        updatedAt: Date.now(),
      });
    } else {
      // Create new tool message
      // Find the parent - should be the last assistant message that contains the matching tool use
      let parentId: string | undefined;
      const messages = this.store.getMessages();

      // Search backwards for an assistant message with the matching tool call
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (msg?.role === MessageRole.Assistant) {
          const hasMatchingToolCall = msg.content.some(
            (block) =>
              block.type === MessageContentBlockType.ToolUse &&
              block.id === toolResult.toolUseId
          );
          if (hasMatchingToolCall) {
            parentId = msg.id;
            break;
          }
        }
      }

      // If no matching assistant found, store as orphaned tool message
      // This can happen if tool result arrives before assistant message due to WebSocket timing
      if (!parentId) {
        logWarn(
          '[Daemon] Tool result arrived before matching assistant message - storing as orphaned',
          {
            toolMessageId: messageId,
            toolCallId: toolResult.toolUseId,
          }
        );

        this.orphanedToolResults.set(toolResult.toolUseId, {
          messageId,
          toolResult,
        });
        return;
      }
      logInfo('[Daemon] Tool result matched to assistant message', {
        toolMessageId: messageId,
        toolCallId: toolResult.toolUseId,
        assistantMessageId: parentId,
      });

      const newToolMessage: FactoryDroidMessage = {
        id: messageId,
        role: MessageRole.Tool,
        content: [toolResult],
        parentId,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      this.addMessage(newToolMessage);
    }
  }

  rebuildTodoStateFromMessages(messages: FactoryDroidMessage[]): void {
    this.todos.rebuildTodoStateFromMessages(messages);
  }

  getDroidWorkingState(): DroidWorkingState {
    return this.droidWorkingState;
  }

  /**
   * The working state beside the refinement the worker last reported, as
   * stored. The refinement outlives a local transition, so it means something
   * only as {@link getDisplayState} decodes it.
   */
  getWorkingStateReport(): {
    workingState: DroidWorkingState;
    activity: DroidIdleActivity | undefined;
  } {
    return {
      workingState: this.droidWorkingState,
      activity: this.idleActivity,
    };
  }

  /** The turn state, refined while Idle by what the worker still owes. */
  getDisplayState(): DroidDisplayState {
    return decodeDisplayState(this.droidWorkingState, this.idleActivity);
  }

  getDroidWorkingStateChangedAtMs(): number {
    return this.droidWorkingStateChangedAtMs;
  }

  /**
   * The user's latest decision on a permission or question prompt this
   * session surfaced, or `undefined` when none was made since this manager
   * was created.
   */
  getLastPromptAnswer(): SessionPromptAnswer | undefined {
    return this.lastPromptAnswer;
  }

  /**
   * Record that a person just decided a prompt this session surfaced, which
   * asked about `toolUseIds`. A session showing no message has no turn to
   * place the decision in. `answeredAtMs` is given for a decision made
   * earlier and only now delivered, which leaves in place a decision recorded
   * since, or its own record from when it was made.
   */
  recordPromptAnswered(
    toolUseIds: readonly string[],
    answeredAtMs?: number
  ): void {
    const lastMessage = this.getDisplayMessages().at(-1);
    if (!lastMessage) return;
    if (
      answeredAtMs !== undefined &&
      this.lastPromptAnswer &&
      answeredAtMs <= this.lastPromptAnswer.answeredAtMs
    ) {
      return;
    }
    this.lastPromptAnswer = {
      answeredAtMs: answeredAtMs ?? Date.now(),
      afterMessageId: lastMessage.id,
      toolUseIds: [
        ...new Set([
          ...(this.lastPromptAnswer?.toolUseIds ?? []),
          ...toolUseIds,
        ]),
      ],
    };
    this.store.notify(SessionStateEvent.PromptAnswered);
  }

  getWorkingStateRevision(): number {
    return this.workingStateRevision;
  }

  getIdleActivityRevision(): number {
    return this.idleActivityRevision;
  }

  /** Call before a load's first await; end it with endLoad in the load's finally. */
  beginLoad(): SessionLoad {
    const load = { revision: this.liveRevision };
    this.pendingLoads.add(load);
    return load;
  }

  hasPendingLoad(): boolean {
    return this.pendingLoads.size > 0;
  }

  /** Release a load's hold on the live rows; ending it again does nothing. */
  endLoad(load: SessionLoad): void {
    this.pendingLoads.delete(load);
    let oldest = Infinity;
    for (const pending of this.pendingLoads) {
      oldest = Math.min(oldest, pending.revision);
    }
    for (const [id, live] of this.liveScriptOracles) {
      if (live.revision <= oldest) this.liveScriptOracles.delete(id);
    }
  }

  /**
   * Get the current load state of this session.
   */
  getLoadState(): SessionLoadState {
    return this.loadState;
  }

  /**
   * Mark the session Loading for an optimistic disk read that staged its
   * transcript before any load owns the session.
   */
  setLoadingFromOptimisticStage(): void {
    this.setLoadState(SessionLoadState.Loading);
    this.loadingWithoutOwner = true;
  }

  /**
   * Record that the current Loading state has no owner, provided nothing
   * changed the load state since `expectedRevision` was read.
   */
  markLoadingWithoutOwner(expectedRevision: number): void {
    if (
      this.loadState === SessionLoadState.Loading &&
      this.loadStateRevision === expectedRevision
    ) {
      this.loadingWithoutOwner = true;
    }
  }

  /**
   * Whether the current Loading state has no owner. Every load-state write
   * clears this, but a controller load can be in flight before it writes the
   * state, so treat the session as ownerless only when the controller also
   * reports no load in flight (`DaemonSessionController.isSessionLoadInFlight`).
   */
  isLoadingWithoutOwner(): boolean {
    return this.loadingWithoutOwner;
  }

  /**
   * Revision of the load state. Every load-state write advances it, including
   * a write of the same state (a new claim), and revisions are unique across
   * managers, so a removed and re-created session never repeats one. Read it
   * right after your own `setLoadState` (or `markSessionLoading`) to tell
   * later whether anyone else has written the state since.
   */
  getLoadStateRevision(): number {
    return this.loadStateRevision;
  }

  /**
   * The load-state revision of the last write of NotLoaded, 0 if there was
   * none. Greater than a revision read earlier means the session was unloaded
   * since that read, whatever its load state is now.
   */
  getNotLoadedRevision(): number {
    return this.notLoadedRevision;
  }

  getHasOlderMessages(): boolean {
    return this.hasOlderMessages;
  }

  getOlderMessagesCursor(): string | undefined {
    return this.olderMessagesCursor;
  }

  /**
   * Records a served page of the session's newest rows, in durable order.
   * When older rows exist, the page's first row is the cursor for the next
   * older page.
   */
  setOlderMessagesWindow(
    messages: readonly { id: string }[],
    hasOlderMessages: boolean
  ): void {
    this.hasOlderMessages = hasOlderMessages;
    this.olderMessagesCursor = hasOlderMessages ? messages[0]?.id : undefined;
  }

  /**
   * Set the load state of this session.
   */
  setLoadState(
    state: SessionLoadState,
    options?: { preserveWorkingState?: boolean }
  ): void {
    this.loadState = state;
    this.loadingWithoutOwner = false;
    lastLoadStateRevision += 1;
    this.loadStateRevision = lastLoadStateRevision;
    if (state === SessionLoadState.NotLoaded) {
      this.notLoadedRevision = this.loadStateRevision;
      // The worker is gone. A kept prompt state stays, but nothing the worker
      // owed can still arrive, so the idle refinement goes either way. It
      // goes first, so a running state does not show Waiting on its way to
      // Idle.
      this.recordReportedActivity(undefined);
      if (
        options?.preserveWorkingState !== true &&
        this.droidWorkingState !== DroidWorkingState.Idle
      ) {
        this.stopStreaming();
      }
    }
  }

  /**
   * Write a delta's block into its message, creating the message on its first
   * delta. Growing an open block is a streaming-path update; adding or
   * reopening a block is structural.
   */
  private writeStreamingBlock(
    messageId: string,
    blockIndex: number,
    contentIndex: number | undefined,
    block: RuntimeContentBlock | StreamingThinkingBlock
  ): void {
    const message = this.store.getMessage(messageId);
    if (!message) {
      const now = Date.now();
      this.rememberStreamingBlock(messageId, blockIndex, 0);
      this.addMessage({
        id: messageId,
        role: MessageRole.Assistant,
        content: [block],
        parentId: this.store.getLastConversationMessage()?.id,
        createdAt: now,
        updatedAt: now,
      });
      return;
    }

    const content = [...message.content];
    const previous =
      contentIndex === undefined ? undefined : content[contentIndex];
    const silent = previous !== undefined && isOpenBlock(previous);
    if (contentIndex === undefined) {
      this.rememberStreamingBlock(messageId, blockIndex, content.length);
      content.push(block);
    } else {
      content[contentIndex] = block;
    }
    this.store.updateMessage(
      messageId,
      { content, updatedAt: Date.now() },
      { silent }
    );
  }

  /** Grow the text block a producer block index streams into. */
  handleStreamingTextDelta(
    messageId: string,
    blockIndex: number,
    textDelta: string
  ): void {
    const content = this.store.getMessage(messageId)?.content ?? [];
    const contentIndex = this.resolveStreamingBlock(
      messageId,
      blockIndex,
      MessageContentBlockType.Text,
      content
    );
    const block =
      contentIndex === undefined ? undefined : content[contentIndex];
    this.writeStreamingBlock(
      messageId,
      blockIndex,
      contentIndex,
      block?.type === MessageContentBlockType.Text
        ? { ...block, text: block.text + textDelta, isStreaming: true }
        : {
            type: MessageContentBlockType.Text,
            text: textDelta,
            isStreaming: true,
          }
    );
  }

  /** Grow the thinking block a producer block index streams into. */
  handleStreamingThinkingDelta(
    messageId: string,
    blockIndex: number,
    thinkingDelta: string
  ): void {
    const content = this.store.getMessage(messageId)?.content ?? [];
    const contentIndex = this.resolveStreamingBlock(
      messageId,
      blockIndex,
      MessageContentBlockType.Thinking,
      content
    );
    const block =
      contentIndex === undefined ? undefined : content[contentIndex];
    const current: StreamingThinkingBlock | undefined =
      block?.type === MessageContentBlockType.Thinking ? block : undefined;
    const startedAtMs = Date.now();
    this.writeStreamingBlock(
      messageId,
      blockIndex,
      contentIndex,
      current
        ? {
            ...current,
            thinking: current.thinking + thinkingDelta,
            supportsThinkingDuration: current.supportsThinkingDuration ?? true,
            startedAtMs: current.startedAtMs ?? startedAtMs,
            isStreaming: true,
          }
        : {
            type: MessageContentBlockType.Thinking,
            thinking: thinkingDelta,
            signature: '',
            isStreaming: true,
            supportsThinkingDuration: true,
            startedAtMs,
          }
    );
  }

  /** Close the text block a producer block index streamed into. */
  handleTextBlockComplete(
    messageId: string,
    blockIndex: number,
    options?: { silent?: boolean }
  ): void {
    const message = this.store.getMessage(messageId);
    if (!message) return;
    const contentIndex = this.resolveStreamingBlock(
      messageId,
      blockIndex,
      MessageContentBlockType.Text,
      message.content
    );
    if (contentIndex === undefined) return;
    const block = message.content[contentIndex];
    if (block?.type !== MessageContentBlockType.Text) return;

    const content: RuntimeContentBlock[] = [...message.content];
    content[contentIndex] = { ...block, isStreaming: false };
    this.store.updateMessage(
      messageId,
      { content, updatedAt: Date.now() },
      options
    );
  }

  /** Close the thinking block a producer block index streamed into. */
  handleThinkingBlockComplete(
    messageId: string,
    blockIndex: number,
    durationMs?: number,
    options?: { silent?: boolean }
  ): void {
    const message = this.store.getMessage(messageId);
    if (!message) return;
    const contentIndex = this.resolveStreamingBlock(
      messageId,
      blockIndex,
      MessageContentBlockType.Thinking,
      message.content
    );
    if (contentIndex === undefined) return;
    const block = message.content[contentIndex];
    if (block?.type !== MessageContentBlockType.Thinking) return;

    const resolvedDurationMs = durationMs ?? thinkingDurationMs(block);
    const content: RuntimeContentBlock[] = [...message.content];
    content[contentIndex] = {
      ...block,
      isStreaming: false,
      ...(resolvedDurationMs === undefined
        ? {}
        : { durationMs: resolvedDurationMs }),
    };
    this.store.updateMessage(
      messageId,
      { content, updatedAt: Date.now() },
      options
    );
  }

  /**
   * Record the oracle's rows on a Script's tool-use block, where the
   * transcript reads them. Rows that arrive before the block are kept until
   * the block does.
   */
  applyScriptOracle(scriptToolUseId: string, oracle: ScriptOracleState): void {
    // Tool use ids can repeat across turns; the streaming Script is the newest.
    for (const message of this.store.iterateMessagesNewestFirst()) {
      for (
        let blockIndex = message.content.length - 1;
        blockIndex >= 0;
        blockIndex--
      ) {
        const block = message.content[blockIndex]!;
        if (
          block.type !== MessageContentBlockType.ToolUse ||
          block.id !== scriptToolUseId
        ) {
          continue;
        }
        const content = [...message.content];
        content[blockIndex] = { ...block, scriptOracle: oracle };
        this.store.updateMessage(message.id, { content }, { coalesce: true });
        this.pendingScriptOracles.delete(scriptToolUseId);
        return;
      }
    }
    this.pendingScriptOracles.set(scriptToolUseId, oracle);
  }

  /**
   * Apply the rows a load response carried, then every row that arrived live
   * after the load began, which is newer.
   */
  hydrateScriptOracles(
    loaded: Readonly<Record<string, ScriptOracleState>> | undefined,
    load: SessionLoad
  ): void {
    const states = new Map(Object.entries(loaded ?? {}));
    for (const [id, live] of this.liveScriptOracles) {
      if (live.revision > load.revision) states.set(id, live.oracle);
    }
    for (const [id, oracle] of states) this.applyScriptOracle(id, oracle);
  }

  private receiveScriptOracle(
    scriptToolUseId: string,
    oracle: ScriptOracleState
  ): void {
    this.liveRevision += 1;
    if (this.pendingLoads.size > 0) {
      this.liveScriptOracles.set(scriptToolUseId, {
        oracle,
        revision: this.liveRevision,
      });
    }
    this.applyScriptOracle(scriptToolUseId, oracle);
  }

  /**
   * Handle tool use notification - add tool call to message.
   * Tool uses typically appear in assistant messages.
   */
  handleToolUseNotification(messageId: string, toolUse: ToolUseBlock): void {
    this.todos.trackTodoToolUse(toolUse);
    const message = this.store.getMessage(messageId);

    if (!message) {
      // Create new assistant message with tool use
      const newMessage: FactoryDroidMessage = {
        id: messageId,
        role: MessageRole.Assistant,
        content: [toolUse],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      this.addMessage(newMessage);
    } else {
      // Check if this tool use already exists (by ID)
      const existingIndex = message.content.findIndex(
        (block) =>
          block.type === MessageContentBlockType.ToolUse &&
          block.id === toolUse.id
      );

      let updatedContent: ContentBlock[];
      const isStreamingInputUpdate = existingIndex >= 0;
      if (isStreamingInputUpdate) {
        updatedContent = [...message.content];
        updatedContent[existingIndex] = toolUse;
        updatedContent = keepScriptOracles(updatedContent, message.content);
      } else {
        // Append new tool use
        updatedContent = [...message.content, toolUse];
      }

      // Re-notifications of an existing tool use carry partial streamed
      // input (one per LLM delta), so coalesce them; a newly appearing tool
      // call is a discrete event and notifies immediately.
      this.store.updateMessage(
        messageId,
        {
          content: updatedContent,
          updatedAt: Date.now(),
        },
        isStreamingInputUpdate ? { coalesce: true } : undefined
      );
    }
  }

  /**
   * Handle a complete tool message with potentially multiple results.
   * Tool messages are typically created after assistant messages complete.
   */
  handleToolMessage(toolMessage: FactoryDroidMessage): void {
    if (toolMessage.role !== MessageRole.Tool) {
      logError('[Daemon] handleToolMessage called with non-tool message');
      return;
    }

    if (this.droidWorkingState !== DroidWorkingState.Authenticating) {
      this.updateDroidWorkingState(DroidWorkingState.ExecutingTool);
      this.store.notify(SessionStateEvent.WorkingStateChanged);
    }
    const existing = this.store.getMessage(toolMessage.id);

    if (existing) {
      // Merge tool results, avoiding duplicates
      const existingResults = existing.content.filter(isToolResultBlock);
      const newResults = toolMessage.content.filter(isToolResultBlock);

      // Create a map to deduplicate by toolUseId
      const resultMap = new Map<string, ToolResultBlock>();

      // Add existing results first (they may be partial)
      existingResults.forEach((result) => {
        resultMap.set(result.toolUseId, result);
      });

      // Overwrite with new results (they may be more complete)
      newResults.forEach((result) => {
        resultMap.set(result.toolUseId, result);
        this.todos.updateTodoStateForToolResult(result);
      });

      this.store.updateMessage(toolMessage.id, {
        content: Array.from(resultMap.values()),
        updatedAt: Date.now(),
      });
    } else {
      // Add new tool message
      this.addMessage(toolMessage);
    }
  }

  /**
   * Capture session-level settings (model, reasoning effort, autonomy, cwd, …)
   * so they can be reapplied after a session-state reset.
   */
  private snapshotPreservedSettings(): {
    modelId: string | null;
    reasoningEffort: string | null;
    routedModelId: string | null;
    routedReasoningEffort: ReasoningEffort | null;
    interactionMode: DroidInteractionMode | null;
    autonomyLevel: AutonomyLevel | null;
    specModeModelId: string | null;
    specModeReasoningEffort: string | null;
    fusion: boolean | undefined;
    missionSettings: ReturnType<SessionStore['getMissionSettings']>;
    compactionThresholdCheckEnabled: boolean | null;
    cwd: string | null;
    tags: ReturnType<SessionStore['getTags']>;
    artifacts: ReturnType<SessionStore['getArtifacts']>;
    migrationActive: boolean;
    migrationDirectory: string | null;
    sharedFolderPath: string | null;
    contentsCloudSync: boolean;
    hasPendingStandardRestore: boolean;
    sandbox: ReturnType<SessionStore['getSandbox']>;
    availableModels: ReturnType<SessionStore['getAvailableModels']>;
  } {
    return {
      modelId: this.store.getModelId(),
      reasoningEffort: this.store.getReasoningEffort(),
      routedModelId: this.store.getRoutedModelId(),
      routedReasoningEffort: this.store.getRoutedReasoningEffort(),
      interactionMode: this.store.getInteractionMode(),
      autonomyLevel: this.store.getAutonomyLevel(),
      specModeModelId: this.store.getSpecModeModelId(),
      specModeReasoningEffort: this.store.getSpecModeReasoningEffort(),
      fusion: this.store.getFusion(),
      missionSettings: this.store.getMissionSettings(),
      compactionThresholdCheckEnabled:
        this.store.getCompactionThresholdCheckEnabled(),
      cwd: this.store.getCwd(),
      tags: this.store.getTags(),
      artifacts: this.store.getArtifacts(),
      migrationActive: this.store.getMigrationActive(),
      migrationDirectory: this.store.getMigrationDirectory(),
      sharedFolderPath: this.store.getSharedFolderPath(),
      contentsCloudSync: this.store.getContentsCloudSync(),
      hasPendingStandardRestore: this.store.getHasPendingStandardRestore(),
      sandbox: this.store.getSandbox(),
      availableModels: this.store.getAvailableModels(),
    };
  }

  private restorePreservedSettings(
    snapshot: ReturnType<SessionStateManager['snapshotPreservedSettings']>
  ): void {
    if (snapshot.modelId !== null) {
      this.store.setModelId(snapshot.modelId);
    }
    if (snapshot.reasoningEffort !== null) {
      this.store.setReasoningEffort(snapshot.reasoningEffort);
    }
    if (snapshot.routedModelId !== null) {
      this.store.setRoutedModelId(snapshot.routedModelId);
    }
    if (snapshot.routedReasoningEffort !== null) {
      this.store.setRoutedReasoningEffort(snapshot.routedReasoningEffort);
    }
    if (snapshot.interactionMode !== null) {
      this.store.setInteractionMode(snapshot.interactionMode);
    }
    if (snapshot.autonomyLevel !== null) {
      this.store.setAutonomyLevel(snapshot.autonomyLevel);
    }
    if (snapshot.specModeModelId !== null) {
      this.store.setSpecModeModelId(snapshot.specModeModelId);
    }
    if (snapshot.specModeReasoningEffort !== null) {
      this.store.setSpecModeReasoningEffort(snapshot.specModeReasoningEffort);
    }
    if (snapshot.fusion !== undefined) {
      this.store.setFusion(snapshot.fusion);
    }
    this.store.setMissionSettings(snapshot.missionSettings);
    if (snapshot.compactionThresholdCheckEnabled !== null) {
      this.store.setCompactionThresholdCheckEnabled(
        snapshot.compactionThresholdCheckEnabled
      );
    }
    if (snapshot.cwd !== null) {
      this.store.setCwd(snapshot.cwd);
    }
    if (snapshot.tags !== null) {
      this.store.setTags(snapshot.tags);
    }
    if (snapshot.artifacts !== null) {
      this.store.setArtifacts(snapshot.artifacts);
    }
    this.store.setMigrationActive(
      snapshot.migrationActive,
      snapshot.migrationDirectory ?? undefined
    );
    this.store.setSharedFolderPath(snapshot.sharedFolderPath);
    this.store.setContentsCloudSync(snapshot.contentsCloudSync);
    this.store.setHasPendingStandardRestore(snapshot.hasPendingStandardRestore);
    if (snapshot.sandbox !== null) {
      this.store.setSandbox(snapshot.sandbox);
    }
    if (snapshot.availableModels !== null) {
      this.store.restoreAvailableModels(snapshot.availableModels);
    }
  }

  /**
   * Initialize session from server response.
   * Clears existing state and sets up fresh session.
   * Stores all messages including system reminders - filtering happens at render time.
   * Preserves session settings (modelId, reasoningEffort, autonomy settings) if they exist.
   */
  initializeSession(sessionId: string, messages: FactoryDroidMessage[]): void {
    const preserved = this.snapshotPreservedSettings();
    const canonicalMessages = canonicalizeSessionMessages(messages);

    this.store.clearMessages();
    this.hasOlderMessages = false;
    this.olderMessagesCursor = undefined;
    this.pendingAssistantMessageId = null;
    this.queue.forgetLegacyStop();
    this.streamingBlockContentIndices.clear();
    // Rebuild todo state before setSession so its notify already reflects it.
    this.rebuildTodoStateFromMessages(canonicalMessages);
    this.store.setSession(sessionId, { messages: canonicalMessages });

    // Enable progressive loading for large sessions
    this.renderLimit =
      this.isProgressiveUiRenderingEnabled &&
      canonicalMessages.length > SessionStateManager.INITIAL_UI_RENDER_LIMIT
        ? SessionStateManager.INITIAL_UI_RENDER_LIMIT
        : null;

    this.restorePreservedSettings(preserved);
    this.setLoadState(SessionLoadState.Loaded);
  }

  /**
   * Load an existing session, potentially merging with cached state.
   * Stores all messages including system reminders - filtering happens at render time.
   *
   * `newestPage`: the messages are the session's newest rows, as a session
   * load serves them, rather than an older page fetched from a cursor;
   * `cachedMessageIdsAtRequest` lists the messages this store had when the
   * load was requested. Whether older rows remain is what
   * `setOlderMessagesWindow` recorded for this page. `fallbackTranscript` is
   * the transcript a view showed while this store had none (the session's
   * cloud copy or a device cache); its rows older than the page stay ahead of
   * it, so the page merges into what the view showed instead of replacing it.
   */
  loadSession(
    sessionId: string,
    loadedMessages: FactoryDroidMessage[],
    options?: {
      newestPage?: {
        cachedMessageIdsAtRequest: ReadonlySet<string>;
        fallbackTranscript?: readonly FactoryDroidMessage[];
      };
      /**
       * The message in progress at the cut of a load whose result arrived as
       * a page, with the stream index of each of its blocks.
       */
      streaming?: SessionPage['streaming'];
      /**
       * The display boundary the session had at that cut. A reply states
       * none, and the store keeps the one it has.
       */
      hiddenThroughMessageId?: SessionPage['hiddenThroughMessageId'];
    }
  ): void {
    const currentSessionId = this.store.getSessionId();

    if (currentSessionId === sessionId) {
      // Same session - merge messages (server state takes precedence)

      // Snapshot pre-merge state for the optimistic-bubble cleanup below.
      const cachedMessagesBeforeMerge = this.store.getMessages();
      const cachedMessagesById = new Map(
        cachedMessagesBeforeMerge.map((message) => [message.id, message])
      );
      const fallbackTranscript = options?.newestPage?.fallbackTranscript ?? [];
      const fallbackMessagesById = new Map(
        fallbackTranscript.map((message) => [message.id, message])
      );
      // A fallback copy can hold blocks the page elides, and keeping them
      // keeps those rows the size the view already showed.
      const rawMessages = loadedMessages.map((message) =>
        keepHydratedBlocks(
          message,
          cachedMessagesById.get(message.id) ??
            fallbackMessagesById.get(message.id)
        )
      );
      const hadNoConfirmedMessagesBeforeMerge =
        cachedMessagesBeforeMerge.length === 0;

      // Rows with a seq, from the server or the cache, form the persisted
      // chain, ordered by seq alone. Cached rows ahead of the first row the
      // server returned are older history and stay ahead of the page, seq or
      // not. Any other cached row without a seq is unconfirmed: it is
      // inserted after the sort, never through it, after the newest server
      // row and every row the cache held before it. Inside the sort a
      // seq-less row would inherit the seq of whichever row the input
      // happened to put before it.
      //
      // Cached-only UserOnly system rows are client notices (e.g. TUI
      // warnings) the daemon never received, so every reload omits them.
      // Moving one below newer server rows reorders an already-printed
      // transcript row, which forces the TUI to replay the whole transcript
      // with the notice at the bottom, so each stays after the retained row
      // it followed.
      const serverMessageIds = new Set(rawMessages.map((msg) => msg.id));
      // A newest page with older rows behind it that shares no row with what
      // the cache held when the load was requested means the client missed
      // more rows than the page holds, so rows it never received sit between
      // those cached rows and the page. Kept, they would read as contiguous
      // with the page (and, lacking seq, land below it); instead they are
      // dropped and older history pages back in from the page's cursor. Rows
      // that arrived while the load was in flight came from live
      // notifications, so they stay and are placed like any other cached row.
      const cachedAtRequest = options?.newestPage?.cachedMessageIdsAtRequest;
      const dropsCacheAtRequest =
        cachedAtRequest !== undefined &&
        this.hasOlderMessages &&
        rawMessages.length > 0 &&
        !rawMessages.some((msg) => cachedAtRequest.has(msg.id));
      const cachedMessages = dropsCacheAtRequest
        ? cachedMessagesBeforeMerge.filter(
            (msg) => !cachedAtRequest.has(msg.id)
          )
        : cachedMessagesBeforeMerge;
      const olderHistory: FactoryDroidMessage[] = [];
      const persistedOnlyInCache: FactoryDroidMessage[] = [];
      const unconfirmed: UnconfirmedRow[] = [];
      const noticesByAnchorId = new Map<string, FactoryDroidMessage[]>();
      const newestServerSeq = rawMessages.reduce(
        (highest, msg) => Math.max(highest, msg.seq ?? -1),
        -1
      );
      let inOlderHistory = cachedMessages.some((msg) =>
        serverMessageIds.has(msg.id)
      );
      let anchorId: string | undefined;
      let highestCachedSeq = -1;
      for (const msg of cachedMessages) {
        const afterSeq = Math.max(newestServerSeq, highestCachedSeq);
        highestCachedSeq = Math.max(highestCachedSeq, msg.seq ?? -1);
        if (serverMessageIds.has(msg.id)) {
          inOlderHistory = false;
          anchorId = msg.id;
          continue;
        }
        if (anchorId !== undefined && isUserOnlySystemMessage(msg)) {
          const anchored = noticesByAnchorId.get(anchorId) ?? [];
          anchored.push(msg);
          noticesByAnchorId.set(anchorId, anchored);
          continue;
        }
        if (inOlderHistory) olderHistory.push(msg);
        else if (msg.seq !== undefined) persistedOnlyInCache.push(msg);
        else unconfirmed.push({ message: msg, afterSeq });
        anchorId = msg.id;
      }

      // Fallback rows continue a page with older rows behind it only through
      // a row both hold; without one, rows the client never saw could sit
      // between them. History the store already holds wins over the fallback.
      const firstSharedFallbackIndex = fallbackTranscript.findIndex((msg) =>
        serverMessageIds.has(msg.id)
      );
      const fallbackHistory =
        this.hasOlderMessages &&
        olderHistory.length === 0 &&
        firstSharedFallbackIndex > 0
          ? fallbackTranscript
              .slice(0, firstSharedFallbackIndex)
              .filter((msg) => !cachedMessagesById.has(msg.id))
          : [];

      const preserved = this.snapshotPreservedSettings();

      // Clear messages and re-add in order (preserves sessionId and machineId).
      // An older page holds only history, so the running turn's state stays.
      const keepLiveTurn = !options?.newestPage;
      this.store.clearMessages({ keepLiveTurn });
      this.streamingBlockContentIndices.clear();
      const persistedChain = canonicalizeSessionMessages([
        ...fallbackHistory,
        ...olderHistory,
        ...rawMessages,
        ...persistedOnlyInCache,
      ]);
      const mergedMessages = insertUnconfirmedRows(
        persistedChain,
        unconfirmed
      ).flatMap((msg) => {
        const notices = noticesByAnchorId.get(msg.id);
        return notices ? [msg, ...notices] : msg;
      });
      // Rebuild todo state before setSession so its notify already reflects it.
      this.rebuildTodoStateFromMessages(mergedMessages);
      this.store.setSession(
        sessionId,
        { messages: mergedMessages },
        {
          keepLiveTurn: keepLiveTurn && !hadNoConfirmedMessagesBeforeMerge,
          hiddenThroughMessageId: options?.hiddenThroughMessageId,
        }
      );

      this.restorePreservedSettings(preserved);
      this.setLoadState(SessionLoadState.Loaded);

      // A prompt answered after a row the merge moved below rows first
      // learned from this load, a later turn's among them, is placed by the
      // kept row shown before it. A row that kept its place keeps the answer.
      const promptAnswer = this.lastPromptAnswer;
      const movedIds = new Set([
        ...persistedOnlyInCache.map(({ id }) => id),
        ...unconfirmed.map(({ message }) => message.id),
      ]);
      if (promptAnswer && movedIds.has(promptAnswer.afterMessageId)) {
        const lastKeptBeforeAnswer = (
          messages: readonly FactoryDroidMessage[]
        ): FactoryDroidMessage | undefined =>
          messages
            .slice(
              0,
              messages.findIndex(({ id }) => id === promptAnswer.afterMessageId)
            )
            .filter(({ id }) => !movedIds.has(id))
            .at(-1);
        const shownBefore = lastKeptBeforeAnswer(cachedMessagesBeforeMerge);
        if (
          shownBefore &&
          lastKeptBeforeAnswer(mergedMessages)?.id !== shownBefore.id
        ) {
          this.lastPromptAnswer = {
            ...promptAnswer,
            afterMessageId: shownBefore.id,
          };
          this.store.notify(SessionStateEvent.PromptAnswered);
        }
      }

      // Drop the stale optimistic assistant placeholder if a fresh
      // session (no cached messages pre-load) now has a real assistant
      // message from the server — we missed CREATE_MESSAGE while
      // disconnected. Scoped to the empty-pre-load case so reconnects
      // mid-conversation don't clear placeholders incorrectly.
      if (
        hadNoConfirmedMessagesBeforeMerge &&
        this.optimisticAssistantBubbleId !== null &&
        rawMessages.some((msg) => msg.role === MessageRole.Assistant)
      ) {
        this.clearOptimisticAssistantBubbleId();
      }
    } else {
      // Different session - replace entirely
      this.initializeSession(sessionId, loadedMessages);
    }

    if (options?.streaming) {
      this.restoreStreamingBlocks(options.streaming);
    }

    // Messages above reconcile server-wins; executing hook rows have no
    // server counterpart, so expired leases are terminalized here instead of
    // surviving the reload and pinning the transcript boundary (CLI-1124).
    this.store.reconcileStaleHookExecutions();
  }

  /**
   * Gives the message in progress what a client that received it from its
   * first delta holds: the content index each stream index names. Complete
   * blocks get their index too, so a delta that names an index the page did
   * not list starts a new block.
   */
  private restoreStreamingBlocks(
    streaming: NonNullable<SessionPage['streaming']>
  ): void {
    for (const [contentIndex, blockIndex] of streaming.blockIndices.entries()) {
      if (blockIndex !== null) {
        this.rememberStreamingBlock(
          streaming.messageId,
          blockIndex,
          contentIndex
        );
      }
    }
  }

  /**
   * Apply blocks fetched by daemon.get_message_blocks. A block applies only
   * where the message still holds an elided block of the same kind, so a
   * late response never overwrites content that arrived another way.
   */
  replaceBlocks(blocks: DaemonGetMessageBlocksResult['blocks']): void {
    const contentByMessageId = new Map<string, ContentBlock[]>();
    for (const { messageId, blockIndex, block } of blocks) {
      const content =
        contentByMessageId.get(messageId) ??
        this.store.getMessage(messageId)?.content;
      const target = content?.[blockIndex];
      if (
        !content ||
        !target ||
        target.type !== block.type ||
        !hasElidedPayload(target) ||
        (isToolResultBlock(target) &&
          isToolResultBlock(block) &&
          target.toolUseId !== block.toolUseId)
      ) {
        continue;
      }
      const nextContent = contentByMessageId.has(messageId)
        ? content
        : [...content];
      nextContent[blockIndex] = block;
      contentByMessageId.set(messageId, nextContent);
    }
    for (const [messageId, content] of contentByMessageId) {
      this.store.updateMessage(messageId, { content });
    }
  }

  /**
   * Handle message created notification.
   * Intelligently handles both new messages and updates to existing ones.
   */
  upsertMessage(message: FactoryDroidMessage): void {
    const existing = this.store.getMessage(message.id);

    // A self-parent pointer is corruption; never let it into the store.
    const incomingParentId =
      message.parentId !== message.id ? message.parentId : undefined;

    if (existing) {
      // This is an update to an existing message
      // Common with streaming - the final message replaces the partial one
      let newMessage: FactoryDroidMessage = {
        ...message,
        content: keepScriptOracles(message.content, existing.content),
        // Preserve parentId from existing message if not in new message
        parentId: incomingParentId ?? existing.parentId,
      };

      if (
        existing.role === MessageRole.Assistant &&
        message.role === MessageRole.Assistant
      ) {
        // Preserve any tool results that might have been added during streaming
        const existingToolResults = existing.content.filter(isToolResultBlock);

        // Check if the new message already has these results
        const newHasAllResults = existingToolResults.every((existingResult) =>
          message.content.some(
            (b) =>
              b.type === MessageContentBlockType.ToolResult &&
              b.toolUseId === existingResult.toolUseId
          )
        );

        if (!newHasAllResults && existingToolResults.length > 0) {
          logInfo('[Daemon] Merging tool results into assistant message', {
            messageId: message.id,
            count: existingToolResults.length,
            toolCallIds: existingToolResults.map((r) => r.toolUseId),
          });
          // Merge tool results into the new message
          newMessage = {
            ...newMessage,
            content: [...newMessage.content, ...existingToolResults],
          };
        }
      }

      // Track TodoWrite tool uses before adopting orphaned tool results so
      // they can resolve todo state against this message.
      this.todos.applyTodoStateFromMessage(newMessage);
      this.store.updateMessage(message.id, newMessage);
      if (newMessage.role === MessageRole.Assistant) {
        this.adoptOrphanedToolResults(newMessage);
      }
    } else {
      // New message - ensure parentId is set
      const fallbackParentId = isTranscriptSidebandMessage(message)
        ? undefined
        : this.store.getLastConversationMessage()?.id;
      const messageWithParent: FactoryDroidMessage = {
        ...message,
        parentId: incomingParentId ?? fallbackParentId,
      };

      if (messageWithParent.role === MessageRole.Assistant) {
        // Track TodoWrite tool uses before adopting orphaned tool results so
        // they can resolve todo state against this message.
        this.todos.trackTodoToolUses(messageWithParent);
      }

      this.addMessage(messageWithParent);
      if (messageWithParent.role === MessageRole.Assistant) {
        this.adoptOrphanedToolResults(messageWithParent);
      }
    }
  }

  /**
   * Places the results that arrived before this assistant message (or before
   * its authoritative update) carried their calls. Results sharing a carrier
   * merge into it, as they would have on time.
   */
  private adoptOrphanedToolResults(
    assistantMessage: FactoryDroidMessage
  ): void {
    for (const block of assistantMessage.content) {
      if (block.type !== MessageContentBlockType.ToolUse) continue;
      const orphan = this.orphanedToolResults.get(block.id);
      if (!orphan) continue;
      this.orphanedToolResults.delete(block.id);
      logInfo('[Daemon] Adopting orphaned tool result into assistant message', {
        assistantMessageId: assistantMessage.id,
        toolMessageId: orphan.messageId,
      });
      // The call is tracked now, so a TodoWrite result resolves its list.
      this.todos.updateTodoStateForToolResult(orphan.toolResult);
      this.placeToolResult(orphan.messageId, orphan.toolResult);
    }
  }

  /**
   * Handle streaming start for a new message.
   * Sets up placeholder that will be filled by deltas.
   */
  handleStreamingStart({
    messageId,
    role,
    parentId,
  }: {
    messageId: string;
    role: MessageRole.Assistant | MessageRole.Tool;
    parentId?: string;
  }): void {
    const existing = this.store.getMessage(messageId);

    if (!existing) {
      // If no explicit parentId provided, use the last message as parent
      let finalParentId = parentId;
      if (!finalParentId) {
        finalParentId = this.store.getLastConversationMessage()?.id;
      }

      const newMessage: FactoryDroidMessage = {
        id: messageId,
        role,
        content: [],
        parentId: finalParentId,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      this.addMessage(newMessage);
      this.streamingMessageIds.add(messageId);
    }
  }

  /**
   * Handle streaming completion.
   * Marks message as complete and performs any final cleanup.
   */
  handleStreamingEnd(messageId: string): void {
    if (this.streamingMessageIds.has(messageId)) {
      this.streamingMessageIds.delete(messageId);
      this.store.updateMessage(messageId, {
        updatedAt: Date.now(),
      });
    }
  }

  /**
   * Get all messages in the current session.
   * Returns messages ordered by parent-child relationships.
   * A raw read: under a cutoff it holds the hidden anchor and the TodoWrite
   * exchange kept before it, which `getDisplayMessages` leaves out.
   */
  getMessages(): FactoryDroidMessage[] {
    return this.store.getOrderedMessages();
  }

  /**
   * Get a specific message by ID.
   */
  getMessage(id: string): FactoryDroidMessage | undefined {
    return this.store.getMessage(id);
  }

  /**
   * Get the current session ID.
   */
  getSessionId(): string | null {
    return this.store.getSessionId();
  }

  /**
   * Get messages filtered by role.
   */
  getMessagesByRole(
    role: MessageRole.User | MessageRole.Assistant | MessageRole.Tool
  ): FactoryDroidMessage[] {
    return this.store.getMessagesByRole(role);
  }

  /**
   * Get the last message in the session.
   */
  getLastMessage(): FactoryDroidMessage | undefined {
    return this.store.getLastMessage();
  }

  /**
   * Check if a message is currently streaming.
   */
  isMessageStreaming(messageId: string): boolean {
    return this.streamingMessageIds.has(messageId);
  }

  /**
   * Get all messages currently streaming.
   */
  getStreamingMessageIds(): string[] {
    return Array.from(this.streamingMessageIds);
  }

  getStore(): SessionStore {
    return this.store;
  }

  /**
   * Get MCP servers from the store
   */
  getMcpServers(): McpServerStatusInfo[] {
    return this.store.getMcpServers();
  }

  /**
   * Get MCP status from the store
   */
  getMcpStatus(): McpStatus {
    return this.store.getMcpStatus();
  }

  /**
   * Flush hook display state to subscribers immediately.
   *
   * Hook lifecycle events (`HOOK_EXECUTION_STARTED` / `HOOK_EXECUTION_COMPLETED`)
   * change tool-row visuals in the interactive TUI (spinners, "executing n
   * of m", badges). Never throttle these updates — the row the user is
   * looking at needs to reflect the real status at all times, even when
   * other hooks in the same batch are still executing.
   */
  private notifyHookDisplayUpdate(): void {
    this.store.flushNotify(SessionStateEvent.MessageThreadUpdated);
  }

  /**
   * Handle incoming notifications from the daemon.
   * This is the main entry point for processing all notification types.
   * Manages state updates for the session based on notifications.
   *
   * @param params - The notification parameters including sessionId and notification data
   */
  handleNotification(
    params: DaemonSessionNotificationParams,
    options?: { preserveWorkingStateOnInactive?: boolean }
  ): void {
    const { notification } = params;

    const isStreamingDelta =
      notification.type === SessionNotificationType.ASSISTANT_TEXT_DELTA ||
      notification.type === SessionNotificationType.THINKING_TEXT_DELTA;

    // Clear the optimistic submit bubble when the daemon's CREATE_MESSAGE
    // echoes the same `clientTurnId` we issued for this turn (passed as
    // `externalRequestId` on `addUserMessage`). Exact id match keeps the
    // multi-submit case safe: a stale notification for an older turn can't
    // dismiss a newer optimistic, and a brand-new turn's CREATE_MESSAGE
    // can't clobber a still-pending one for a different turn.
    const isBlockComplete =
      notification.type === SessionNotificationType.ASSISTANT_TEXT_COMPLETE ||
      notification.type === SessionNotificationType.THINKING_TEXT_COMPLETE;
    const isMessageRetraction =
      notification.type === SessionNotificationType.ASSISTANT_MESSAGE_RETRACTED;

    // When transitioning from streaming text/thinking deltas to a different
    // event type, flush any pending throttled notification immediately so
    // that the full accumulated content is visible to subscribers before
    // the discrete event is processed (ensures correct Static content).
    // Skip this heuristic flush when the next event is a *_COMPLETE
    // notification — the complete handler will flush with isStreaming: false
    // set, giving subscribers a single atomic update instead of two renders.
    if (
      this.lastNotificationWasStreamingDelta &&
      !isStreamingDelta &&
      !isBlockComplete &&
      !isMessageRetraction
    ) {
      logInfo('[Daemon] Heuristic flush: streaming delta → discrete event', {
        sessionId: params.sessionId,
        type: notification.type,
      });
      this.store.flushStreamingChanges();
      this.store.flushNotify(SessionStateEvent.MessageThreadUpdated);
    }

    // Clear any in-progress LLM retry status once the agent shows progress or
    // terminally fails. A fresh LLM_RETRY overwrites it (handled in its case);
    // passive notifications that can fire mid-backoff (title/mcp/heartbeat) are
    // intentionally excluded so the status survives until the next attempt.
    // A rename notice is a message too, but a person wrote it, not the agent.
    const isSessionRenameNotice =
      notification.type === SessionNotificationType.CREATE_MESSAGE &&
      notification.message.sessionRename !== undefined;
    if (
      LLM_RETRY_CLEARING_NOTIFICATION_TYPES.has(notification.type) &&
      !isSessionRenameNotice
    ) {
      this.store.clearLlmRetryStatus();
    }

    switch (notification.type) {
      case SessionNotificationType.CREATE_MESSAGE: {
        let movedPromptAnswer = false;
        // If there's a pending assistant message and this CREATE_MESSAGE is
        // the authoritative assistant message, replace the pending one.
        // CREATE_MESSAGE content ordering is always authoritative.
        if (
          this.pendingAssistantMessageId &&
          notification.message.role === MessageRole.Assistant
        ) {
          const pendingId = this.pendingAssistantMessageId;
          this.pendingAssistantMessageId = null;

          // Capture the pending message's parentId before removing it.
          // If the authoritative message omits parentId, we use this as
          // the fallback to avoid a cycle: after re-parenting tool results
          // to the real assistant ID, the conversation fallback could return
          // one of those tool results, making the assistant a child of its
          // own tool result.
          const pending = this.store.getMessage(pendingId);
          const pendingParentId = pending?.parentId;

          // Re-parent any messages (e.g. tool results) that reference the
          // pending message so they point to the real assistant message ID
          const allMessages = this.store.getMessages();
          for (const msg of allMessages) {
            if (msg.parentId === pendingId) {
              this.store.updateMessage(msg.id, {
                parentId: notification.message.id,
              });
            }
          }

          // Remove the pending message from the store
          this.store.removeMessage(pendingId);
          // A prompt answered while the pending message was the last one
          // shown is placed by the message that replaces it. A pending
          // message a load dropped has no replacement to place it by.
          if (pending && this.lastPromptAnswer?.afterMessageId === pendingId) {
            this.lastPromptAnswer = {
              ...this.lastPromptAnswer,
              afterMessageId: notification.message.id,
            };
            movedPromptAnswer = true;
          }

          // Inject the pending's parentId if the authoritative message
          // doesn't specify one, preventing the conversation fallback in
          // upsertMessage() from picking a re-parented tool message.
          notification.message = {
            ...notification.message,
            content: keepScriptOracles(
              notification.message.content,
              pending?.content
            ),
            ...(!notification.message.parentId &&
              pendingParentId && { parentId: pendingParentId }),
          };
        }

        if (notification.requestId) {
          // Static render consumers must not observe both placeholder and
          // authoritative rows.
          //
          // The request id marks the request's own prompt. A notice about a
          // request never carries one: retiring the id for it would make the
          // hand-back that follows restore nothing.
          this.queue.markRequestIdProcessed(notification.requestId);
          this.queue.clearQueuedMessage(notification.requestId);
          this.rememberConfirmedLeadingMessage(
            notification.requestId,
            notification.message.id
          );
          this.confirmOptimisticExchangeMessage(
            notification.requestId,
            notification.message.id
          );
        }

        this.upsertMessage(notification.message);
        if (movedPromptAnswer) {
          this.store.notify(SessionStateEvent.PromptAnswered);
        }
        break;
      }

      case SessionNotificationType.TOOL_RESULT: {
        this.store.setToolExecutionPhase(
          notification.toolUseId,
          settleToolExecutionLifecyclePhase(
            this.store.getToolExecutionPhase(notification.toolUseId)
          ),
          { notify: false }
        );
        // Transform the notification to match the expected ToolResultBlock type
        const toolResult: ToolResultBlock = {
          type: MessageContentBlockType.ToolResult,
          toolUseId: notification.toolUseId,
          content: notification.content,
          isError: notification.isError,
          ...(notification.respondedBy && {
            respondedBy: notification.respondedBy,
          }),
          ...(notification.modelOnly && { modelOnly: true }),
        };
        this.handleToolResultNotification(notification.messageId, toolResult);
        this.store.markToolCompleted(notification.toolUseId);
        break;
      }

      case SessionNotificationType.ERROR: {
        // A hook stop's message is its author's reason, never a user abort.
        const isHookStop = notification.error?.name === 'HookStopError';
        // Check if this is an abort error from user interruption
        if (!isHookStop && isUserAbort(notification.error)) {
          // Log abort errors as info instead of exception
          logInfo('[Daemon] Execution aborted by user', {
            sessionId: params.sessionId,
            message: notification.message,
          });
        } else if (
          // The client that observed a process exit already logged it with
          // its exit code and signal.
          notification.errorType !== DroidErrorType.PROCESS_EXIT_ERROR
        ) {
          logError('[Daemon] Session error notification', {
            sessionId: params.sessionId,
            type: notification.errorType,
            errorName: notification.error?.name,
            ...(!isHookStop && { message: notification.message }),
          });
        }
        this.stopStreaming();
        break;
      }

      case DaemonSpecificNotificationType.SESSION_INACTIVITY: {
        logInfo('[Daemon] Session became inactive', {
          sessionId: params.sessionId,
          message: notification.message,
          timestamp: notification.timestamp,
          timeout: notification.timeoutSeconds,
        });
        // Inactivity cleanup closes the worker after this notice, and the
        // worker kills its background processes as it exits, and its queue
        // and doc requests go with it.
        this.store.setBackgroundProcesses(null);
        this.store.setQueueSnapshot(null);
        this.store.setAttentionRequests([]);
        this.setLoadState(SessionLoadState.NotLoaded, {
          preserveWorkingState:
            options?.preserveWorkingStateOnInactive === true,
        });
        break;
      }

      case DaemonSpecificNotificationType.SESSION_PROCESS_EXITED: {
        logInfo('[Daemon] Session process exited', {
          sessionId: params.sessionId,
          message: notification.message,
          timestamp: notification.timestamp,
        });
        // A worker process kills its background processes as it exits. An
        // in-process host leaves them running; the next load reports them,
        // and the queue and doc requests too.
        this.store.setBackgroundProcesses(null);
        this.store.setQueueSnapshot(null);
        this.store.setAttentionRequests([]);
        // A hook still running when its host died never reports an outcome.
        for (const execution of this.store.getHookExecutions()) {
          if (execution.hookStatus === 'executing') {
            this.store.updateHookExecution(execution.hookId, {
              hookStatus: 'error',
            });
          }
        }
        this.setLoadState(SessionLoadState.NotLoaded, {
          preserveWorkingState:
            options?.preserveWorkingStateOnInactive === true,
        });
        break;
      }

      case DaemonSpecificNotificationType.SESSION_CLOSED: {
        logInfo('[Daemon] Session closed', {
          sessionId: params.sessionId,
          timestamp: notification.timestamp,
        });
        this.setLoadState(SessionLoadState.NotLoaded);
        break;
      }

      case DaemonSpecificNotificationType.SESSION_UNSUBSCRIBED: {
        logInfo('[Daemon] Session was unsubscribed', {
          sessionId: params.sessionId,
          message: notification.message,
        });
        this.setLoadState(SessionLoadState.NotLoaded);
        break;
      }

      case SessionNotificationType.CHILD_SESSION_AVAILABLE:
      case SessionNotificationType.CHILD_SESSION_SETTLED:
        break;

      case DaemonTerminalEvent.DATA:
        this.terminals.writeTerminalData(
          notification.terminalId,
          notification.data
        );
        break;

      case DaemonTerminalEvent.EXIT: {
        logInfo('[Daemon] Terminal exited:', {
          terminalId: notification.terminalId,
          exitCode: notification.exitCode,
          signal: notification.signal,
        });
        break;
      }

      case SessionNotificationType.DROID_WORKING_STATE_CHANGED: {
        const newState = decodeWorkingState(
          notification.newState,
          notification.activity
        );
        const previousState = this.droidWorkingState;

        this.workingStateRevision += 1;
        this.applyDroidWorkingState(newState, notification.activity);

        logInfo('[Daemon] Droid working state changed', {
          sessionId: params.sessionId,
          previousState,
          value: newState,
          state: this.droidWorkingState,
        });
        break;
      }

      case SessionNotificationType.SESSION_COMPACTED: {
        // Null is authoritative: the agent reports it when the previous
        // compaction's anchor no longer resolves, and a stale boundary must
        // not outlive the anchor that produced it. An older worker omits the
        // field, which reads as null too.
        this.store.setUiRenderCutoff(
          notification.hiddenThroughMessageId ?? null
        );
        break;
      }

      case SessionNotificationType.PERMISSION_RESOLVED: {
        logInfo('[Daemon] Permission resolved in session state', {
          sessionId: params.sessionId,
          value: notification.selectedOption,
        });
        break;
      }

      case SessionNotificationType.SETTINGS_UPDATED: {
        const settings = this.absorbDaemonSettings(notification);
        // Like spec fields: present = active slot is routed, absent = not
        // routed, so clear.
        this.store.setRoutedModelId(settings.routedModelId ?? null);
        this.store.setRoutedReasoningEffort(
          settings.routedReasoningEffort ?? null
        );
        this.applySettingsFields(settingsFieldsFromNotification(settings));
        // Every notification carries fusion while the session can use it, so
        // absent means Fusion is unavailable.
        this.store.setFusion(settings.fusion);
        if (settings.artifacts !== undefined) {
          this.store.setArtifacts(settings.artifacts);
        }
        if (settings.migrationActive !== undefined) {
          this.store.setMigrationActive(
            settings.migrationActive,
            settings.migrationDirectory
          );
        }
        if (settings.sharedFolderPath !== undefined) {
          this.store.setSharedFolderPath(settings.sharedFolderPath);
        }
        if (settings.hasPendingStandardRestore !== undefined) {
          this.store.setHasPendingStandardRestore(
            settings.hasPendingStandardRestore
          );
        }
        if (settings.availableModels !== undefined) {
          this.store.setAvailableModels(settings.availableModels);
        }

        // Each setter above calls notify(), but the throttle coalesces them.
        // An extra notify() is harmless (just sets pendingNotify) and ensures
        // the trailing-edge flush includes the full batch of settings.
        this.store.notify(SessionStateEvent.SettingsUpdated);

        logInfo(
          '[Daemon] Settings updated',
          settingsUpdateLogMetadata(params.sessionId, settings)
        );
        break;
      }

      case SessionNotificationType.SESSION_TITLE_UPDATED: {
        const { title, updateType } = notification;

        this.store.setTitle(title, updateType ?? null);
        logInfo('[Daemon] Session title updated', {
          sessionId: params.sessionId,
        });
        break;
      }

      case SessionNotificationType.MCP_STATUS_CHANGED: {
        // Store MCP servers in session state for quick UI access on session switch
        this.store.setMcpServers(notification.servers);
        const status = deriveMcpStatusFromSummary(notification.summary);
        this.store.setMcpStatus(status);

        logInfo('[Daemon] MCP status changed', {
          count: notification.summary.connected,
          totalCount: notification.summary.total,
          state: status,
        });
        break;
      }

      case SessionNotificationType.ASSISTANT_TEXT_DELTA: {
        // Transition from Thinking → Streaming when text starts arriving
        if (this.droidWorkingState === DroidWorkingState.Thinking) {
          logInfo(
            '[Daemon] Working state transition: Thinking → Streaming (text delta arrived)',
            {
              sessionId: params.sessionId,
              messageId: notification.messageId,
              count: this.store.getMessage(notification.messageId)?.content
                .length,
            }
          );
          this.updateDroidWorkingState(
            DroidWorkingState.StreamingAssistantMessage
          );
          this.store.flushNotify(SessionStateEvent.WorkingStateChanged);
        }
        this.handleStreamingTextDelta(
          notification.messageId,
          notification.blockIndex,
          notification.textDelta
        );
        this.store.notifyStreamingChange();
        break;
      }

      case SessionNotificationType.THINKING_TEXT_DELTA: {
        // Transition to Thinking when thinking deltas arrive
        if (
          this.droidWorkingState === DroidWorkingState.StreamingAssistantMessage
        ) {
          logInfo(
            '[Daemon] Working state transition: Streaming → Thinking (thinking delta arrived)',
            {
              sessionId: params.sessionId,
              messageId: notification.messageId,
              count: this.store.getMessage(notification.messageId)?.content
                .length,
            }
          );
          this.updateDroidWorkingState(DroidWorkingState.Thinking);
          this.store.flushNotify(SessionStateEvent.WorkingStateChanged);
        }
        this.handleStreamingThinkingDelta(
          notification.messageId,
          notification.blockIndex,
          notification.textDelta
        );
        this.store.notifyStreamingChange();
        break;
      }

      case SessionNotificationType.ASSISTANT_MESSAGE_RETRACTED: {
        const pendingMessageId = this.pendingAssistantMessageId;
        const messageIds = new Set([notification.messageId]);
        if (pendingMessageId) {
          messageIds.add(pendingMessageId);
          this.pendingAssistantMessageId = null;
        }
        const hadRetractedMessage = [...messageIds].some(
          (messageId) => this.store.getMessage(messageId) !== undefined
        );
        // A prompt answered while a retracted message was the last one shown
        // is placed by the message shown before it.
        const promptAnswer = this.lastPromptAnswer;
        const shown = this.getDisplayMessages();
        // -1 when a load already dropped the message: nothing shown is known
        // to precede the decision, so it keeps its place.
        const anchorIndex =
          promptAnswer && messageIds.has(promptAnswer.afterMessageId)
            ? shown.findIndex(({ id }) => id === promptAnswer.afterMessageId)
            : -1;
        const shownBefore =
          anchorIndex === -1
            ? undefined
            : shown
                .slice(0, anchorIndex)
                .filter(({ id }) => !messageIds.has(id))
                .at(-1);
        for (const messageId of messageIds) {
          this.store.removeMessage(messageId);
        }
        if (promptAnswer && shownBefore) {
          this.lastPromptAnswer = {
            ...promptAnswer,
            afterMessageId: shownBefore.id,
          };
          this.store.notify(SessionStateEvent.PromptAnswered);
        }
        // A retry reuses the message id, so stale stream-index mappings would
        // append its text or notes to the wrong block.
        for (const messageId of messageIds) {
          this.streamingBlockContentIndices.delete(messageId);
        }
        if (!hadRetractedMessage) break;
        this.store.flushStreamingChanges();
        this.store.flushNotify(SessionStateEvent.MessageThreadUpdated);
        break;
      }

      case SessionNotificationType.ASSISTANT_TEXT_COMPLETE: {
        logInfo('[Daemon] Text block complete', {
          sessionId: params.sessionId,
          messageId: notification.messageId,
          index: notification.blockIndex,
        });
        this.handleTextBlockComplete(
          notification.messageId,
          notification.blockIndex,
          { silent: true }
        );
        this.store.flushStreamingChanges();
        this.store.flushNotify(SessionStateEvent.MessageThreadUpdated);
        break;
      }

      case SessionNotificationType.THINKING_TEXT_COMPLETE: {
        logInfo('[Daemon] Thinking block complete', {
          sessionId: params.sessionId,
          messageId: notification.messageId,
          index: notification.blockIndex,
        });
        this.handleThinkingBlockComplete(
          notification.messageId,
          notification.blockIndex,
          notification.durationMs,
          { silent: true }
        );
        this.store.flushStreamingChanges();
        this.store.flushNotify(SessionStateEvent.MessageThreadUpdated);
        break;
      }

      case SessionNotificationType.AGENT_TURN_COMPLETED: {
        // Turn completion precedes the terminal Idle frame, and subscribers
        // may append receipts between the two.
        this.completeStreamingContentBlocks();
        break;
      }

      // Mission notifications - handled by FactoryDaemonClient, not SessionStateManager
      case SessionNotificationType.MISSION_STATE_CHANGED:
      case SessionNotificationType.MISSION_FEATURES_CHANGED:
      case SessionNotificationType.MISSION_PROGRESS_ENTRY:
      case SessionNotificationType.MISSION_HEARTBEAT:
      case SessionNotificationType.MISSION_WORKER_STARTED:
      case SessionNotificationType.MISSION_WORKER_COMPLETED:
      case SessionNotificationType.SESSION_TOKEN_USAGE_CHANGED:
        // Mission state is managed separately, not in session state
        break;

      case SessionNotificationType.TOOL_PROGRESS_UPDATE:
        this.store.setToolExecutionPhase(
          notification.toolUseId,
          ToolExecutionLifecyclePhase.Executing,
          { notify: false }
        );
        this.store.addUpdate({
          toolUseId: notification.toolUseId,
          update: notification.update,
        });
        break;

      case SessionNotificationType.TOOL_CALL: {
        this.store.setToolExecutionPhase(
          notification.toolUse.id,
          ToolExecutionLifecyclePhase.StreamingInput,
          { notify: false }
        );
        const pendingOracle = this.pendingScriptOracles.get(
          notification.toolUse.id
        );
        this.pendingScriptOracles.delete(notification.toolUse.id);
        const toolUse: ToolUseBlock = {
          type: MessageContentBlockType.ToolUse,
          id: notification.toolUse.id,
          name: notification.toolUse.name,
          input: notification.toolUse.input,
          ...(pendingOracle ? { scriptOracle: pendingOracle } : {}),
        };

        // Clear stale pending reference (e.g. from a previous turn that errored)
        if (
          this.pendingAssistantMessageId &&
          !this.store.getMessage(this.pendingAssistantMessageId)
        ) {
          this.pendingAssistantMessageId = null;
        }

        if (this.pendingAssistantMessageId) {
          // Append to existing pending assistant message
          this.handleToolUseNotification(
            this.pendingAssistantMessageId,
            toolUse
          );
        } else {
          const lastMessage = this.store.getLastConversationMessage();

          if (lastMessage?.role === MessageRole.Assistant) {
            // Append to existing assistant message (e.g. from text streaming)
            this.handleToolUseNotification(lastMessage.id, toolUse);
          } else {
            // Check if this tool call already exists in a committed message
            // (CREATE_MESSAGE arrived before this TOOL_CALL - out of order)
            const messages = this.store.getMessages();
            const alreadyExists = messages.some(
              (msg) =>
                msg.role === MessageRole.Assistant &&
                msg.content.some(
                  (block) =>
                    block.type === MessageContentBlockType.ToolUse &&
                    block.id === toolUse.id
                )
            );

            if (!alreadyExists) {
              // Create a new pending assistant message
              const pendingId = `pending-assistant-${Date.now()}`;
              this.pendingAssistantMessageId = pendingId;
              const newMessage: FactoryDroidMessage = {
                id: pendingId,
                role: MessageRole.Assistant,
                content: [toolUse],
                parentId: lastMessage?.id,
                createdAt: Date.now(),
                updatedAt: Date.now(),
              };
              this.addMessage(newMessage);
            }
          }
        }
        break;
      }

      case SessionNotificationType.TOOL_EXECUTION_PHASE_CHANGED:
        this.store.setToolExecutionPhase(
          notification.toolUseId,
          notification.phase
        );
        break;

      case SessionNotificationType.SCRIPT_ORACLE_CHANGED:
        this.receiveScriptOracle(
          notification.scriptToolUseId,
          notification.oracle
        );
        break;

      case SessionNotificationType.MCP_AUTH_REQUIRED:
      case SessionNotificationType.MCP_AUTH_COMPLETED:
        // MCP OAuth auth URL notification - handled by FactoryDaemonClient event emission
        // No state changes needed in SessionStateManager
        break;

      case SessionNotificationType.HOOK_EXECUTION_STARTED: {
        this.store.addHookExecution(
          notification.hookId,
          {
            hookId: notification.hookId,
            hookEventName: notification.hookEventName,
            hookMatcher: notification.hookMatcher,
            hookCommands: notification.hookCommands,
            hookToolCallId: notification.hookToolCallId,
            hookParentId: notification.hookParentId,
            hookOrder: notification.hookOrder,
            hiddenFromUserViews: notification.hiddenFromUserViews,
            isParallelExecution: notification.isParallelExecution,
            parallelGroupId: notification.parallelGroupId,
            hookStatus: 'executing',
          },
          { notify: false }
        );
        this.notifyHookDisplayUpdate();
        break;
      }

      case SessionNotificationType.HOOK_EXECUTION_COMPLETED: {
        const didUpdate = this.store.updateHookExecution(
          notification.hookId,
          {
            hookStatus: notification.hookStatus,
            hookResults: notification.hookResults,
            hookPreventedAction: notification.hookPreventedAction,
          },
          { notify: false }
        );
        if (didUpdate) {
          this.notifyHookDisplayUpdate();
        }
        break;
      }

      case SessionNotificationType.QUEUED_MESSAGES_DISCARDED:
        for (const requestId of getHandedBackRequestIds(notification)) {
          this.handBackOptimisticMessage(requestId);
        }
        this.queue.handleQueuedMessagesDiscarded(notification);
        break;
      case SessionNotificationType.QUEUED_MESSAGE_HANDED_BACK:
        this.handBackOptimisticMessage(notification.requestId);
        this.queue.handBackDaemonQueuedMessage(notification.requestId);
        break;
      case SessionNotificationType.STRUCTURED_OUTPUT:
        break;

      case SessionNotificationType.TOOL_EXECUTION_HEARTBEAT:
        // Keep-alive for inactivity timers and subagent liveness.
        // No state changes required.
        break;
      case SessionNotificationType.SESSION_WORKING_DIRECTORY_CHANGED:
        // Store cwd is updated by DaemonSessionController.
        break;
      case SessionNotificationType.LOOP_STATE_CHANGED:
        // Deprecated legacy notification; durable cron events are authoritative.
        break;
      case SessionNotificationType.SPEC_HANDOFF_SESSION_CREATED:
        // Routed to the client as an event by DaemonSessionController.
        break;
      case SessionNotificationType.ASK_USER_RESOLVED:
        // The prompt store is cleared by DaemonSessionController.
        break;

      case SessionNotificationType.LLM_RETRY: {
        this.store.setLlmRetryStatus({
          attempt: notification.attempt,
          reason: notification.reason,
        });
        break;
      }

      case SessionNotificationType.BACKGROUND_PROCESSES_CHANGED: {
        const { type: _type, ...snapshot } = notification;
        this.store.setBackgroundProcesses(snapshot);
        break;
      }
      case SessionNotificationType.QUEUED_MESSAGES_CHANGED:
        this.queue.handleQueuedMessagesChanged(notification.messages);
        break;
      case SessionNotificationType.ATTENTION_REQUESTS_CHANGED:
        this.store.setAttentionRequests(notification.requests);
        break;
      case SessionNotificationType.USER_MESSAGE_SETTLED:
        // DaemonSessionController ends its turn's anticipated stream.
        this.queue.handleUserMessageSettled(notification.requestId);
        break;
      case SessionNotificationType.MESSAGE_REACTIONS_CHANGED:
        this.store.setMessageReactionsForMessage(
          notification.messageId,
          notification.reactions
        );
        break;
      default: {
        // This ensures exhaustive checking of all notification types
        const exhaustiveCheck: never = notification;
        logError('[Daemon] Unknown notification type:', {
          type: exhaustiveCheck,
        });
      }
    }

    this.lastNotificationWasStreamingDelta = isStreamingDelta;
  }

  // ============ Terminals (SessionTerminals) ============

  setActiveTerminalId(terminalId: string | null): void {
    this.terminals.setActiveTerminalId(terminalId);
  }

  getActiveTerminalId(): string | null {
    return this.terminals.getActiveTerminalId();
  }

  addTerminal(terminal: TerminalMetadata): void {
    this.terminals.addTerminal(terminal);
  }

  updateTerminalStatus(terminalId: string, status: TerminalStatus): void {
    this.terminals.updateTerminalStatus(terminalId, status);
  }

  /** See {@link SessionTerminals.updateTerminalExit}. */
  updateTerminalExit(exit: TerminalExit): void {
    this.terminals.updateTerminalExit(exit);
  }

  removeTerminal(terminalId: string): void {
    this.terminals.removeTerminal(terminalId);
  }

  getTerminal(terminalId: string): TerminalMetadata | undefined {
    return this.terminals.getTerminal(terminalId);
  }

  getTerminals(): Map<string, TerminalMetadata> {
    return this.terminals.getTerminals();
  }

  /** See {@link SessionStore.isRestoringTerminals}. */
  isRestoringTerminals(): boolean {
    return this.terminals.isRestoringTerminals();
  }

  setRestoringTerminals(restoring: boolean): void {
    this.terminals.setRestoringTerminals(restoring);
  }

  /** See {@link SessionTerminals.registerTerminal}. */
  registerTerminal(
    terminalId: string,
    writeHandler: (data: string) => void
  ): void {
    this.terminals.registerTerminal(terminalId, writeHandler);
  }

  /** See {@link SessionTerminals.unregisterTerminal}. */
  unregisterTerminal(terminalId: string): void {
    this.terminals.unregisterTerminal(terminalId);
  }

  /** See {@link SessionTerminals.storeTerminalState}. */
  storeTerminalState(terminalId: string, state: TerminalSerializedState): void {
    this.terminals.storeTerminalState(terminalId, state);
  }

  getTerminalSerializedState(
    terminalId: string
  ): TerminalSerializedState | undefined {
    return this.terminals.getTerminalSerializedState(terminalId);
  }

  getTerminalBufferedData(terminalId: string): string | undefined {
    return this.terminals.getTerminalBufferedData(terminalId);
  }

  /** See {@link SessionTerminals.clearTerminalBufferedData}. */
  clearTerminalBufferedData(terminalId: string): void {
    this.terminals.clearTerminalBufferedData(terminalId);
  }

  /** See {@link SessionTerminals.clearTerminalRestorationState}. */
  clearTerminalRestorationState(terminalId: string): void {
    this.terminals.clearTerminalRestorationState(terminalId);
  }

  private updateDroidWorkingState(newState: DroidWorkingState): void {
    // Going idle is no sign the turn ran: a turn that fails before it starts
    // goes idle on its error, and only its completion publishes that end.
    if (newState !== DroidWorkingState.Idle) {
      this.anticipatedTurnId = undefined;
    }
    if (this.droidWorkingState === newState) {
      return;
    }
    const previousState = this.droidWorkingState;
    this.droidWorkingState = newState;
    if (
      (previousState === DroidWorkingState.Authenticating
        ? DroidWorkingState.Thinking
        : previousState) !==
      (newState === DroidWorkingState.Authenticating
        ? DroidWorkingState.Thinking
        : newState)
    ) {
      this.droidWorkingStateChangedAtMs = Date.now();
    }
  }

  private transitionDroidWorkingState(
    newState: DroidWorkingState,
    options?: {
      silent?: boolean;
      /** Present for a worker report, which sets the idle refinement. */
      report?: { activity: WorkingStateActivity | undefined };
    }
  ): void {
    const previousState = this.droidWorkingState;
    const previousDisplayState = this.getDisplayState();
    const transition = () => {
      if (newState !== previousState && DROID_RUNNING_STATES.has(newState)) {
        // Entering a state that means agent work puts a turn in flight, so a
        // terminal reason from an earlier turn no longer describes the
        // session. A prompt left waiting after the turn is not new work. Nor
        // is a report or a reload of the state the session is already in: it
        // can follow the reason that state's own turn just published.
        this.store.clearAgentTurnCompletionReason();
        if (previousState === DroidWorkingState.Idle) {
          this.queue.forgetLegacyStop();
        }
      }

      switch (newState) {
        case DroidWorkingState.Idle:
        case DroidWorkingState.ExecutingTool:
        case DroidWorkingState.WaitingForToolConfirmation:
          // Tools and confirmation prompts only happen after assistant
          // streaming ends. Complete stale flags before publishing the state.
          this.completeStreamingContentBlocks({
            silent: options?.silent === true,
          });
          break;
        case DroidWorkingState.Thinking:
        case DroidWorkingState.Authenticating:
        case DroidWorkingState.StreamingAssistantMessage:
        case DroidWorkingState.CompactingConversation:
          break;
        default: {
          const exhaustiveCheck: never = newState;
          logError('[Daemon] Unknown droid working state:', {
            value: exhaustiveCheck,
          });
          return;
        }
      }
      this.updateDroidWorkingState(newState);
      if (options?.report) {
        this.recordReportedActivity(options.report.activity, { silent: true });
      }
    };

    if (options?.silent === true) {
      this.store.runWithStateEventsSuppressed(transition);
    } else {
      transition();
    }

    if (
      previousDisplayState !== this.getDisplayState() &&
      options?.silent !== true
    ) {
      this.store.flushNotify(SessionStateEvent.WorkingStateChanged);
    }
  }

  /**
   * Record the idle refinement a worker report carries, or drop it. This is
   * no working-state transition, so a block still streaming stays open. A
   * display state it changes is published, unless `silent` leaves that to a
   * caller that publishes the change itself.
   */
  private recordReportedActivity(
    activity: WorkingStateActivity | undefined,
    options?: { silent?: boolean }
  ): void {
    const previousDisplayState = this.getDisplayState();
    this.idleActivityRevision += 1;
    this.idleActivity =
      activity === DroidIdleActivity.AwaitingBackgroundWork
        ? activity
        : undefined;
    if (
      previousDisplayState !== this.getDisplayState() &&
      options?.silent !== true
    ) {
      this.store.flushNotify(SessionStateEvent.WorkingStateChanged);
    }
  }

  startStreaming(): void {
    this.transitionDroidWorkingState(
      DroidWorkingState.StreamingAssistantMessage
    );
  }

  stopStreaming(): void {
    this.transitionDroidWorkingState(DroidWorkingState.Idle);
  }

  /**
   * Stream for a turn the daemon accepted but has not reported on yet. The
   * stream is the client's guess until the worker speaks. A running state
   * replaces it, whether a frame or a load reports it. A turn that reports
   * no running state has the stream ended by the frame that names the turn:
   * the completion of a turn that failed before it started, or the receipt
   * of a request that ends with no turn, a resend of a finished turn or a
   * queued prompt deleted before it ran ({@link endAnticipatedStream}).
   */
  startStreamingForTurn(turnId: string): void {
    this.startStreaming();
    this.anticipatedTurnId = turnId;
  }

  /**
   * End the stream started for this turn, if it is still the client's guess.
   * Returns whether it was, for the caller to publish the end: an error, a
   * lost connection or a load may have stopped the stream without publishing
   * it.
   */
  endAnticipatedStream(turnId: string): boolean {
    if (this.anticipatedTurnId !== turnId) {
      return false;
    }
    this.anticipatedTurnId = undefined;
    this.stopStreaming();
    return true;
  }

  /**
   * Settle a turn that ended without this session's own stream saying so. It
   * counts as a live working-state change, so a load that captured an older
   * running snapshot cannot restore it. The idle refinement stays: a turn
   * ending says nothing about what the worker still owes.
   */
  settleIdle(): void {
    this.workingStateRevision += 1;
    if (this.droidWorkingState !== DroidWorkingState.Idle) {
      this.stopStreaming();
    }
  }

  /**
   * Settle a session that finished, on a terminal signal from outside its
   * own stream. It counts as a live working-state change like
   * {@link settleIdle}. A settled session owes nothing more, so the idle
   * refinement goes too, as the activity store's row does.
   */
  settleFinished(): void {
    this.workingStateRevision += 1;
    this.recordReportedActivity(undefined);
    if (this.droidWorkingState !== DroidWorkingState.Idle) {
      this.stopStreaming();
    }
  }

  setWaitingForConfirmation(): void {
    this.transitionDroidWorkingState(
      DroidWorkingState.WaitingForToolConfirmation
    );
  }

  setExecutingTool(): void {
    this.transitionDroidWorkingState(DroidWorkingState.ExecutingTool);
  }

  setCompacting(): void {
    this.transitionDroidWorkingState(DroidWorkingState.CompactingConversation);
  }

  setThinking(): void {
    this.transitionDroidWorkingState(DroidWorkingState.Thinking);
  }

  /**
   * Apply a reported working state and notify subscribers when the display
   * state changes.
   */
  applyDroidWorkingState(
    newState: DroidWorkingState,
    activity?: WorkingStateActivity
  ): void {
    this.transitionDroidWorkingState(newState, { report: { activity } });
  }

  /**
   * Put the session where a load's answer says its worker is. A load says
   * where the worker is, not that it just got there: the state already shown
   * is no transition, so a block still streaming stays open, and only the
   * idle refinement follows the answer.
   *
   * `hydrate` is the answer's first application, before message publication:
   * it is silent, so subscribers see no intermediate transcript/state pair,
   * and a running state replaces a stream the client anticipated, also when
   * it equals the state shown. A rest does not: the frame that names the
   * turn still publishes the stream's end. The controller publishes a rest
   * that changed what the session shows right after the hydrate, when only
   * turns ended since the load began, or else at the load's last stage.
   *
   * The load's later application publishes, and on the state already shown
   * it leaves a stream anticipated since the hydrate to the frame that names
   * its turn.
   */
  applyLoadedWorkingState(
    workingState: DroidWorkingState,
    activity: WorkingStateActivity | undefined,
    options?: { hydrate?: boolean }
  ): void {
    const hydrate = options?.hydrate === true;
    if (workingState !== this.droidWorkingState) {
      this.transitionDroidWorkingState(workingState, {
        silent: hydrate,
        report: { activity },
      });
      return;
    }
    if (hydrate && workingState !== DroidWorkingState.Idle) {
      this.anticipatedTurnId = undefined;
    }
    this.recordReportedActivity(activity, { silent: hydrate });
  }

  // ============ Queue (SessionQueue) ============

  /** See {@link SessionQueue.queueUserMessage}. */
  queueUserMessage(
    requestId: string,
    content: ContentBlock[],
    kind?: QueuedUserMessageKind,
    createdAt?: number
  ): void {
    this.queue.queueUserMessage(requestId, content, kind, createdAt);
  }

  queueUserMessages(messages: QueuedUserMessageState[]): void {
    this.queue.queueUserMessages(messages);
  }

  replaceDaemonQueuedMessages(messages: QueuedUserMessageState[]): void {
    this.queue.replaceDaemonQueuedMessages(messages);
  }

  /** See {@link SessionQueue.markRequestIdProcessed}. */
  markRequestIdProcessed(requestId: string): void {
    this.queue.markRequestIdProcessed(requestId);
  }

  /** See {@link SessionQueue.claimHandedBackRequest}. */
  claimHandedBackRequest(requestId: string): boolean {
    return this.queue.claimHandedBackRequest(requestId);
  }

  clearQueuedMessage(requestId: string): void {
    this.queue.clearQueuedMessage(requestId);
  }

  /** See {@link SessionQueue.markDaemonQueuedMessagesTransportInterrupted}. */
  markDaemonQueuedMessagesTransportInterrupted(): void {
    this.queue.markDaemonQueuedMessagesTransportInterrupted();
  }

  isQueuedMessageTransportInterrupted(requestId: string): boolean {
    return this.queue.isQueuedMessageTransportInterrupted(requestId);
  }

  getTransportInterruptedQueuedRequestIds(): ReadonlySet<string> {
    return this.queue.getTransportInterruptedQueuedRequestIds();
  }

  getQueuedMessages(): QueuedUserMessageState[] {
    return this.queue.getQueuedMessages();
  }

  getQueuedMessage(requestId: string): QueuedUserMessageState | null {
    return this.queue.getQueuedMessage(requestId);
  }

  dequeueQueuedMessage(
    kind?: QueuedUserMessageKind
  ): QueuedUserMessageState | null {
    return this.queue.dequeueQueuedMessage(kind);
  }

  dequeueQueuedMessages(
    kind?: QueuedUserMessageKind
  ): QueuedUserMessageState[] {
    return this.queue.dequeueQueuedMessages(kind);
  }

  restoreQueuedMessageToFront(message: QueuedUserMessageState): void {
    this.queue.restoreQueuedMessageToFront(message);
  }

  restoreQueuedMessagesToFront(messages: QueuedUserMessageState[]): void {
    this.queue.restoreQueuedMessagesToFront(messages);
  }

  clearQueuedMessages(
    kind?: QueuedUserMessageKind | QueuedUserMessageKind[]
  ): void {
    this.queue.clearQueuedMessages(kind);
  }

  /** See {@link SessionQueue.resolveDiscardedQueuedMessages}. */
  resolveDiscardedQueuedMessages(
    notification: QueuedMessagesHandBackNotice
  ): DiscardedQueuedMessage[] {
    return this.queue.resolveDiscardedQueuedMessages(notification);
  }

  /** See {@link SessionQueue.pauseDaemonQueuedMessagesAfterEsc}. */
  pauseDaemonQueuedMessagesAfterEsc(options?: PauseAfterEscOptions): void {
    this.queue.pauseDaemonQueuedMessagesAfterEsc(options);
  }

  /** See {@link SessionQueue.pausePendingConnectionMessages}. */
  pausePendingConnectionMessages(): void {
    this.queue.pausePendingConnectionMessages();
  }

  clearQueue(): void {
    this.queue.clearQueue();
  }

  /** Withdraws an idle submit the daemon handed back; see `restoreHandedBackSubmit`. */
  private handBackOptimisticMessage(requestId: string): void {
    const message = this.optimisticMessages.get(requestId)?.messages[0];
    this.removeOptimisticMessage(requestId);
    if (message) {
      this.queue.restoreHandedBackSubmit(requestId, message);
    }
  }

  private mergeOptimisticMessages(
    realMessages: FactoryDroidMessage[]
  ): FactoryDroidMessage[] {
    if (this.optimisticMessages.size === 0) return realMessages;
    // Map insertion order is arrival order; wall-clock time never orders rows.
    const entries = Array.from(this.optimisticMessages.values());
    const historicalSystemMessages = entries
      .filter(
        (entry) =>
          entry.messages[0]?.role === MessageRole.System &&
          entry.leadingOrder === undefined
      )
      .flatMap((entry) => entry.messages);
    // Leading entries are session-launch preamble (the steps a daemon runs
    // before it can answer), so they belong above the transcript rather than
    // among the pending turns. Their order is the explicit `leadingOrder`,
    // not a timestamp: a card can be staged before the session exists or
    // created later from a daemon progress report, and both must land in the
    // same place the daemon records them in.
    const leadingMessages = entries
      .filter((entry) => entry.leadingOrder !== undefined)
      .sort((a, b) => (a.leadingOrder ?? 0) - (b.leadingOrder ?? 0))
      .flatMap((entry) => entry.messages);
    const pendingMessages = entries
      .filter(
        (entry) =>
          entry.messages[0]?.role !== MessageRole.System &&
          entry.leadingOrder === undefined
      )
      .flatMap((entry) => entry.messages);
    // A launch records its steps one at a time, so mid-launch some cards are
    // already real messages while the rest are still leading entries. Placing
    // the leading ones after the records they follow keeps every card in the
    // position it settled in; putting them ahead of the whole transcript would
    // make each card jump above its recorded siblings until the last record
    // lands.
    const leadingInsertIndex =
      leadingMessages.length === 0
        ? 0
        : this.findLeadingInsertIndex(realMessages);
    return [
      ...historicalSystemMessages,
      ...realMessages.slice(0, leadingInsertIndex),
      ...leadingMessages,
      ...realMessages.slice(leadingInsertIndex),
      ...pendingMessages,
    ];
  }

  /**
   * Where the leading optimistic cards render: after the last real message
   * that is one of their recorded siblings, or ahead of the transcript when
   * none has been recorded yet.
   */
  private findLeadingInsertIndex(realMessages: FactoryDroidMessage[]): number {
    if (this.confirmedLeadingMessageIds.size === 0) {
      return 0;
    }
    let insertIndex = 0;
    realMessages.forEach((message, index) => {
      if (this.confirmedLeadingMessageIds.has(message.id)) {
        insertIndex = index + 1;
      }
    });
    return insertIndex;
  }

  /**
   * Note that `messageId` is the recorded form of a leading optimistic card,
   * so `findLeadingInsertIndex` can keep the cards that have not been recorded
   * yet below it. Ignores request ids that never staged a leading card.
   */
  private rememberConfirmedLeadingMessage(
    requestId: string,
    messageId: string
  ): void {
    if (this.optimisticMessages.get(requestId)?.leadingOrder === undefined) {
      return;
    }
    this.confirmedLeadingMessageIds.add(messageId);
  }

  /**
   * Get messages filtered for UI display, including optimistic messages that
   * are pending server confirmation.
   *
   * Every call returns a new array, while an unchanged message keeps its
   * object identity. Store-mode readers re-read on any store version,
   * including tool-progress and hook updates that change no message, and the
   * new array is what wakes consumers deriving rows from it, so never cache
   * the array by messages version.
   */
  getDisplayMessages(): FactoryDroidMessage[] {
    const sorted = this.getDisplayMessagesBeforeLimit();

    // Progressive loading: show only the last N messages during initial render
    if (this.renderLimit !== null && sorted.length > this.renderLimit) {
      return sorted.slice(-this.renderLimit);
    }

    return sorted;
  }

  /**
   * The rows the render limit counts: stored and optimistic rows, without the
   * stored rows up to and including the anchor the cutoff hides through.
   */
  private getDisplayMessagesBeforeLimit(): FactoryDroidMessage[] {
    const stored = this.store.getMessages();
    const messages = this.mergeOptimisticMessages(filterMessagesForUI(stored));
    const anchorMessageId = this.store.getHiddenThroughMessageId();
    if (anchorMessageId === null) {
      return messages;
    }
    const hiddenIds = new Set<string>();
    for (const message of stored) {
      hiddenIds.add(message.id);
      if (message.id === anchorMessageId) break;
    }
    return messages.filter((message) => !hiddenIds.has(message.id));
  }

  /**
   * Add an optimistic message that will be shown until confirmed by server.
   *
   * `leadingOrder` renders the message above the transcript instead of among
   * the pending turns, at the position that number gives it among the other
   * leading messages. Session-launch steps use it so their cards sit where
   * the daemon records the real ones: ahead of the first user message.
   */
  addOptimisticMessage(
    requestId: string,
    message: FactoryDroidMessage,
    options?: { leadingOrder?: number }
  ): void {
    this.addOptimisticMessages(requestId, [message], options);
  }

  /**
   * Replaces an optimistic exchange atomically so a tool result can settle
   * its staged tool use without briefly removing or separating the pair.
   */
  addOptimisticMessages(
    requestId: string,
    messages: FactoryDroidMessage[],
    options?: { leadingOrder?: number }
  ): void {
    if (messages.length === 0) {
      return;
    }
    this.optimisticMessages.set(requestId, {
      messages,
      ...(options?.leadingOrder !== undefined
        ? { leadingOrder: options.leadingOrder }
        : {}),
    });
    this.store.notifyMessagesChanged();
  }

  /**
   * Inspect a single optimistic message by requestId. Used by the
   * post-load reconciliation pass in `MultiSessionStateManager` to
   * match optimistic submits against the daemon-persisted user
   * messages and confirm them when the originating CREATE_MESSAGE
   * notification was lost.
   */
  getOptimisticMessage(requestId: string): FactoryDroidMessage | undefined {
    return this.optimisticMessages.get(requestId)?.messages[0];
  }

  /** Keeps the unconfirmed half of a staged exchange until it arrives. */
  private confirmOptimisticExchangeMessage(
    requestId: string,
    messageId: string
  ): void {
    const entry = this.optimisticMessages.get(requestId);
    if (!entry) {
      return;
    }
    const containsConfirmedMessage = entry.messages.some(
      (message) => message.id === messageId
    );
    const remainingMessages = entry.messages.filter(
      (message) => message.id !== messageId
    );
    if (containsConfirmedMessage && remainingMessages.length > 0) {
      this.optimisticMessages.set(requestId, {
        ...entry,
        messages: remainingMessages,
      });
      return;
    }
    this.optimisticMessages.delete(requestId);
  }

  /**
   * Drops an optimistic message the thread now holds for real. The message
   * is still shown, so unlike a withdrawal this is not reported.
   */
  confirmOptimisticMessage(requestId: string): void {
    if (this.optimisticMessages.delete(requestId)) {
      this.store.notifyMessagesChanged();
    }
  }

  /**
   * Withdraws an optimistic message that will not be confirmed: a send that
   * failed or was cancelled, a prompt the daemon handed back.
   */
  removeOptimisticMessage(requestId: string): void {
    if (this.optimisticMessages.delete(requestId)) {
      this.notifyOptimisticMessageWithdrawn();
    }
  }

  /**
   * Reports that an optimistic message left without being confirmed, after
   * the thread update so a listener reads the thread without it. A client
   * that prints messages where it cannot take them back redraws on this
   * alone, so it is not folded into the thread update.
   */
  private notifyOptimisticMessageWithdrawn(): void {
    this.store.notifyMessagesChanged();
    this.store.notify(SessionStateEvent.OptimisticMessageWithdrawn);
  }

  /** Shows a settings command's values now; the daemon's answer carries `requestId`. */
  beginLocalSettingsUpdate(
    requestId: string,
    {
      tagPatch,
      ...fields
    }: SessionSettingsFields & { tagPatch?: SessionTagPatch }
  ): void {
    const stored = this.storeSettings;
    const commands: { [F in SessionSettingsField]?: SettingCommandValue } =
      tagPatch ? { ...fields, tags: tagPatch } : fields;
    const effective: SessionSettingsFields = {};
    for (const field of SESSION_SETTINGS_FIELDS) {
      const value = commands[field];
      if (value === undefined) continue;
      const pending = this.pendingSettings.get(field) ?? {
        daemonValue: stored[field],
        commands: [],
      };
      pending.commands.push({
        requestId,
        value,
        precedence: value,
        reportedAfterBegin: false,
      });
      this.pendingSettings.set(field, pending);
      Object.assign(effective, { [field]: effectiveSetting(field, pending) });
    }
    this.applySettingsFields(effective);
  }

  /**
   * The command's response is in. Its answer normally released it already.
   * One still pending that was accepted leaves the daemon holding its value
   * unless an untagged report said otherwise; one that failed just releases.
   * Returns the settings the store shows when settlement changed what it
   * shows or what the daemon holds, so a silent acceptance is published.
   */
  settleLocalSettingsUpdate(
    requestId: string,
    accepted: boolean
  ): SettingsUpdatedNotification['settings'] | undefined {
    const effective: SessionSettingsFields = {};
    let changed = false;
    for (const [field, pending] of this.pendingSettings) {
      const index = pending.commands.findIndex(
        (c) => c.requestId === requestId
      );
      const command = pending.commands[index];
      if (!command) continue;
      pending.commands.splice(index, 1);
      if (accepted) {
        supersedeOlderCommands(field, pending.commands, index, command.value);
        if (!command.reportedAfterBegin) {
          pending.daemonValue = overlaySetting(
            field,
            pending.daemonValue,
            command.value
          );
          changed = true;
        }
      }
      if (command.precedence !== undefined) changed = true;
      if (pending.commands.length === 0) this.pendingSettings.delete(field);
      Object.assign(effective, { [field]: effectiveSetting(field, pending) });
    }
    if (!changed) return undefined;
    this.applySettingsFields(effective);
    return this.settingsSnapshot;
  }

  /**
   * The notification as this client shows it: a field with pending commands
   * shows them overlaid on the daemon's value, and one they cleared is left
   * out, which the notification format reads as cleared.
   */
  reconcileDaemonSettings(
    notification: SettingsUpdatedNotification
  ): SettingsUpdatedNotification['settings'] {
    const settings: SettingsUpdatedNotification['settings'] = {
      ...notification.settings,
    };
    for (const [field, pending] of this.pendingSettings) {
      const value = effectiveSetting(field, pending);
      if (value === null) {
        delete settings[field];
      } else {
        Object.assign(settings, { [field]: value });
      }
    }
    return settings;
  }

  /**
   * The daemon's answer to a command releases that command. Every reported
   * field takes the report as the daemon's value; an untagged report also
   * marks the field's commands as reported after they began.
   */
  private absorbDaemonSettings(
    notification: SettingsUpdatedNotification
  ): SettingsUpdatedNotification['settings'] {
    const reported = settingsFieldsFromNotification(notification.settings);
    for (const [field, pending] of this.pendingSettings) {
      const answered = pending.commands.findIndex(
        (c) => c.requestId === notification.requestId
      );
      const command = pending.commands[answered];
      if (command) {
        pending.commands.splice(answered, 1);
        supersedeOlderCommands(
          field,
          pending.commands,
          answered,
          command.value
        );
      }
      const value = reported[field];
      if (value !== undefined) {
        pending.daemonValue = value;
        if (notification.requestId === undefined) {
          for (const remaining of pending.commands) {
            remaining.reportedAfterBegin = true;
          }
        }
      }
      if (pending.commands.length === 0) this.pendingSettings.delete(field);
    }
    return this.reconcileDaemonSettings(notification);
  }

  private get storeSettings(): Required<SessionSettingsFields> {
    return {
      modelId: this.store.getModelId(),
      reasoningEffort: this.store.getReasoningEffort(),
      interactionMode: this.store.getInteractionMode(),
      autonomyLevel: this.store.getAutonomyLevel(),
      specModeModelId: this.store.getSpecModeModelId(),
      specModeReasoningEffort: this.store.getSpecModeReasoningEffort(),
      missionSettings: this.store.getMissionSettings(),
      tags: this.store.getTags(),
      compactionThresholdCheckEnabled:
        this.store.getCompactionThresholdCheckEnabled(),
    };
  }

  /** The store's settings in SETTINGS_UPDATED shape: a cleared field is absent. */
  private get settingsSnapshot(): SettingsUpdatedNotification['settings'] {
    const stored = this.storeSettings;
    return {
      modelId: stored.modelId ?? undefined,
      reasoningEffort: reportedReasoningEffort(stored.reasoningEffort),
      routedModelId: this.store.getRoutedModelId() ?? undefined,
      routedReasoningEffort: this.store.getRoutedReasoningEffort() ?? undefined,
      interactionMode: stored.interactionMode ?? undefined,
      autonomyLevel: stored.autonomyLevel ?? undefined,
      specModeModelId: stored.specModeModelId ?? undefined,
      specModeReasoningEffort: reportedReasoningEffort(
        stored.specModeReasoningEffort
      ),
      missionSettings: stored.missionSettings ?? undefined,
      tags: stored.tags ?? undefined,
      compactionThresholdCheckEnabled:
        stored.compactionThresholdCheckEnabled ?? undefined,
    };
  }

  private applySettingsFields(settings: SessionSettingsFields): void {
    if (settings.modelId !== undefined) {
      this.store.setModelId(settings.modelId);
    }
    if (settings.reasoningEffort !== undefined) {
      this.store.setReasoningEffort(settings.reasoningEffort);
    }
    const { interactionMode, autonomyLevel } = settings;
    if (interactionMode === null || autonomyLevel === null) {
      // Only a daemon value recorded before the store was hydrated is null;
      // restoring it must not default the paired field.
      if (interactionMode !== undefined) {
        this.store.setInteractionMode(interactionMode);
      }
      if (autonomyLevel !== undefined) {
        this.store.setAutonomyLevel(autonomyLevel);
      }
    } else {
      this.applyInteractionSettings({ interactionMode, autonomyLevel });
    }
    if (settings.specModeModelId !== undefined) {
      this.store.setSpecModeModelId(settings.specModeModelId);
    }
    if (settings.specModeReasoningEffort !== undefined) {
      this.store.setSpecModeReasoningEffort(settings.specModeReasoningEffort);
    }
    if (settings.missionSettings !== undefined) {
      this.store.setMissionSettings(settings.missionSettings);
    }
    if (settings.tags !== undefined) {
      this.store.setTags(settings.tags);
    }
    if (settings.compactionThresholdCheckEnabled !== undefined) {
      this.store.setCompactionThresholdCheckEnabled(
        settings.compactionThresholdCheckEnabled
      );
    }
  }

  /**
   * Resolve and apply interaction settings (interactionMode, autonomyLevel)
   * to the session store.
   */
  applyInteractionSettings(settings: {
    interactionMode?: DroidInteractionMode;
    autonomyLevel?: AutonomyLevel;
  }): void {
    if (
      settings.interactionMode === undefined &&
      settings.autonomyLevel === undefined
    ) {
      return;
    }

    const nextInteractionSettings = resolveInteractionSettings({
      interactionMode: settings.interactionMode,
      autonomyLevel: settings.autonomyLevel,
      fallback: {
        interactionMode:
          this.store.getInteractionMode() ?? DroidInteractionMode.Auto,
        autonomyLevel: this.store.getAutonomyLevel() ?? AutonomyLevel.Off,
      },
    });

    this.store.setInteractionMode(nextInteractionSettings.interactionMode);
    this.store.setAutonomyLevel(nextInteractionSettings.autonomyLevel);
  }

  /**
   * Get current interaction mode
   */
  getInteractionMode(): DroidInteractionMode | null {
    return this.store.getInteractionMode();
  }

  /**
   * Get current autonomy level
   */
  getAutonomyLevel(): AutonomyLevel | null {
    return this.store.getAutonomyLevel();
  }

  /**
   * Get current model ID
   */
  getModelId(): string | null {
    return this.store.getModelId();
  }

  /**
   * Get current reasoning effort
   */
  getReasoningEffort(): string | null {
    return this.store.getReasoningEffort();
  }

  getRoutedModelId(): string | null {
    return this.store.getRoutedModelId();
  }

  getRoutedReasoningEffort(): ReasoningEffort | null {
    return this.store.getRoutedReasoningEffort();
  }

  /**
   * Get spec mode model ID
   */
  getSpecModeModelId(): string | null {
    return this.store.getSpecModeModelId();
  }

  /**
   * Get spec mode reasoning effort
   */
  getSpecModeReasoningEffort(): string | null {
    return this.store.getSpecModeReasoningEffort();
  }

  /** True while in Fusion, false when available, undefined when unavailable. */
  getFusion(): boolean | undefined {
    return this.store.getFusion();
  }

  /**
   * Get available models
   */
  getAvailableModels(): AvailableModelConfig[] | null {
    return this.store.getAvailableModels();
  }

  /**
   * Get the machine ID for this session
   */
  getMachineId(): string {
    return this.store.getMachineId();
  }

  /**
   * Set the machine ID for this session
   */
  setMachineId(machineId: string): void {
    this.store.setMachineId(machineId);
  }

  // ============ UI Render Cutoff ============

  setUiRenderCutoff(messageId: string | null): void {
    this.store.setUiRenderCutoff(messageId);
    if (messageId) {
      logInfo('[Daemon] UI render cutoff set', {
        cutoffMessageId: messageId,
      });
    }
  }

  /** Whether the cutoff hides history, which draws the hidden-history line. */
  hasHiddenHistory(): boolean {
    return this.store.getHiddenThroughMessageId() !== null;
  }

  /**
   * Double the render limit (or expand fully if doubling exceeds total count).
   * Returns true if there are still more messages to expand, false if fully
   * expanded. No-op unless progressive UI rendering is enabled.
   */
  expandUiMessages(): boolean {
    if (this.renderLimit === null) {
      return false;
    }
    const displayCount = this.getDisplayMessagesBeforeLimit().length;
    const nextLimit = this.renderLimit * 2;
    if (nextLimit >= displayCount) {
      this.renderLimit = null;
    } else {
      this.renderLimit = nextLimit;
    }
    // The set of rendered messages changed, so message snapshots keyed on
    // messagesVersion must invalidate, not just general store subscribers.
    this.store.notifyMessagesChanged();
    return this.renderLimit !== null;
  }

  private addMessage(
    message: FactoryDroidMessage,
    options?: { silent?: boolean }
  ): void {
    this.todos.applyTodoStateFromMessage(message);
    this.store.addMessage(message, options);
  }

  // ============ Conversation State Queries ============

  isConversationEmpty(): boolean {
    return (
      this.store.getMessageCount() === 0 && this.optimisticMessages.size === 0
    );
  }
}
