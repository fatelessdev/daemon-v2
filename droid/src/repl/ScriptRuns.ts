import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import {
  convertMessageEventToFactoryDroidMessage,
  ScriptFailureCategory,
  type ScriptFailure,
} from '@factory/common/session';
import {
  TOOL_EXECUTION_CANCELLED_BY_USER_RESULT_TEXT,
  TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT,
  TOOL_RESULT_ERROR_PREFIX,
} from '@factory/common/sessionV2';
import {
  REPL_OUTPUT_MAX_ITEMS,
  resolveWaitForScriptTarget,
} from '@factory/droid-core/tools/definitions/cli/script';
import {
  MODEL_RESULT_BUDGET_BYTES,
  MODEL_TEXT_BUDGET_BYTES,
} from '@factory/droid-core/tools/utils/constants';
import {
  boundText,
  modelResultBudget,
} from '@factory/droid-core/tools/utils/large-output';
import { ResolveQueuedUserMessageAction } from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  ToolResultContentSchema,
  type FactoryDroidMessage,
  type MessageAuthor,
  type ToolResultBlock,
  type ToolUseBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  ScriptRunResultValueSchema,
  TOOL_LLM_ID_READ,
  TOOL_LLM_ID_SCRIPT,
  TOOL_LLM_ID_WAIT_FOR_SCRIPT,
} from '@factory/droid-sdk-core/protocol/tools';
import { logException, logWarn, Metrics } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { StartupPhase } from '@factory/logging/tracing/startup';
import {
  acquireFileLock,
  FileLockTimeoutError,
  releaseFileLock,
} from '@factory/runtime/auth';
import { visitTranscriptRecordBuffers } from '@factory/runtime/session-paths';
import { parsePersistedScriptRunResultContent } from '@factory/utils/messages';
import { promisePool } from '@factory/utils/promise';
import { scrubSecrets } from '@factory/utils/secretScrubber';
import { sleep } from '@factory/utils/time';

import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { ToolFeedbackError } from '@/hooks/errors';
import { SCRIPT_DELIVERY_ID_PREFIX } from '@/repl/constants';
import { PendingCallJournal } from '@/repl/lifecycle/PendingCallJournal';
import { RunLifecycleCore } from '@/repl/lifecycle/RunLifecycleCore';
import {
  createReplRunState,
  deleteReplRun,
  getDefaultReplRunsRoot,
  getReplRunPaths,
  iterateReplRunDirectories,
  iterateReplRunStatesForSession,
  mutateReplRunState,
  readReplRunState,
} from '@/repl/persistence';
import {
  REPL_INLINE_RESULT_MAX_BYTES,
  REPL_OUTPUT_MAX_BYTES,
  REPL_TERMINAL_RUN_RETENTION_MS,
} from '@/repl/protocol/constants';
import { ScriptRunStatus } from '@/repl/protocol/enums';
import type {
  ReplDispatchedToolResult,
  ReplInnerToolCall,
  ReplInnerToolResult,
  ReplOutputContent,
  ReplOutputEntry,
  ReplRunIdentity,
  ReplRunState,
  ReplToolBinding,
  ReplWorkerClient,
  ReplWorkerInnerToolCall,
  ScriptRunObservation,
  ScriptRunWaitResult,
} from '@/repl/protocol/types';
import { retainedLogSection, RetainedResults } from '@/repl/RetainedResults';
import { ScriptLog } from '@/repl/ScriptLog';
import {
  buildCompletedScriptRunState,
  fenceScriptRunState,
  fileReadRecord,
  fitsInlineTerminalResult,
  getScriptInterruptNoticeText,
  getScriptTerminalBatchDeliveryId,
  getScriptTerminalBatchDeliveryText,
  getScriptTerminalDeliveryId,
  getScriptTerminalDeliveryText,
  isActiveScriptRunState,
  isScriptStatusLineEntry,
  isUnfencedScriptRunState,
  omitScriptImageData,
  runningScriptLabel,
  scriptRunProgressLine,
  scriptRunStateBase,
  scriptRunStateToWaitResult,
  ScriptRunTally,
  withScriptRunStatusLine,
} from '@/repl/ScriptRunPolicy';
import { ScriptTasks } from '@/repl/ScriptTasks';
import type { ObservationWindow, RunningScriptRun } from '@/repl/types';
import { ScriptRunError, ScriptRunNotFoundError } from '@/repl/worker/errors';
import {
  createReplWorkerClient,
  getReplWorkerExitDiagnostic,
} from '@/repl/worker/processClient';
import { getRunningOwedWakes } from '@/services/backgroundExecuteWakes';
import { backgroundProcessTracker } from '@/services/BackgroundProcessTracker';
import { getConversationStateManager } from '@/services/ConversationStateManager';
import {
  cancelSessionTurnDelivery,
  deliverSessionTurn,
  queueSessionTurn,
} from '@/services/daemon/sessionTurnDelivery';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { SessionAppendDropReason } from '@/services/enums';
import { getSandboxService } from '@/services/SandboxService';
import { getSessionService } from '@/services/SessionService';
import {
  hasTranscriptMessageSync,
  parsePersistedMessageRecord,
  readTranscriptRecordId,
} from '@/services/sessionTranscriptEvents';
import { getBackgroundTaskCompletionInjector } from '@/services/task-invocations/BackgroundTaskCompletionInjector';
import { isTaskCompletionEligibleFromAdmission } from '@/services/task-invocations/completion';
import type { TaskInvocationState } from '@/services/task-invocations/types';
import { getTUIToolRegistry } from '@/tools/registry';
import type { CliClientToolDependencies } from '@/tools/types';
import type { UserMessageContentBlock } from '@/types/types';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { compressImageForLLM } from '@/utils/images/compressForLLM';
import { HIGH_QUALITY_IMAGE_COMPRESSION } from '@/utils/images/constants';
import type { CompressedImageResult } from '@/utils/images/types';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import { startBackgroundStartupTask } from '@/utils/startupLatency';
import { truncateToolResultStringPreview } from '@/utils/truncateToolResultPreview';

import type { ScriptCliParams } from '@factory/droid-core/tools/definitions/cli';

const SCRIPT_TOOL_RESULT_PREVIEW_MAX_CHARS = 4_000;
const TERMINAL_DELIVERY_ATTEMPTS = 3;
const TERMINAL_DELIVERY_RETRY_DELAY_MS = 2_000;
const RUN_RELEASE_LOCK_WAIT_MS = 2_000;
// Buffered output folded into one session-load summary shares this budget;
// output past it stays owed and is delivered by a later load or WaitForScript.
const TERMINAL_BATCH_OUTPUT_BUDGET_BYTES = REPL_INLINE_RESULT_MAX_BYTES;
const TASK_SHUTDOWN_CONCURRENCY = 8;
const SCRIPT_NOTIFICATION_LABEL = 'Script notification:';

const transcriptMessageId = (kind: 'call' | 'result', toolUseId: string) =>
  `repl-tool-${kind}:${toolUseId}`;

/** Only a notify() entry carries a delivery: its own parent message. */
function outputDelivery(entry: ReplOutputEntry | undefined) {
  return entry?.type === 'text' ? entry.delivery : undefined;
}

function outputEntryMessageId(
  identity: ReplRunIdentity,
  entry: ReplOutputEntry
): string | undefined {
  const delivery = outputDelivery(entry);
  return delivery
    ? [
        'script',
        'notify',
        identity.parentSessionId,
        identity.runId,
        delivery.eventId,
      ].join(':')
    : undefined;
}

function replOutputToSessionTurn(
  output: readonly ReplOutputContent[],
  trailingText?: string
): {
  text: string;
  content: UserMessageContentBlock[];
} {
  const text = [
    ...output.flatMap((content) =>
      content.type === 'text' ? [content.text] : []
    ),
    ...(trailingText === undefined ? [] : [trailingText]),
  ].join('\n\n');
  const content = [
    ...output.map((item): UserMessageContentBlock =>
      item.type === 'text'
        ? { type: MessageContentBlockType.Text, text: item.text }
        : {
            type: MessageContentBlockType.Image,
            source: item.source,
            ...(item.generated === undefined
              ? {}
              : { generated: item.generated }),
          }
    ),
    ...(trailingText === undefined
      ? []
      : [
          {
            type: MessageContentBlockType.Text,
            text: trailingText,
          } as const,
        ]),
  ];
  return { text, content };
}

function outputContent(entry: ReplOutputEntry): ReplOutputContent {
  return entry.type === 'text' ? { type: 'text', text: entry.text } : entry;
}

function pendingOutputTailStart(state: ReplRunState): number {
  const entries = state.output ?? [];
  let index = entries.length;
  while (index > 0 && outputDelivery(entries[index - 1]) === undefined) {
    index -= 1;
  }
  return Math.max(
    state.outputReservation?.through ?? state.outputDeliveredThrough ?? 0,
    index
  );
}

function scriptOutputLabel(toolCallId: string): string {
  return `Script Output from ${toolCallId}`;
}

function materializeOutputEntries(
  outputLabel: string,
  entries: readonly ReplOutputEntry[],
  forceOutputLabel = false
): ReplOutputContent[] {
  const output: ReplOutputContent[] = [];
  let trailingOutput: ReplOutputEntry[] = [];
  const appendOutput = (
    content: readonly ReplOutputEntry[],
    labeled: boolean
  ) => {
    if (content.length === 0) return;
    let labelPending = labeled;
    let textParts: string[] = [];
    let hasText = false;
    let hasNonEmptyText = false;
    let previousTextCallId: string | undefined;

    const appendLabel = () => {
      if (!labelPending) return;
      output.push({ type: 'text', text: outputLabel });
      labelPending = false;
    };
    const drainText = () => {
      if (!hasText) return;
      const text = textParts.join('');
      if (labelPending) {
        output.push({
          type: 'text',
          text: hasNonEmptyText ? `${outputLabel}\n${text}` : outputLabel,
        });
        labelPending = false;
      } else {
        output.push({ type: 'text', text });
      }
      textParts = [];
      hasText = false;
      hasNonEmptyText = false;
      previousTextCallId = undefined;
    };
    const appendLegacyText = (text: string) => {
      drainText();
      if (labelPending) {
        output.push({
          type: 'text',
          text: text.length > 0 ? `${outputLabel}\n${text}` : outputLabel,
        });
        labelPending = false;
      } else {
        output.push({ type: 'text', text });
      }
    };

    for (const entry of content) {
      if (isScriptStatusLineEntry(entry)) {
        // The status line is the host's, so it never takes the program
        // output label, in a terminal turn included.
        drainText();
        output.push({ type: 'text', text: entry.text });
        continue;
      }
      if (entry.type === 'text') {
        // Host notices and persisted runs from before textCallId cannot
        // distinguish chunks from calls. Keep each chunk separate instead of
        // adding characters.
        if (entry.textCallId === undefined) {
          appendLegacyText(entry.text);
          continue;
        }
        const continuesPreviousCall =
          hasText &&
          previousTextCallId !== undefined &&
          entry.textCallId === previousTextCallId;
        if (hasText && !continuesPreviousCall) textParts.push('\n');
        textParts.push(entry.text);
        hasText = true;
        hasNonEmptyText ||= entry.text.length > 0;
        previousTextCallId = entry.textCallId;
        continue;
      }
      drainText();
      appendLabel();
      output.push(outputContent(entry));
    }
    drainText();
  };
  const drainTrailingOutput = () => {
    appendOutput(trailingOutput, forceOutputLabel);
    trailingOutput = [];
  };

  for (const entry of entries) {
    if (entry.type !== 'text' || entry.delivery === undefined) {
      trailingOutput.push(entry);
      continue;
    }
    drainTrailingOutput();
    output.push({
      type: 'text',
      text: `${SCRIPT_NOTIFICATION_LABEL}\n${entry.text}`,
    });
  }
  drainTrailingOutput();
  return output;
}

type TranscriptToolCall = Pick<ToolUseBlock, 'id' | 'name' | 'input'>;

type UnresolvedTranscriptCall = {
  call: TranscriptToolCall;
  callMessage: FactoryDroidMessage;
  interruptedResultPresent: boolean;
  interruptedResultMessage?: FactoryDroidMessage;
};

type TranscriptCallScan = {
  unresolvedCalls: UnresolvedTranscriptCall[];
  taskToolUseIds: string[];
};

type TranscriptIndex = PendingCallJournal<FactoryDroidMessage>;

/** Task invocation ids classified by where their parent handoff stands. */
interface ParentTaskHandoffs {
  /** Direct children, or Script children whose handoff has been published. */
  deliveryEligible: Set<string>;
  /** Script children listed by a terminal Script that has not published yet. */
  pendingHandoff: Set<string>;
}

interface ScriptRunToolBridge {
  getBindingSnapshot(sessionId: string): Promise<ReplToolBinding[]>;
  dispatchTool(
    dependencies: CliClientToolDependencies,
    call: ReplInnerToolCall,
    options?: {
      onToolUpdate?(): void;
      beginPendingUserAction?(): void;
      endPendingUserAction?(): void;
      /** The Script run's own tool use id, which parents the call's telemetry. */
      parentToolUseId?: string;
    }
  ): Promise<ReplDispatchedToolResult>;
}

type StartScriptRunParams = ScriptCliParams & {
  runId: string;
  bridge: ScriptRunToolBridge;
  toolDependencies: CliClientToolDependencies;
};

type WaitForScriptRunParams = ReplRunIdentity & {
  timeoutMs?: number;
  signal?: AbortSignal;
};

type LiveEvaluation = ReplRunIdentity & {
  toolUseId: string;
  transcriptPath: string;
  controller: AbortController;
  evaluationAdmission: ReturnType<typeof Promise.withResolvers<void>>;
  promise: Promise<void>;
  worker: ReplWorkerClient | null;
  workerDisposal: Promise<void> | null;
  tasks: ScriptTasks;
  transcript: TranscriptIndex;
  cancellationPromise: Promise<void> | null;
  /** When this process launched the evaluation. */
  startedAt: number;
  /** How a compaction roster names the run; see `runningScriptLabel`. */
  label: string;
  lastActivityAt: number;
  outputBytes: number;
  outputItems: number;
  /** text() bytes admitted for the model this run: within MODEL_TEXT_BUDGET_BYTES, or over it by at most the cut notice. */
  modelTextBytes: number;
  /** The budget notice was emitted; later text() output goes to the log alone. */
  modelOutputCut: boolean;
  /** text() calls admitted so far; the log heads each cut one `## text N`. */
  textCalls: number;
  /** text() calls after the cut, in the log and not shown. */
  textAfterCap: number;
  /** Frames of one text() the worker split, held until its last frame. */
  heldText: { textCallId: string; frames: string[] } | null;
  /** What this Script's closing line reports. */
  tally: ScriptRunTally;
  /** This Script's log: every nested result whole, under its handle. */
  log: ScriptLog;
  outputAdmission: Promise<void>;
  exitRequested: boolean;
  /**
   * What each failed nested call failed with, by its tool use id: the tool's
   * own error type, or the host failure that rejected the call.
   */
  callFailures: Map<string, ScriptFailure>;
  /**
   * Who answered each nested call's prompt, by tool use id. A rejection can
   * interrupt the run before the call settles, and the interrupted result
   * still names its responder.
   */
  respondedBy: Map<string, MessageAuthor>;
};

type InvocationContext = {
  bridge: ScriptRunToolBridge;
  handle: LiveEvaluation;
  toolDependencies: CliClientToolDependencies;
  allowedToolNames: ReadonlySet<string>;
  call: ReplWorkerInnerToolCall;
};

type InterruptedCall = Extract<
  ScriptRunWaitResult,
  { status: `${ScriptRunStatus.Cancelled}` }
>['interruptedCalls'][number];

type InterruptionResultContent =
  | typeof TOOL_EXECUTION_CANCELLED_BY_USER_RESULT_TEXT
  | typeof TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT;

type LifecycleCancellation = 'interrupt' | 'kill';

type TerminalizationRequest =
  | { kind: 'completed' }
  | { kind: 'exited' }
  | {
      kind: 'failed';
      error: string;
      failure: ScriptFailure;
      stopAllTasks?: boolean;
    }
  | {
      kind: 'cancelled';
      publishTranscriptEvents?: boolean;
      interruptionResultContent?: InterruptionResultContent;
    };
type OutputReservationKind = Exclude<
  NonNullable<ReplRunState['outputReservation']>['kind'],
  undefined
>;

function errorMessage(error: unknown): string {
  return scrubSecrets(error instanceof Error ? error.message : String(error));
}

/** Count one won terminal transition; `source` names the owner that won it. */
function recordScriptRunTerminal(
  state: ReplRunState,
  source: 'live' | 'recovery'
): void {
  const failure =
    state.status === ScriptRunStatus.Failed ? state.failure : undefined;
  Metrics.addToCounter(Metric.CLI_SCRIPT_RUN_TERMINAL, 1, {
    status: state.status,
    source,
    ...(failure ? { errorType: failure.category } : {}),
    ...(failure?.category === ScriptFailureCategory.NestedTool &&
    failure.toolErrorType
      ? { errorCode: failure.toolErrorType }
      : {}),
  });
}

function isToolAbortError(error: unknown): boolean {
  return (
    error instanceof ToolAbortError ||
    (error instanceof Error && error.name === 'ToolAbortError')
  );
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || isToolAbortError(error);
}

function identityFor(runId: string, parentSessionId: string): ReplRunIdentity {
  return { runId, parentSessionId };
}

function isTerminalScriptResultContent(content: unknown): boolean {
  const lifecycleText =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? [...content]
            .reverse()
            .find(
              (block): block is { type: 'text'; text: string } =>
                typeof block === 'object' &&
                block !== null &&
                block.type === 'text' &&
                typeof block.text === 'string'
            )?.text
        : undefined;
  if (lifecycleText === undefined) return false;
  // ToolExecutor wraps failed Script snapshots in "Error: " when no output
  // accompanies them. Historical results still prove delivery after reload.
  const resultText = lifecycleText.startsWith(TOOL_RESULT_ERROR_PREFIX)
    ? lifecycleText.slice(TOOL_RESULT_ERROR_PREFIX.length)
    : lifecycleText;
  try {
    const parsed = parsePersistedScriptRunResultContent(resultText);
    if (!parsed) return false;
    const { status } = parsed;
    return (
      status === ScriptRunStatus.Completed ||
      status === ScriptRunStatus.Failed ||
      status === ScriptRunStatus.Cancelled
    );
  } catch {
    return false;
  }
}

const REPL_TRANSCRIPT_ID_MARKERS = {
  call: Buffer.from('"id":"repl-tool-call:'),
  result: Buffer.from('"id":"repl-tool-result:'),
} as const;
const INTERRUPTED_RESULT_MARKERS = [
  Buffer.from(JSON.stringify(TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT)),
  Buffer.from(JSON.stringify(TOOL_EXECUTION_CANCELLED_BY_USER_RESULT_TEXT)),
];
// `Script` is a byte prefix of both lifecycle tool names; terminal results
// carry the run's `toolCallId`.
const SCRIPT_TOOL_NAME_MARKER = Buffer.from(TOOL_LLM_ID_SCRIPT);
const SCRIPT_DELIVERY_MESSAGE_ID_MARKER = Buffer.from(
  `"id":"${SCRIPT_DELIVERY_ID_PREFIX}`
);
const SCRIPT_TOOL_CALL_ID_FIELD = Buffer.from('toolCallId');
const JSON_UNICODE_ESCAPE = Buffer.from('\\u');

function parseTranscriptMessage(
  record: Buffer,
  invalidMessage: string
): FactoryDroidMessage {
  const event = parsePersistedMessageRecord(record);
  if (!event) throw new MetaError(invalidMessage);
  return convertMessageEventToFactoryDroidMessage(event);
}

function isExpectedOuterToolResult(
  message: FactoryDroidMessage,
  outerToolUseId: string,
  expectedOutput: readonly ReplOutputContent[]
): boolean {
  const result = message.content.find(
    (block): block is ToolResultBlock =>
      block.type === MessageContentBlockType.ToolResult &&
      block.toolUseId === outerToolUseId
  );
  if (!result) return false;
  if (expectedOutput.length === 0) return true;
  const resultContent = result.content;
  return (
    Array.isArray(resultContent) &&
    expectedOutput.every((expectedContent, index) =>
      isDeepStrictEqual(resultContent[index], expectedContent)
    )
  );
}

async function hasOuterToolResult(
  transcriptPath: string,
  outerToolUseId: string,
  expectedOutput: readonly ReplOutputContent[]
): Promise<boolean> {
  let found = false;
  await visitTranscriptRecordBuffers(transcriptPath, (record) => {
    try {
      const message = parseTranscriptMessage(
        record,
        'Script transcript contains an invalid lifecycle message'
      );
      found = isExpectedOuterToolResult(
        message,
        outerToolUseId,
        expectedOutput
      );
      return !found;
    } catch {
      return true;
    }
  });
  return found;
}

function settleOutputState(
  current: ReplRunState,
  outerToolUseId: string,
  published: boolean
): ReplRunState {
  const reservation = current.outputReservation;
  if (reservation?.outerToolUseId !== outerToolUseId) return current;
  const { outputReservation: _reservation, ...rest } = current;
  if (!published) return rest;
  const cursor = current.outputDeliveredThrough ?? 0;
  const from = reservation.from ?? cursor;
  const removed = reservation.through - from;
  return {
    ...rest,
    output: [
      ...(current.output ?? []).slice(0, from),
      ...(current.output ?? []).slice(reservation.through),
    ],
    outputDeliveredThrough:
      cursor <= from ? cursor : Math.max(from, cursor - removed),
  };
}

function replTranscriptToolUseId(
  record: Buffer,
  kind: 'call' | 'result'
): string | undefined {
  const marker = REPL_TRANSCRIPT_ID_MARKERS[kind];
  if (record.indexOf(marker) === -1) return undefined;
  const idPrefix = transcriptMessageId(kind, '');
  const recordId = readTranscriptRecordId(record);
  return recordId?.startsWith(idPrefix)
    ? recordId.slice(idPrefix.length) || undefined
    : undefined;
}

async function hasTerminalOuterToolResult(
  state: ReplRunState
): Promise<boolean> {
  const candidateToolUseIds = new Set([state.toolUseId]);
  const scriptToolUseIds = new Set<string>();
  let generationStarted = false;
  let published = false;
  await visitTranscriptRecordBuffers(state.transcriptPath, (record) => {
    // Settled nested results can be very large and can never prove outer
    // publication. Reject them from their byte prefix without allocating a
    // JavaScript string for the payload.
    try {
      if (
        replTranscriptToolUseId(record, 'call') ||
        replTranscriptToolUseId(record, 'result')
      ) {
        return;
      }
      const message = parseTranscriptMessage(
        record,
        'Script transcript contains an invalid lifecycle message'
      );
      for (const block of message.content) {
        if (block.type === MessageContentBlockType.ToolUse) {
          if (block.name === TOOL_LLM_ID_SCRIPT) scriptToolUseIds.add(block.id);
          const isStartingCall =
            block.name === TOOL_LLM_ID_SCRIPT && block.id === state.toolUseId;
          const isCurrentWaitCall =
            block.name === TOOL_LLM_ID_WAIT_FOR_SCRIPT &&
            typeof block.input.toolCallId === 'string' &&
            resolveWaitForScriptTarget(
              block.input.toolCallId,
              scriptToolUseIds
            ) === state.toolUseId;
          const isLifecycleCall = isStartingCall || isCurrentWaitCall;
          if (isStartingCall) generationStarted = true;
          if (isLifecycleCall && generationStarted) {
            candidateToolUseIds.add(block.id);
          }
        } else if (
          block.type === MessageContentBlockType.ToolResult &&
          candidateToolUseIds.has(block.toolUseId) &&
          isTerminalScriptResultContent(block.content)
        ) {
          published = true;
          return false;
        }
      }
    } catch {
      // Historical transcripts can contain malformed unrelated lines.
    }
  });
  return published;
}

const AGENT_TURN_OUTCOME_MARKER = Buffer.from('"type":"agent_turn_outcome"');

/**
 * The record's own id when it is a terminal delivery message. The marker can
 * also match a raw call input, so only the record's own id counts.
 */
function deliveryMessageRecordId(record: Buffer): string | undefined {
  if (record.indexOf(SCRIPT_DELIVERY_MESSAGE_ID_MARKER) === -1)
    return undefined;
  const id = readTranscriptRecordId(record);
  return id?.startsWith(SCRIPT_DELIVERY_ID_PREFIX) ? id : undefined;
}

/**
 * Everything one transcript proves about Script publication, gathered in a
 * single pass so a session load classifies all of its runs at O(transcript)
 * instead of rescanning the file once or twice per run.
 */
type SessionPublicationIndex = {
  /** Script / WaitForScript lifecycle ToolUse ids per run, in transcript order. */
  lifecycleCallsByToolCallId: Map<string, string[]>;
  /** Script ToolUse ids, which are also their run ids. */
  scriptToolUseIds: Set<string>;
  /** ToolResult ids whose content is a terminal Script result. */
  terminalResultToolUseIds: Set<string>;
  /** Turn ids with a durable agent turn outcome. */
  agentTurnOutcomeTurnIds: Set<string>;
  /** Ids of terminal delivery messages already in the transcript. */
  deliveryMessageIds: Set<string>;
};

async function buildSessionPublicationIndex(
  transcriptPath: string
): Promise<SessionPublicationIndex> {
  const index: SessionPublicationIndex = {
    lifecycleCallsByToolCallId: new Map(),
    scriptToolUseIds: new Set(),
    terminalResultToolUseIds: new Set(),
    agentTurnOutcomeTurnIds: new Set(),
    deliveryMessageIds: new Set(),
  };
  await visitTranscriptRecordBuffers(transcriptPath, (record) => {
    try {
      const deliveryMessageId = deliveryMessageRecordId(record);
      if (deliveryMessageId !== undefined) {
        index.deliveryMessageIds.add(deliveryMessageId);
        return;
      }
      if (record.indexOf(AGENT_TURN_OUTCOME_MARKER) !== -1) {
        const outcome: unknown = JSON.parse(record.toString('utf8'));
        if (
          typeof outcome === 'object' &&
          outcome !== null &&
          'type' in outcome &&
          outcome.type === 'agent_turn_outcome' &&
          'turnId' in outcome &&
          typeof outcome.turnId === 'string'
        ) {
          index.agentTurnOutcomeTurnIds.add(outcome.turnId);
        }
        return;
      }
      // Lifecycle calls name a Script tool and terminal results carry a
      // toolCallId. Preserve JSON Unicode escapes while skipping payloads
      // that cannot prove publication.
      if (
        !record.includes(SCRIPT_TOOL_NAME_MARKER) &&
        !record.includes(SCRIPT_TOOL_CALL_ID_FIELD) &&
        !record.includes(JSON_UNICODE_ESCAPE)
      ) {
        return;
      }
      // Nested Script rows are large and never prove outer publication.
      if (
        replTranscriptToolUseId(record, 'call') ||
        replTranscriptToolUseId(record, 'result')
      ) {
        return;
      }
      const message = parseTranscriptMessage(
        record,
        'Script transcript contains an invalid lifecycle message'
      );
      for (const block of message.content) {
        if (block.type === MessageContentBlockType.ToolUse) {
          if (block.name === TOOL_LLM_ID_SCRIPT) {
            index.scriptToolUseIds.add(block.id);
          }
          const toolCallId =
            block.name === TOOL_LLM_ID_SCRIPT
              ? block.id
              : block.name === TOOL_LLM_ID_WAIT_FOR_SCRIPT &&
                  typeof block.input.toolCallId === 'string'
                ? resolveWaitForScriptTarget(
                    block.input.toolCallId,
                    index.scriptToolUseIds
                  )
                : undefined;
          if (typeof toolCallId === 'string') {
            const calls = index.lifecycleCallsByToolCallId.get(toolCallId);
            if (calls) calls.push(block.id);
            else index.lifecycleCallsByToolCallId.set(toolCallId, [block.id]);
          }
        } else if (
          block.type === MessageContentBlockType.ToolResult &&
          isTerminalScriptResultContent(block.content)
        ) {
          index.terminalResultToolUseIds.add(block.toolUseId);
        }
      }
    } catch {
      // Historical transcripts can contain malformed unrelated lines.
    }
  });
  return index;
}

/** Same answer as `hasTerminalOuterToolResult`, read from a prebuilt index. */
function hasTerminalResultInIndex(
  state: ReplRunState,
  index: SessionPublicationIndex
): boolean {
  const calls = index.lifecycleCallsByToolCallId.get(state.toolUseId) ?? [];
  const generationStart = calls.indexOf(state.toolUseId);
  const candidates =
    generationStart === -1
      ? [state.toolUseId]
      : [state.toolUseId, ...calls.slice(generationStart)];
  return candidates.some((id) => index.terminalResultToolUseIds.has(id));
}

/** Same answer as `isTerminalPublished`, read from a prebuilt index. */
function isTerminalPublishedInIndex(
  state: ReplRunState,
  index: SessionPublicationIndex
): boolean {
  if (state.interruptNoticeMessageId !== undefined) return true;
  const output = state.output ?? [];
  const pendingStart =
    state.outputReservation?.through ?? state.outputDeliveredThrough ?? 0;
  if (output.length > pendingStart) {
    return (
      state.terminalDeliveryBatchId !== undefined &&
      index.agentTurnOutcomeTurnIds.has(state.terminalDeliveryBatchId)
    );
  }
  if (hasTerminalResultInIndex(state, index)) return true;
  const deliveryId = getScriptTerminalDeliveryId(state);
  return (
    deliveryId !== undefined && index.agentTurnOutcomeTurnIds.has(deliveryId)
  );
}

/**
 * Whether durable state still carries something for the model: output past
 * the delivered cursor, or a reservation whose publication has not settled.
 * An interrupted run's undelivered output stays here, pull-only through
 * WaitForScript, as its interrupt notice promises.
 */
function hasOwedOutput(state: ReplRunState): boolean {
  return (
    state.outputReservation !== undefined ||
    (state.output ?? []).length > (state.outputDeliveredThrough ?? 0)
  );
}

/**
 * Whether a durable row holds this run's terminal snapshot. A Script or
 * WaitForScript ToolResult that carried it settles the question. Otherwise the answer depends on which notice published the run: the
 * interrupt notice only names the run and points at WaitForScript, so it
 * never carries the snapshot; the completion notice carried it unless it
 * deferred the result to WaitForScript. Binaries before `resultOwed` deferred
 * without recording it, and their completion notice inlined the result
 * exactly when it fit the inline budget, so an absent field falls back to
 * that judgment. (A coalesced summary from those binaries could also defer a
 * fitting result once its shared budget ran out; that case is
 * indistinguishable from an inlined one here.)
 */
function isTerminalResultDurable(
  state: ReplRunState,
  carriedByToolResult: boolean
): boolean {
  if (carriedByToolResult) return true;
  if (state.interruptNoticeMessageId !== undefined) return false;
  return !state.resultOwed && fitsInlineTerminalResult(state);
}

/**
 * Whether a run's durable state can be released once its terminal result is
 * published: the run is terminal, every interrupted nested result is durably
 * in the transcript, nothing it emitted is left undelivered, and the result
 * itself is in the transcript. Publication is judged by the caller, from the
 * append event or the transcript, which also tells whether a ToolResult
 * carried the result.
 */
function isReleasableScriptRunState(
  state: ReplRunState,
  carriedByToolResult: boolean
): boolean {
  return (
    !isActiveScriptRunState(state) &&
    !state.transcriptRepairPending &&
    !hasOwedOutput(state) &&
    isTerminalResultDurable(state, carriedByToolResult)
  );
}

function isRawInterruptedResult(record: Buffer): boolean {
  return INTERRUPTED_RESULT_MARKERS.some(
    (marker) => record.indexOf(marker) !== -1
  );
}

function transcriptCallsFromMessage(params: {
  message: FactoryDroidMessage;
  state: Pick<ReplRunState, 'runId' | 'toolUseId'>;
  isTaskToolName(toolName: string): boolean;
  relevantTaskToolUseIds: ReadonlySet<string>;
}): {
  unresolvedCalls: UnresolvedTranscriptCall[];
  taskToolUseIds: string[];
} {
  const unresolvedCalls: UnresolvedTranscriptCall[] = [];
  const taskToolUseIds: string[] = [];
  if (
    params.message.role !== MessageRole.Assistant ||
    params.message.visibility !== MessageVisibility.UserOnly
  ) {
    return { unresolvedCalls, taskToolUseIds };
  }
  for (const block of params.message.content) {
    if (block.type !== MessageContentBlockType.ToolUse) continue;
    const metadata = block.scriptExecution;
    if (
      metadata?.runId !== params.state.runId ||
      metadata.outerToolUseId !== params.state.toolUseId
    ) {
      continue;
    }
    unresolvedCalls.push({
      call: { id: block.id, name: block.name, input: block.input },
      callMessage: params.message,
      interruptedResultPresent: false,
    });
    if (
      params.isTaskToolName(block.name) &&
      params.relevantTaskToolUseIds.has(block.id)
    ) {
      taskToolUseIds.push(block.id);
    }
  }
  return { unresolvedCalls, taskToolUseIds };
}

function createCallMessage(
  handle: LiveEvaluation,
  call: TranscriptToolCall
): FactoryDroidMessage {
  const now = Date.now();
  return {
    id: transcriptMessageId('call', call.id),
    role: MessageRole.Assistant,
    content: [
      {
        type: MessageContentBlockType.ToolUse,
        ...call,
        scriptExecution: {
          runId: handle.runId,
          outerToolUseId: handle.toolUseId,
        },
      },
    ],
    createdAt: now,
    updatedAt: now,
    visibility: MessageVisibility.UserOnly,
  };
}

function createResultMessage(
  toolUseId: string,
  result: ReplDispatchedToolResult
): FactoryDroidMessage {
  const now = Date.now();
  // The row shows what the direct call would have shown: a data result's
  // display text, or text and image blocks kept as-is so tool renderers (a
  // GenerateImage preview, say) still find their images. Only other
  // structured values are encoded as JSON.
  const blocks = ToolResultContentSchema.safeParse(result.content);
  const content =
    result.userContent ??
    (blocks.success
      ? blocks.data
      : JSON.stringify(result.content, omitScriptImageData));
  return {
    id: transcriptMessageId('result', toolUseId),
    role: MessageRole.Tool,
    content: [
      {
        type: MessageContentBlockType.ToolResult,
        toolUseId,
        ...(content === undefined ? {} : { content }),
        ...(result.isError ? { isError: true } : {}),
        ...(result.respondedBy ? { respondedBy: result.respondedBy } : {}),
      },
    ],
    createdAt: now,
    updatedAt: now,
    visibility: MessageVisibility.UserOnly,
  };
}

function createInterruptedResultMessage(
  toolUseId: string,
  content: InterruptionResultContent,
  respondedBy: MessageAuthor | undefined
): FactoryDroidMessage {
  return {
    id: transcriptMessageId('result', toolUseId),
    role: MessageRole.Tool,
    content: [
      {
        type: MessageContentBlockType.ToolResult,
        toolUseId,
        content,
        isError: true,
        ...(respondedBy ? { respondedBy } : {}),
      },
    ],
    createdAt: 0,
    updatedAt: 0,
    visibility: MessageVisibility.UserOnly,
  };
}

async function notifyTerminalTurn(params: {
  sessionId: string;
  messageId: string;
  turn: ReturnType<typeof replOutputToSessionTurn>;
}): Promise<void> {
  const { messageId, sessionId, turn } = params;
  const client = getTuiDaemonAdapter();
  for (let attempt = 1; attempt <= TERMINAL_DELIVERY_ATTEMPTS; attempt += 1) {
    try {
      await deliverSessionTurn({
        client,
        sessionId,
        messageId,
        text: turn.text,
        content: turn.content,
        // Provider converters keep only text from system messages, so a turn
        // carrying Script images must be a user message to deliver them.
        role: turn.content.some(
          (block) => block.type === MessageContentBlockType.Image
        )
          ? MessageRole.User
          : MessageRole.System,
        visibility: MessageVisibility.LLMOnly,
        cancelQueuedTurn: async () => {
          await client.resolveQueuedUserMessage({
            sessionId,
            requestId: messageId,
            action: ResolveQueuedUserMessageAction.Delete,
          });
        },
      });
      return;
    } catch (error) {
      if (attempt === TERMINAL_DELIVERY_ATTEMPTS) throw error;
      await sleep(TERMINAL_DELIVERY_RETRY_DELAY_MS);
    }
  }
}

async function notifyTerminalState(
  state: ReplRunState,
  turn: ReturnType<typeof replOutputToSessionTurn>
): Promise<void> {
  const messageId = getScriptTerminalDeliveryId(state);
  if (!messageId) return;
  await notifyTerminalTurn({
    sessionId: state.parentSessionId,
    messageId,
    turn,
  });
}

const scriptTasks = new ScriptTasks();

async function scanTranscriptCalls(params: {
  transcriptPath: string;
  state: Pick<ReplRunState, 'runId' | 'toolUseId'>;
  relevantTaskToolUseIds: ReadonlySet<string>;
}): Promise<TranscriptCallScan> {
  const pending = new Map<string, UnresolvedTranscriptCall>();
  const taskToolUseIds = new Set<string>();
  await visitTranscriptRecordBuffers(params.transcriptPath, (record) => {
    const resultToolUseId = replTranscriptToolUseId(record, 'result');
    if (resultToolUseId) {
      const pendingCall = pending.get(resultToolUseId);
      if (pendingCall) {
        if (isRawInterruptedResult(record)) {
          pendingCall.interruptedResultPresent = true;
          pendingCall.interruptedResultMessage = parseTranscriptMessage(
            record,
            'Script transcript contains an invalid result'
          );
        } else {
          pending.delete(resultToolUseId);
        }
      }
      return;
    }
    if (!replTranscriptToolUseId(record, 'call')) return;
    const discovered = transcriptCallsFromMessage({
      message: parseTranscriptMessage(
        record,
        'Script transcript contains an invalid call'
      ),
      state: params.state,
      isTaskToolName: (toolName) => scriptTasks.isTaskToolName(toolName),
      relevantTaskToolUseIds: params.relevantTaskToolUseIds,
    });
    for (const call of discovered.unresolvedCalls) {
      pending.set(call.call.id, call);
    }
    for (const toolUseId of discovered.taskToolUseIds) {
      taskToolUseIds.add(toolUseId);
    }
  });
  for (const { call } of pending.values()) {
    if (scriptTasks.isTaskToolName(call.name)) taskToolUseIds.add(call.id);
  }
  return {
    unresolvedCalls: [...pending.values()],
    taskToolUseIds: [...taskToolUseIds],
  };
}

/** Show one Script transcript row on the live surfaces of its session. */
function publishScriptTranscriptMessage(
  sessionId: string,
  message: FactoryDroidMessage
): void {
  if (getSessionService().getCurrentSessionId() === sessionId) {
    getConversationStateManager().appendScriptTranscriptMessage(message);
  }

  if (message.role !== MessageRole.Tool) {
    return;
  }
  const result = message.content.find(
    (block): block is ToolResultBlock =>
      block.type === MessageContentBlockType.ToolResult
  );
  if (!result || result.content === undefined) return;
  agentEventBus.emit(AgentEvent.ToolResult, {
    toolUseId: result.toolUseId,
    messageId: message.id,
    content:
      typeof result.content === 'string'
        ? truncateToolResultStringPreview(
            result.content,
            SCRIPT_TOOL_RESULT_PREVIEW_MAX_CHARS
          )
        : result.content,
    isError: result.isError === true,
    ...(result.respondedBy ? { respondedBy: result.respondedBy } : {}),
    sessionId,
  });
}

async function appendScriptTranscriptMessage(params: {
  sessionId: string;
  transcriptPath: string;
  message: FactoryDroidMessage;
  publish?: boolean;
}): Promise<void> {
  const sessionService = getSessionService();
  let appendResult: Awaited<
    ReturnType<typeof sessionService.appendMessageToSession>
  >;
  try {
    appendResult = await sessionService.appendMessageToSession(params.message, {
      sessionId: params.sessionId,
      sessionPath: params.transcriptPath,
      id: params.message.id,
      fsync: true,
      publish: params.publish,
    });
  } catch (error) {
    throw new ScriptRunError(
      error instanceof Error ? error.message : String(error),
      ScriptFailureCategory.Persistence,
      { cause: error }
    );
  }
  if (!appendResult.appended) {
    // A frozen transcript drops the write silently, which would read as
    // durable; a terminal fence must record it as a repair owed to the next
    // session load, the same as a write the disk refused.
    if (appendResult.reason === SessionAppendDropReason.TranscriptFrozen) {
      throw new ScriptRunError(
        'Session transcript is frozen',
        ScriptFailureCategory.Persistence
      );
    }
    return;
  }
  if (params.publish === false) return;
  publishScriptTranscriptMessage(
    params.sessionId,
    appendResult.committedMessage
  );
}

async function isTerminalPublished(state: ReplRunState): Promise<boolean> {
  // A user interrupt already told the model about this run; its remaining
  // output is pull-only through WaitForScript rather than an automatic turn.
  if (state.interruptNoticeMessageId !== undefined) return true;
  const output = state.output ?? [];
  const pendingStart =
    state.outputReservation?.through ?? state.outputDeliveredThrough ?? 0;
  if (output.length > pendingStart) {
    // A summary is the one publication that leaves a run's output out on
    // purpose, past its shared budget. Once the summary is durable its turn
    // never runs again, so that output is pull-only through WaitForScript,
    // as the summary says.
    return state.terminalDeliveryBatchId
      ? await getSessionService().hasAgentTurnOutcome({
          sessionId: state.parentSessionId,
          turnId: state.terminalDeliveryBatchId,
        })
      : false;
  }
  if (await hasTerminalOuterToolResult(state)) return true;
  const deliveryId = getScriptTerminalDeliveryId(state);
  return deliveryId
    ? await getSessionService().hasAgentTurnOutcome({
        sessionId: state.parentSessionId,
        turnId: deliveryId,
      })
    : false;
}

/** Observe whether one exact outer ToolResult's append settled durably. */
export function observeOuterToolResultAppend(params: {
  sessionId: string;
  toolUseId: string;
  expectedOutput?: () => readonly ReplOutputContent[];
  settled(published: boolean): void;
}): () => void {
  let finished = false;
  const matchingResult = (event: {
    sessionId: string;
    message: FactoryDroidMessage;
  }): boolean =>
    event.sessionId === params.sessionId &&
    isExpectedOuterToolResult(
      event.message,
      params.toolUseId,
      params.expectedOutput?.() ?? []
    );
  const matchingId = (event: {
    sessionId: string;
    message: FactoryDroidMessage;
  }): boolean =>
    event.sessionId === params.sessionId &&
    event.message.content.some(
      (block) =>
        block.type === MessageContentBlockType.ToolResult &&
        block.toolUseId === params.toolUseId
    );
  let unsubscribe = (): void => {};
  const settle = (published: boolean): void => {
    if (finished) return;
    finished = true;
    unsubscribe();
    params.settled(published);
  };
  const onMessageCreated = (event: {
    sessionId: string;
    message: FactoryDroidMessage;
  }): void => {
    if (matchingResult(event)) settle(true);
  };
  const onToolMessage = (event: {
    sessionId: string;
    message: FactoryDroidMessage;
  }): void => {
    // ToolMessage settles after the append attempt. MessageCreated fires first
    // on success, so an unmatched prior success means the append failed.
    if (matchingId(event)) settle(false);
  };
  unsubscribe = () => {
    agentEventBus.off(AgentEvent.MessageCreated, onMessageCreated);
    agentEventBus.off(AgentEvent.ToolMessage, onToolMessage);
  };
  agentEventBus.on(AgentEvent.MessageCreated, onMessageCreated);
  agentEventBus.on(AgentEvent.ToolMessage, onToolMessage);
  return unsubscribe;
}

/**
 * Collect the Script-owned Task calls recorded in one transcript. Returns
 * false when a candidate's ownership could not be decided from it.
 */
async function collectScriptOwnedTaskToolUseIds(params: {
  transcriptPath: string;
  runKeys: ReadonlySet<string>;
  candidates: ReadonlySet<string>;
  owned: Set<string>;
}): Promise<boolean> {
  // A transcript the run state still points at but that no longer reads back
  // leaves ownership undecidable: the visit below reports a missing file as
  // an empty one, which would read as "no Script owns these".
  try {
    if (!(await fs.promises.stat(params.transcriptPath)).isFile()) return false;
  } catch {
    return false;
  }
  let evidenceComplete = true;
  await visitTranscriptRecordBuffers(params.transcriptPath, (record) => {
    let candidateToolUseId: string | undefined;
    try {
      const toolUseId = replTranscriptToolUseId(record, 'call');
      if (!toolUseId || !params.candidates.has(toolUseId)) {
        return;
      }
      candidateToolUseId = toolUseId;
      const message = parseTranscriptMessage(
        record,
        'Script transcript contains an invalid Task call'
      );
      const call = message.content.find(
        (block): block is ToolUseBlock =>
          block.type === MessageContentBlockType.ToolUse &&
          block.id === toolUseId
      );
      if (
        call?.scriptExecution &&
        scriptTasks.isTaskToolName(call.name) &&
        params.runKeys.has(
          `${call.scriptExecution.runId}\0${call.scriptExecution.outerToolUseId}`
        )
      ) {
        params.owned.add(toolUseId);
      }
    } catch {
      // Unrelated malformed rows do not change Task ownership, but a
      // malformed row for a candidate is the ownership record itself.
      if (candidateToolUseId !== undefined) evidenceComplete = false;
    }
  });
  return evidenceComplete;
}

async function findScriptOwnedTaskToolUseIds(params: {
  transcriptPaths: ReadonlySet<string>;
  states: readonly ReplRunState[];
  candidates: ReadonlySet<string>;
}): Promise<{ owned: Set<string>; evidenceComplete: boolean }> {
  const runKeys = new Set(
    params.states.map((state) => `${state.runId}\0${state.toolUseId}`)
  );
  const owned = new Set<string>();
  let evidenceComplete = true;
  for (const transcriptPath of params.transcriptPaths) {
    const complete = await collectScriptOwnedTaskToolUseIds({
      transcriptPath,
      runKeys,
      candidates: params.candidates,
      owned,
    });
    if (!complete) evidenceComplete = false;
  }
  return { owned, evidenceComplete };
}

/**
 * The classification itself, over persisted Script run state alone. Kept off
 * the coordinator so a process that never evaluates a Script (the daemon
 * host) can ask the question without constructing the singleton and its
 * shutdown hooks.
 *
 * `evidenceComplete` is false when Script ownership could not be decided
 * from the transcripts, so a reader that must not leak a Script-private
 * child can reject the whole classification. Delivery ignores it and keeps
 * treating undecidable invocations as ordinary background Tasks.
 */
async function classifyParentTaskHandoffs(
  rootDir: string,
  parentSessionId: string,
  invocations: readonly TaskInvocationState[]
): Promise<ParentTaskHandoffs & { evidenceComplete: boolean }> {
  const states = [...iterateReplRunStatesForSession(rootDir, parentSessionId)];
  const { owned: scriptOwnedToolUseIds, evidenceComplete } =
    await findScriptOwnedTaskToolUseIds({
      transcriptPaths: new Set(
        states.map(({ transcriptPath }) => transcriptPath)
      ),
      states,
      candidates: new Set(
        invocations.map(({ parentToolUseId }) => parentToolUseId)
      ),
    });
  const exportedChildIds = new Set<string>();
  const publicationIndexes = new Map<string, SessionPublicationIndex>();
  const unpublishedChildIds = new Set<string>();
  for (const state of states) {
    if (!getScriptTerminalDeliveryId(state) || !('backgroundTasks' in state)) {
      continue;
    }
    let publicationIndex = publicationIndexes.get(state.transcriptPath);
    if (!publicationIndex) {
      publicationIndex = await buildSessionPublicationIndex(
        state.transcriptPath
      );
      publicationIndexes.set(state.transcriptPath, publicationIndex);
    }
    const childIds = isTerminalPublishedInIndex(state, publicationIndex)
      ? exportedChildIds
      : unpublishedChildIds;
    for (const task of state.backgroundTasks ?? []) {
      childIds.add(task.taskId);
    }
  }
  const deliveryEligible = new Set<string>();
  const pendingHandoff = new Set<string>();
  for (const invocation of invocations) {
    if (
      isTaskCompletionEligibleFromAdmission(invocation) ||
      !scriptOwnedToolUseIds.has(invocation.parentToolUseId) ||
      exportedChildIds.has(invocation.childSessionId)
    ) {
      deliveryEligible.add(invocation.taskInvocationId);
    } else if (unpublishedChildIds.has(invocation.childSessionId)) {
      pendingHandoff.add(invocation.taskInvocationId);
    }
  }
  return { deliveryEligible, pendingHandoff, evidenceComplete };
}

/**
 * Read the Script-privacy classification without touching the coordinator.
 * Readers that only need the classification must use this rather than
 * `getScriptRuns`, which constructs the process-wide singleton and registers
 * its shutdown and sandbox-reinitialization hooks as a side effect.
 *
 * The run root is resolved per call here, where there is no coordinator whose
 * construction could have pinned it.
 */
export async function readParentDeliveryEligibleTaskInvocationIds(
  parentSessionId: string,
  invocations: readonly TaskInvocationState[]
): Promise<{ eligibleIds: Set<string>; evidenceComplete: boolean }> {
  const { deliveryEligible, evidenceComplete } =
    await classifyParentTaskHandoffs(
      getDefaultReplRunsRoot(),
      parentSessionId,
      invocations
    );
  return { eligibleIds: deliveryEligible, evidenceComplete };
}

/** Owns durable Script lifecycle state around fresh, one-shot workers. */
export class ScriptRuns {
  private readonly rootDir = getDefaultReplRunsRoot();

  private readonly lifecycle: RunLifecycleCore<
    ReplRunState,
    LiveEvaluation,
    ScriptRunWaitResult
  >;

  private readonly activeOutputReservations = new Map<string, string>();

  private readonly pendingQueuedOutputIds = new Set<string>();

  private readonly retained = new RetainedResults();

  /** Runs a user interrupt terminated whose notice the session has not persisted yet. */
  private readonly pendingInterruptNotices = new Map<
    string,
    Map<string, ReplRunState>
  >();

  /** Live runs already named in a turn-end reminder. */
  private readonly turnEndRemindedToolUseIds = new Set<string>();

  constructor() {
    this.lifecycle = new RunLifecycleCore({
      readState: (identity) =>
        readReplRunState(this.rootDir, identity) ?? undefined,
      mutateState: async (identity, update) =>
        await mutateReplRunState(this.rootDir, identity, update),
      missingRunError: (identity) => new ScriptRunNotFoundError(identity.runId),
      isActive: isActiveScriptRunState,
      isUnfenced: isUnfencedScriptRunState,
      fenceState: (state, cancellation) =>
        isActiveScriptRunState(state)
          ? fenceScriptRunState(state, cancellation)
          : state,
      projectWaitResult: scriptRunStateToWaitResult,
      reconcileAbandoned: async (state) =>
        await this.reconcileAbandonedRun(
          identityFor(state.runId, state.parentSessionId)
        ),
      terminalDeliveryId: getScriptTerminalDeliveryId,
      isTerminalPublished: (state) => isTerminalPublished(state),
      deliverTerminal: async (state) => {
        const messageId = getScriptTerminalDeliveryId(state);
        const identity = identityFor(state.runId, state.parentSessionId);
        await this.dispatchOutputEvents(identity);
        if (!fitsInlineTerminalResult(state)) {
          await this.markResultOwed(identity);
        }
        const output = messageId
          ? await this.reserveOutput({
              identity,
              toolCallId: state.toolUseId,
              outerToolUseId: messageId,
              kind: 'terminal-turn',
              forceOutputLabel: true,
            })
          : [];
        try {
          await notifyTerminalState(
            state,
            replOutputToSessionTurn(
              output,
              getScriptTerminalDeliveryText(state)
            )
          );
          if (messageId) {
            await this.settleOutputReservation(
              identity,
              messageId,
              hasTranscriptMessageSync(state.transcriptPath, messageId)
            );
          }
        } catch (error) {
          if (messageId) {
            let recorded = false;
            try {
              recorded = hasTranscriptMessageSync(
                state.transcriptPath,
                messageId
              );
            } catch (checkError) {
              // The delivery's own error is the one rethrown below.
              logException(
                checkError,
                '[Script] Failed to read the transcript after a failed completion delivery',
                { runId: state.runId }
              );
            }
            await this.settleOutputReservation(identity, messageId, recorded);
          }
          throw error;
        }
      },
      onTerminalPublished: async (state) => {
        getBackgroundTaskCompletionInjector().releaseScriptRun({
          parentSessionId: state.parentSessionId,
          runId: state.runId,
        });
        const messageId = getScriptTerminalDeliveryId(state);
        try {
          if (messageId) {
            await cancelSessionTurnDelivery({
              sessionId: state.parentSessionId,
              messageId,
            });
          }
        } finally {
          scriptTasks.enableHandoff({
            parentSessionId: state.parentSessionId,
            backgroundTasks:
              'backgroundTasks' in state ? state.backgroundTasks : undefined,
          });
        }
        await this.releaseDeadRun(state);
      },
    });
  }

  /** Whether this process is evaluating a run or observing it from an outer call. */
  observes(identity: ReplRunIdentity): boolean {
    return (
      this.lifecycle.hasLive(identity) ||
      this.lifecycle.hasForegroundLease(identity)
    );
  }

  /** Record that a terminal notice deferred this run's result to WaitForScript. */
  private async markResultOwed(identity: ReplRunIdentity): Promise<void> {
    await mutateReplRunState(this.rootDir, identity, (current) =>
      current.resultOwed ? current : { ...current, resultOwed: true }
    );
  }

  /**
   * Durable run state exists to carry a result to the model. Once the
   * terminal result is published, the transcript holds everything a reader
   * could ask for, so the directory is removed here, at the publication
   * point itself. Two readers still need the state and keep it: session
   * recovery for a run that owes a transcript repair, and an outer call
   * observing the run, whose own publication reaches this point later.
   */
  private async releaseDeadRun(state: ReplRunState): Promise<void> {
    const identity = identityFor(state.runId, state.parentSessionId);
    // The owner releases the evaluation lock only after its evaluation
    // settles; deleting under that lock would be refused anyway.
    await this.lifecycle.getLive(identity)?.promise.catch(() => {});
    if (this.lifecycle.hasForegroundLease(identity)) return;
    const { runDir } = getReplRunPaths(this.rootDir, identity);
    // Judge only records read under the lock: callers may hold a snapshot
    // taken before the delivery that just settled its output, or before an
    // interrupt notice stamped the run. Two publication paths can release one
    // run at once (a queued output turn finishing and the terminal wake-up
    // landing), and the one holding the lock may have read the record before
    // the other settled it, so a release waits for the lock instead of
    // leaving the run on disk until the next startup. An outer call can start
    // observing the run during that wait, so its lease is checked again under
    // the lock.
    const releasable = (
      current: ReplRunState | null,
      carriedByToolResult: boolean
    ) =>
      current !== null &&
      current.toolUseId === state.toolUseId &&
      !this.lifecycle.hasForegroundLease(identity) &&
      isReleasableScriptRunState(current, carriedByToolResult);
    const releaseUnderLock = (carriedByToolResult: boolean) =>
      deleteReplRun(
        runDir,
        (current) => releasable(current, carriedByToolResult),
        { waitMs: RUN_RELEASE_LOCK_WAIT_MS }
      );
    try {
      if (await releaseUnderLock(false)) return;
      // A result its notice could not carry is proven by the outer ToolResult
      // in the transcript. That read stays outside the lock, so the record is
      // judged again under it once the proof is in.
      if (
        !releasable(readReplRunState(this.rootDir, identity), true) ||
        !(await hasTerminalOuterToolResult(state))
      ) {
        return;
      }
      await releaseUnderLock(true);
    } catch (error) {
      // The publication stands; a directory that cannot be removed now is
      // left to the startup reap rather than failing the delivery it ended.
      logException(error, '[Script] Failed to release run state', {
        runId: state.runId,
      });
    }
  }

  /**
   * A run whose terminal result has been published has no durable state
   * left; the transcript that holds that result also proves the run existed.
   */
  private async explainMissingRun(
    identity: ReplRunIdentity,
    error: unknown
  ): Promise<unknown> {
    if (!(error instanceof ScriptRunNotFoundError)) return error;
    // Runs of in-process Task subagents are keyed by the child session, so
    // the run's own parent transcript is the one to read, not the current one.
    const transcriptPath = getSessionService().getSessionTranscriptPath(
      identity.parentSessionId
    );
    if (!transcriptPath) return error;
    const index = await buildSessionPublicationIndex(transcriptPath);
    // The Script call's own ToolUse id is its run id; a WaitForScript naming
    // the id only proves that something asked about it.
    return index.lifecycleCallsByToolCallId
      .get(identity.runId)
      ?.includes(identity.runId)
      ? new MetaError(
          'Script run already finished and reported its result in this session; there is nothing left to wait for',
          { runId: identity.runId }
        )
      : error;
  }

  /**
   * Repair abandoned runs' transcripts before their parent session loads.
   * Durable writes only: every session turn goes through the daemon, which
   * admits it only once this load has answered, so a turn awaited here would
   * wait on the load that is waiting on it. Owed output and wake-ups are
   * published by `publishSessionDeliveries` after the load.
   */
  async reconcileSession(parentSessionId: string): Promise<{
    repairedMessages: FactoryDroidMessage[];
  }> {
    const repairedMessages: FactoryDroidMessage[] = [];
    for (const state of iterateReplRunStatesForSession(
      this.rootDir,
      parentSessionId
    )) {
      if (this.lifecycle.hasLive(state)) continue;
      try {
        const identity = identityFor(state.runId, state.parentSessionId);
        if (isActiveScriptRunState(state)) {
          await this.reconcileAbandonedRun(identity, repairedMessages, false);
        } else if (state.transcriptRepairPending) {
          await this.repairTerminalTranscript(
            identity,
            repairedMessages,
            false
          );
        }
      } catch (error) {
        logException(error, '[Script] Failed to reconcile persisted run', {
          runId: state.runId,
        });
      }
    }
    return { repairedMessages };
  }

  /** Deliver owed output and wake-ups once the owning session has loaded. */
  publishSessionDeliveries(parentSessionId: string): void {
    void this.publishOwedSessionDeliveries(parentSessionId).catch((error) => {
      logException(
        error,
        '[Script] Failed to publish owed session deliveries',
        {
          sessionId: parentSessionId,
        }
      );
    });
  }

  /**
   * Queue every run's owed notify() turns first, so they
   * precede the wake-up that reports the run's end. Then classify every
   * terminal run of the freshly loaded session from one transcript pass and
   * wake the model once: a single owed run takes the ordinary per-run turn,
   * several owed runs are folded into one summary turn instead of a burst of
   * concurrent turns.
   */
  private async publishOwedSessionDeliveries(
    parentSessionId: string
  ): Promise<void> {
    const candidates: ReplRunState[] = [];
    for (const persisted of iterateReplRunStatesForSession(
      this.rootDir,
      parentSessionId
    )) {
      let state = persisted;
      if (!this.lifecycle.hasLive(state)) {
        const identity = identityFor(state.runId, state.parentSessionId);
        try {
          await this.dispatchOutputEvents(identity, true);
        } catch (error) {
          logException(error, '[Script] Failed to publish owed output', {
            runId: state.runId,
          });
        }
        state = readReplRunState(this.rootDir, identity) ?? state;
      }
      if (!getScriptTerminalDeliveryId(state)) continue;
      if (this.lifecycle.hasForegroundLease(state)) continue;
      candidates.push(state);
    }
    if (candidates.length === 0) return;
    const indexes = new Map<string, SessionPublicationIndex>();
    const owed: ReplRunState[] = [];
    for (const state of candidates) {
      let index = indexes.get(state.transcriptPath);
      if (!index) {
        index = await buildSessionPublicationIndex(state.transcriptPath);
        indexes.set(state.transcriptPath, index);
      }
      if (isTerminalPublishedInIndex(state, index)) {
        await this.lifecycle.terminalPublished(state);
      } else {
        owed.push(state);
      }
    }
    if (owed.length === 0) return;
    // A delivery already in the transcript was admitted by a turn whose
    // outcome never became durable. It is sent again under its id only so its
    // host writes that outcome: AgentLoop does not append it twice, so it
    // carries nothing new, and output it left out stays owed to WaitForScript,
    // as its text says. Only runs the model has not read are folded into one
    // summary.
    const recorded = new Map<string, ReplRunState[]>();
    const unread: ReplRunState[] = [];
    for (const state of owed) {
      const deliveryId = getScriptTerminalDeliveryId(state);
      const index = indexes.get(state.transcriptPath);
      if (deliveryId && index?.deliveryMessageIds.has(deliveryId)) {
        const members = recorded.get(deliveryId);
        if (members) members.push(state);
        else recorded.set(deliveryId, [state]);
      } else {
        unread.push(state);
      }
    }
    const deliveries = [...recorded].map(([batchId, states]) =>
      this.deliverCoalescedTerminalStates({
        parentSessionId,
        batchId,
        states,
        recorded: true,
      })
    );
    if (unread.length === 1) {
      this.lifecycle.notify(unread[0]!);
    } else if (unread.length > 1) {
      unread.sort((left, right) => left.runId.localeCompare(right.runId));
      deliveries.push(
        this.deliverCoalescedTerminalStates({
          parentSessionId,
          batchId: getScriptTerminalBatchDeliveryId(parentSessionId, unread),
          states: unread,
          recorded: false,
        })
      );
    }
    await Promise.all(deliveries);
  }

  private pendingOutputBytes(state: ReplRunState): number {
    const pendingStart =
      state.outputReservation?.through ?? state.outputDeliveredThrough ?? 0;
    return Buffer.byteLength(
      JSON.stringify((state.output ?? []).slice(pendingStart))
    );
  }

  /**
   * Publish one message carrying several runs' terminal results. A message
   * already `recorded` in the transcript is final: sending it again settles
   * its outcome but reserves no output and decides no result debt, since
   * nothing it sends now would reach the model.
   */
  private async deliverCoalescedTerminalStates({
    parentSessionId,
    batchId,
    states,
    recorded,
  }: {
    parentSessionId: string;
    batchId: string;
    states: readonly ReplRunState[];
    recorded: boolean;
  }): Promise<void> {
    const members: Array<{
      identity: ReplRunIdentity;
      state: ReplRunState;
      output: ReplOutputContent[];
    }> = [];
    const outputOwedRunIds = new Set<string>();
    let outputBudget = TERMINAL_BATCH_OUTPUT_BUDGET_BYTES;
    for (const state of states) {
      const identity = identityFor(state.runId, state.parentSessionId);
      // Stamp before delivering so a crash between the two leaves the batch id
      // as the run's delivery identity and a later load re-checks that turn.
      const stamped = recorded
        ? state
        : await mutateReplRunState(this.rootDir, identity, (current) =>
            current.terminalDeliveryBatchId === batchId
              ? current
              : { ...current, terminalDeliveryBatchId: batchId }
          );
      const pendingBytes = this.pendingOutputBytes(stamped);
      let output: ReplOutputContent[] = [];
      if (!recorded && pendingBytes <= outputBudget) {
        outputBudget -= pendingBytes;
        output = await this.reserveOutput({
          identity,
          toolCallId: state.toolUseId,
          outerToolUseId: batchId,
          kind: 'terminal-turn',
          forceOutputLabel: true,
        });
      } else if (hasOwedOutput(stamped)) {
        outputOwedRunIds.add(state.runId);
      }
      members.push({ identity, state: stamped, output });
    }
    const summary = getScriptTerminalBatchDeliveryText({
      states: members.map((member) => member.state),
      outputOwedRunIds,
    });
    // A recorded message decided each run's result debt when it was first
    // delivered, under its own formatter and budget; replaying it must not
    // decide again.
    if (!recorded) {
      for (const member of members) {
        if (summary.resultOwedRunIds.has(member.identity.runId)) {
          await this.markResultOwed(member.identity);
        }
      }
    }
    const turn = replOutputToSessionTurn(
      members.flatMap((member) => member.output),
      summary.text
    );
    const { transcriptPath } = members[0]!.state;
    try {
      await notifyTerminalTurn({
        sessionId: parentSessionId,
        messageId: batchId,
        turn,
      });
      const carried = hasTranscriptMessageSync(transcriptPath, batchId);
      for (const member of members) {
        await this.settleOutputReservation(member.identity, batchId, carried);
      }
      const published = await getSessionService().hasAgentTurnOutcome({
        sessionId: parentSessionId,
        turnId: batchId,
      });
      if (!published) return;
      for (const member of members) {
        const current = readReplRunState(this.rootDir, member.identity);
        if (current) await this.lifecycle.terminalPublished(current);
      }
    } catch (error) {
      let carried = false;
      try {
        carried = hasTranscriptMessageSync(transcriptPath, batchId);
      } catch (checkError) {
        // The delivery's own error is the one rethrown below.
        logException(
          checkError,
          '[Script] Failed to read the transcript after a failed batch delivery',
          { batchId }
        );
      }
      for (const member of members) {
        await this.settleOutputReservation(
          member.identity,
          batchId,
          carried
        ).catch((settleError) => {
          logException(
            settleError,
            '[Script] Failed to settle output after a failed batch delivery',
            { runId: member.identity.runId }
          );
        });
      }
      throw error;
    }
  }

  /**
   * The progress a running observation hands back before its snapshot. The
   * last event and pending calls are known only while this process holds the run
   * live under the observed ToolUse; a relaunched or remote run reports its
   * persisted start alone.
   */
  private progressOutput(
    identity: ReplRunIdentity,
    toolCallId: string,
    window: ObservationWindow | undefined
  ): ReplOutputContent[] {
    const state = readReplRunState(this.rootDir, identity);
    if (!state || state.toolUseId !== toolCallId) return [];
    const live = this.lifecycle.getLive(identity);
    const line = scriptRunProgressLine({
      state,
      window,
      ...(live?.toolUseId === toolCallId
        ? {
            activity: {
              lastActivityAt: live.lastActivityAt,
              pendingCalls: live.tasks.pendingCalls,
            },
          }
        : {}),
    });
    return line === undefined ? [] : [{ type: 'text', text: line }];
  }

  /**
   * Observe a run through one exact outer Script lifecycle ToolUse. Every
   * observation, running or terminal, returns the output collected since the
   * previous one and keeps its in-memory lease until AgentLoop reports that
   * outer ToolResult's durable append, which settles that output as delivered.
   * AgentLoop appends a batch's ToolResults together, so with parallel calls a
   * running result's lease lasts until the slowest sibling returns; until
   * then the run's queued notify() turns and completion delivery wait behind
   * it. `onPermissionRejected` stays registered only while `operation` runs.
   * `window` is the wait `operation` observes, read once it returns, so a
   * running result that came back late can say so.
   */
  async observeForegroundResult(params: {
    identity: ReplRunIdentity;
    outerToolUseId: string;
    publicationAborted?: AbortSignal;
    onPermissionRejected?: () => void;
    window?: ObservationWindow;
    operation(): Promise<ScriptRunWaitResult>;
  }): Promise<ScriptRunObservation> {
    const lease = this.lifecycle.acquireForegroundLease(
      params.identity,
      params.onPermissionRejected
    );
    let finished = false;
    let reservedOutput: ReplOutputContent[] = [];
    let outputReservationReady = false;
    let publicationWasAborted = false;
    let observedTerminalSnapshot = false;
    let unsubscribe = (): void => {};
    let removePublicationAbortListener = (): void => {};
    const finish = async (published: boolean): Promise<void> => {
      if (finished) return;
      finished = true;
      unsubscribe();
      removePublicationAbortListener();
      if (published && observedTerminalSnapshot) {
        // This ToolResult is the run's terminal publication, so an interrupt
        // notice naming the run would report the same stop twice.
        this.pendingInterruptNotices
          .get(params.identity.parentSessionId)
          ?.delete(params.identity.runId);
      }
      let shouldRetry = !published;
      let publishedState: ReplRunState | undefined;
      try {
        const observed = readReplRunState(this.rootDir, params.identity);
        if (observed) {
          await this.settleOutputReservation(
            params.identity,
            params.outerToolUseId,
            published,
            published && observedTerminalSnapshot
          );
          const settled = readReplRunState(this.rootDir, params.identity);
          if (published && settled && !isActiveScriptRunState(settled)) {
            const outputStillOwed =
              (settled.output ?? []).length >
              (settled.outputDeliveredThrough ?? 0);
            if (!observedTerminalSnapshot || outputStillOwed) {
              shouldRetry = true;
            } else {
              publishedState = settled;
            }
          }
        }
      } catch (error) {
        shouldRetry = true;
        logException(error, '[Script] Failed to publish terminal handoff', {
          runId: params.identity.runId,
        });
      } finally {
        lease.release();
      }
      if (publishedState) {
        // After the lease: publication ends this observation, and the run's
        // state is released only once no outer call holds it.
        try {
          await this.lifecycle.terminalPublished(publishedState);
        } catch (error) {
          shouldRetry = true;
          logException(error, '[Script] Failed to release published run', {
            runId: params.identity.runId,
          });
        }
      }
      const current = readReplRunState(this.rootDir, params.identity);
      if (shouldRetry) {
        // Completion can race the state read above while the foreground lease
        // still suppresses automatic publication. Re-read only after releasing
        // the lease so either side of that boundary schedules the wake-up.
        if (current) {
          if (isActiveScriptRunState(current)) {
            await this.dispatchOutputEvents(params.identity);
          } else {
            this.lifecycle.notify(current);
          }
        }
      } else if (current && isActiveScriptRunState(current)) {
        await this.dispatchOutputEvents(params.identity);
      }
    };
    unsubscribe = observeOuterToolResultAppend({
      sessionId: params.identity.parentSessionId,
      toolUseId: params.outerToolUseId,
      expectedOutput: () => reservedOutput,
      settled: (published) => {
        finish(published).catch((error) => {
          logException(error, '[Script] Failed to settle outer publication', {
            runId: params.identity.runId,
          });
        });
      },
    });
    const abortPublication = () => {
      publicationWasAborted = true;
      if (!outputReservationReady) return;
      finish(false).catch((error) => {
        logException(error, '[Script] Failed to abandon outer publication', {
          runId: params.identity.runId,
        });
      });
    };
    params.publicationAborted?.addEventListener('abort', abortPublication, {
      once: true,
    });
    removePublicationAbortListener = () =>
      params.publicationAborted?.removeEventListener('abort', abortPublication);
    if (params.publicationAborted?.aborted) abortPublication();

    try {
      let result: ScriptRunWaitResult;
      try {
        result = await params.operation();
      } finally {
        lease.stopPermissionRejectionRouting();
      }
      observedTerminalSnapshot = result.status !== ScriptRunStatus.Running;
      reservedOutput = await this.reserveOutput({
        identity: params.identity,
        toolCallId: result.toolCallId,
        outerToolUseId: params.outerToolUseId,
        kind: 'outer-tool-result',
        forceOutputLabel: false,
        // The closing line lands before the terminal state commits, and a
        // kill can still win after it; the terminal result rebuilds it into
        // the committed status line.
        beforeStatusLine: result.status === ScriptRunStatus.Running,
      });
      outputReservationReady = true;
      if (result.status === ScriptRunStatus.Running) {
        const output = [
          ...reservedOutput,
          ...this.progressOutput(
            params.identity,
            result.toolCallId,
            params.window
          ),
        ];
        // With nothing reserved, publication has nothing to settle.
        if (reservedOutput.length === 0 || publicationWasAborted) {
          await finish(false);
        }
        return { snapshot: result, output };
      }
      if (publicationWasAborted) await finish(false);
      const recorded =
        result.status === ScriptRunStatus.Failed
          ? readReplRunState(this.rootDir, params.identity)
          : null;
      const failure =
        recorded?.status === ScriptRunStatus.Failed
          ? recorded.failure
          : undefined;
      return {
        snapshot: result,
        output: reservedOutput,
        ...(failure ? { failure } : {}),
      };
    } catch (error) {
      await finish(false);
      throw error;
    }
  }

  endForegroundTurnOnPermissionRejection(identity: ReplRunIdentity): void {
    this.lifecycle.endForegroundTurnOnPermissionRejection(identity);
  }

  /** Launch one new logical run. A retained run id cannot be reused. */
  async start(
    params: StartScriptRunParams,
    onDurableRunCreated?: () => void
  ): Promise<void> {
    const toolUseId = params.toolDependencies.toolCallId;
    const parentSessionId = params.toolDependencies.sessionId;
    const identity = identityFor(params.runId, parentSessionId);
    const transcriptPath =
      params.toolDependencies.sessionExecutionContext?.transcriptPath;
    if (!transcriptPath?.trim()) {
      throw new MetaError('Script session transcript path is required');
    }
    if (!toolUseId.trim())
      throw new MetaError('Script tool use id is required');
    if (params.toolDependencies.abortSignal?.aborted)
      throw new ToolAbortError();

    const live = this.lifecycle.getLive(identity);
    if (live) {
      if (live.toolUseId === toolUseId) {
        onDurableRunCreated?.();
        await live.evaluationAdmission.promise;
        return;
      }
      throw new MetaError('Script run already exists', {
        runId: identity.runId,
      });
    }

    const paths = getReplRunPaths(this.rootDir, identity);
    let lockToken: string;
    try {
      lockToken = await acquireFileLock(paths.evaluationLockPath, {
        waitMs: 0,
      });
    } catch (error) {
      const current = readReplRunState(this.rootDir, identity);
      if (current && current.toolUseId === toolUseId) {
        onDurableRunCreated?.();
        await this.waitForEvaluationAdmission(identity, toolUseId);
        return;
      }
      if (error instanceof FileLockTimeoutError) {
        throw new MetaError('Script run is already running', {
          runId: identity.runId,
        });
      }
      throw error;
    }

    let launched = false;
    let existingRun = false;
    try {
      const current = readReplRunState(this.rootDir, identity);
      if (current) {
        this.lifecycle.notify(current);
        if (current.toolUseId === toolUseId) {
          existingRun = true;
        } else {
          throw new MetaError('Script run already exists', {
            runId: identity.runId,
          });
        }
      }

      if (!existingRun) {
        const source = params.script;
        const transcript: TranscriptIndex = new PendingCallJournal();
        const running: ReplRunState = {
          ...identity,
          toolUseId,
          transcriptPath,
          status: ScriptRunStatus.Running,
          output: [],
          outputDeliveredThrough: 0,
        };
        createReplRunState(this.rootDir, running);

        const evaluationAdmission = Promise.withResolvers<void>();
        void evaluationAdmission.promise.catch(() => {});
        const handle: LiveEvaluation = {
          ...identity,
          toolUseId,
          transcriptPath,
          controller: new AbortController(),
          evaluationAdmission,
          promise: Promise.resolve(),
          worker: null,
          workerDisposal: null,
          tasks: new ScriptTasks(),
          transcript,
          cancellationPromise: null,
          startedAt: Date.now(),
          label: runningScriptLabel(source),
          lastActivityAt: Date.now(),
          outputBytes: 0,
          outputItems: 0,
          modelTextBytes: 0,
          modelOutputCut: false,
          textCalls: 0,
          textAfterCap: 0,
          heldText: null,
          tally: new ScriptRunTally(),
          log: new ScriptLog({
            sessionId: parentSessionId,
            toolUseId,
            referenced: () => this.retained.logPaths(parentSessionId),
          }),
          outputAdmission: Promise.resolve(),
          exitRequested: false,
          callFailures: new Map(),
          respondedBy: new Map(),
        };
        this.lifecycle.registerLive(handle);
        const evaluation = this.evaluateRun({
          bridge: params.bridge,
          handle,
          source,
          inputs: params.inputs,
          toolDependencies: params.toolDependencies,
        }).finally(async () => {
          try {
            await handle.cancellationPromise?.catch(() => {});
            await handle.tasks.drainAdmissions();
            await handle.transcript.drainAdmissions();
            await handle.transcript.drainResults();
          } finally {
            await releaseFileLock(paths.evaluationLockPath, lockToken);
            this.lifecycle.deleteLive(handle);
          }
        });
        handle.promise = evaluation;
        void evaluation.then(
          () => evaluationAdmission.resolve(),
          (error) => evaluationAdmission.reject(error)
        );
        void evaluation.catch((error) => {
          logException(
            error,
            '[Script] Durable evaluation failed unexpectedly',
            {
              runId: identity.runId,
            }
          );
        });
        launched = true;
      }
    } finally {
      if (!launched) await releaseFileLock(paths.evaluationLockPath, lockToken);
    }

    onDurableRunCreated?.();
    await this.waitForEvaluationAdmission(identity, toolUseId);
  }

  /** Permanently stop a run and terminalize every unresolved inner call. */
  async kill(params: ReplRunIdentity) {
    const identity = identityFor(params.runId, params.parentSessionId);
    let state: ReplRunState;
    try {
      state = await this.cancelEvaluation(
        identity,
        'kill',
        TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT
      );
    } catch (error) {
      throw await this.explainMissingRun(identity, error);
    }
    // A terminal state has already won ownership. Its exported Tasks are now
    // controlled by TaskOutput/TaskStop; a later Script kill is a no-op.
    this.lifecycle.notify(state);
    return scriptRunStateToWaitResult(state);
  }

  /** Kill a run because its foreground Script or WaitForScript was cancelled. */
  async interrupt(params: ReplRunIdentity): Promise<ScriptRunWaitResult> {
    const state = await this.cancelEvaluation(
      identityFor(params.runId, params.parentSessionId),
      'interrupt',
      TOOL_EXECUTION_CANCELLED_BY_USER_RESULT_TEXT
    );
    return scriptRunStateToWaitResult(state);
  }

  /**
   * The session's running Scripts not yet named in a turn-end reminder,
   * marked as named, so a session closed after its turn reminds once per run
   * however many turns it runs. Tool-use ids are never reused, so runs that
   * are no longer live are forgotten.
   */
  takeScriptsToRemindAtTurnEnd(parentSessionId: string): string[] {
    const live = new Set(
      this.lifecycle.liveSnapshot().map((handle) => handle.toolUseId)
    );
    for (const toolUseId of this.turnEndRemindedToolUseIds) {
      if (!live.has(toolUseId))
        this.turnEndRemindedToolUseIds.delete(toolUseId);
    }
    const unreminded = this.runningScripts(parentSessionId)
      .map((run) => run.toolCallId)
      .filter((toolUseId) => !this.turnEndRemindedToolUseIds.has(toolUseId));
    for (const toolUseId of unreminded) {
      this.turnEndRemindedToolUseIds.add(toolUseId);
    }
    return unreminded;
  }

  /**
   * The session's runs still evaluating in this process, each simply running.
   * Runs of in-process Task subagents
   * are keyed by their own session, so they never appear in a parent's list.
   * A run stays live while its worker is disposed after the terminal state is
   * committed, so the persisted state decides whether it is still running.
   */
  runningScripts(parentSessionId: string): RunningScriptRun[] {
    return this.lifecycle
      .liveSnapshot()
      .filter((handle) => {
        if (handle.parentSessionId !== parentSessionId) return false;
        const state = readReplRunState(
          this.rootDir,
          identityFor(handle.runId, parentSessionId)
        );
        return (
          state !== null &&
          isActiveScriptRunState(state) &&
          state.toolUseId === handle.toolUseId
        );
      })
      .map((handle) => ({
        toolCallId: handle.toolUseId,
        label: handle.label,
        startedAt: handle.startedAt,
        status: 'running' as const,
      }));
  }

  /**
   * Interrupt every live run of a session because the user stopped its agent.
   * Script is a meta tool call, so this follows the direct-tool policy: runs
   * the model already released as running are cancelled too, their nested
   * calls are interrupted, and only detached background Tasks survive. The
   * terminated runs wait for publishInterruptNotice, which is how a run with
   * no outer tool call left to report through reaches the model.
   */
  async interruptSession(parentSessionId: string): Promise<ReplRunState[]> {
    const handles = this.lifecycle
      .liveSnapshot()
      .filter((handle) => handle.parentSessionId === parentSessionId);
    const settled = await Promise.allSettled(
      handles.map(
        async (handle) =>
          await this.cancelEvaluation(
            identityFor(handle.runId, parentSessionId),
            'interrupt',
            TOOL_EXECUTION_CANCELLED_BY_USER_RESULT_TEXT
          )
      )
    );
    const terminated: ReplRunState[] = [];
    settled.forEach((outcome, index) => {
      if (outcome.status === 'rejected') {
        logException(
          outcome.reason,
          '[Script] Failed to interrupt run for session interrupt',
          { runId: handles[index]?.runId }
        );
        return;
      }
      if (outcome.value.status === ScriptRunStatus.Cancelled) {
        terminated.push(outcome.value);
      }
    });
    if (terminated.length > 0) {
      const pending =
        this.pendingInterruptNotices.get(parentSessionId) ?? new Map();
      for (const state of terminated) pending.set(state.runId, state);
      this.pendingInterruptNotices.set(parentSessionId, pending);
    }
    return terminated;
  }

  /**
   * Persist the LLM-only notice for runs interruptSession terminated, then
   * stamp them so recovery treats the notice as their terminal publication.
   * Returns false when the session owes no notice.
   */
  async publishInterruptNotice(
    parentSessionId: string,
    persist: (text: string) => { id: string },
    formatNotice: (states: readonly ReplRunState[]) => string = (states) =>
      getScriptInterruptNoticeText(
        states,
        getSessionService().getAllowSubagentsInScripts()
      )
  ): Promise<boolean> {
    const pending = this.pendingInterruptNotices.get(parentSessionId);
    this.pendingInterruptNotices.delete(parentSessionId);
    if (!pending || pending.size === 0) return false;
    const states = [...pending.values()];
    const message = persist(formatNotice(states));
    await Promise.all(
      states.map(async (state) => {
        const identity = identityFor(state.runId, state.parentSessionId);
        try {
          const stamped = await mutateReplRunState(
            this.rootDir,
            identity,
            (current) =>
              isActiveScriptRunState(current)
                ? current
                : { ...current, interruptNoticeMessageId: message.id }
          );
          this.lifecycle.notify(stamped);
        } catch (error) {
          // The run's outer call published it and released its state first.
          if (error instanceof ScriptRunNotFoundError) return;
          logException(error, '[Script] Failed to record interrupt notice', {
            runId: state.runId,
          });
        }
      })
    );
    return true;
  }

  /**
   * The run a WaitForScript call names. An id with no durable run resolves
   * against the transcript's Script calls, the same ids the publication
   * index attributes that call by.
   */
  async resolveWaitTarget(params: ReplRunIdentity): Promise<string> {
    const identity = identityFor(params.runId, params.parentSessionId);
    if (readReplRunState(this.rootDir, identity)) return params.runId;
    const transcriptPath = getSessionService().getSessionTranscriptPath(
      params.parentSessionId
    );
    if (!transcriptPath) return params.runId;
    const { scriptToolUseIds } =
      await buildSessionPublicationIndex(transcriptPath);
    return resolveWaitForScriptTarget(params.runId, scriptToolUseIds);
  }

  /** Wait until a run stops running, or return its current state on timeout. */
  async wait(params: WaitForScriptRunParams): Promise<ScriptRunWaitResult> {
    const identity = identityFor(params.runId, params.parentSessionId);
    try {
      await this.waitForEvaluationAdmission(identity);
      return await this.lifecycle.wait({
        identity,
        timeoutMs: params.timeoutMs,
        signal: params.signal,
      });
    } catch (error) {
      throw await this.explainMissingRun(identity, error);
    }
  }

  /**
   * Stop local workers during CLI teardown without inventing a user or model
   * cancellation. Durable active state remains recoverable by the next owner.
   */
  async shutdown(): Promise<void> {
    const handles = this.lifecycle.liveSnapshot();
    for (const handle of handles) {
      handle.controller.abort();
      void this.disposeWorker(handle, 'abort');
    }
    await Promise.allSettled(
      handles.map(async (handle) => await handle.promise.catch(() => {}))
    );
  }

  /**
   * Do not expose a pre-admission `running` state. The durable timestamp lets
   * duplicate starts and waiters in other processes observe the same boundary
   * without introducing a second startup ledger.
   */
  private async waitForEvaluationAdmission(
    identity: ReplRunIdentity,
    expectedToolUseId?: string
  ): Promise<void> {
    while (true) {
      let state = readReplRunState(this.rootDir, identity);
      if (!state) {
        throw new ScriptRunNotFoundError(identity.runId);
      }
      if (
        expectedToolUseId !== undefined &&
        state.toolUseId !== expectedToolUseId
      ) {
        throw new MetaError('Script run already exists', {
          runId: identity.runId,
        });
      }
      if (
        state.evaluationStartedAt !== undefined ||
        !isActiveScriptRunState(state)
      ) {
        return;
      }

      const live = this.lifecycle.getLive(identity);
      if (live?.toolUseId === state.toolUseId) {
        await live.evaluationAdmission.promise;
        continue;
      }

      state = await this.reconcileAbandonedRun(identity);
      if (
        state.evaluationStartedAt !== undefined ||
        !isActiveScriptRunState(state)
      ) {
        return;
      }
      await sleep(10);
    }
  }

  private async evaluateRun(params: {
    bridge: ScriptRunToolBridge;
    handle: LiveEvaluation;
    source: string;
    inputs?: Readonly<Record<string, string>>;
    toolDependencies: CliClientToolDependencies;
  }): Promise<void> {
    const { handle } = params;
    const identity = identityFor(handle.runId, handle.parentSessionId);
    try {
      if (handle.controller.signal.aborted) return;
      const bindings = await params.bridge.getBindingSnapshot(
        handle.parentSessionId
      );
      if (handle.controller.signal.aborted) return;
      const allowedToolNames = new Set(
        bindings.map(({ toolName }) => toolName)
      );
      const worker = await createReplWorkerClient({
        sessionId: handle.parentSessionId,
        cwd: params.toolDependencies.workingDirectoryFullPath,
      });
      handle.worker = worker;
      handle.lastActivityAt = Date.now();
      if (handle.controller.signal.aborted) {
        await this.disposeWorker(handle, 'abort');
        return;
      }
      const evaluation = worker.evaluate({
        code: params.source,
        ...(params.inputs === undefined ? {} : { inputs: params.inputs }),
        bindings,
        abortSignal: handle.controller.signal,
        onContent: async (content, textCallId, more) =>
          await this.admitOutputContent(identity, handle, content, {
            textCallId,
            more,
          }),
        onNotify: async (eventId, message) =>
          await this.enqueueOutputAdmission(handle, async () => {
            const bytes = Buffer.byteLength(message);
            this.assertOutputAdmissionCapacity(handle, bytes, 1);
            await this.admitNotification(identity, eventId, message);
            handle.outputBytes += bytes;
            handle.outputItems += 1;
            await this.dispatchOutputEvents(identity);
            handle.lastActivityAt = Date.now();
          }),
        onExit: () => {
          handle.exitRequested = true;
          handle.tasks.abortDetached();
          handle.lastActivityAt = Date.now();
        },
        onToolCallQueued: (call) => {
          handle.lastActivityAt = Date.now();
          const admittedCall = {
            id: call.toolUseId,
            name: call.toolName,
            input: call.input,
          };
          handle.tasks.accept(call);
          if (handle.tasks.isTaskToolName(call.toolName)) {
            // The parent's Idle waits for this run's own result from here: an
            // awaited child's result reaches the program first.
            getBackgroundTaskCompletionInjector().trackScriptRun({
              parentSessionId: handle.parentSessionId,
              runId: handle.runId,
            });
          }
          const message = createCallMessage(handle, admittedCall);
          handle.transcript.admit({
            callId: admittedCall.id,
            persistedCall: message,
            persist: async () => {
              await appendScriptTranscriptMessage({
                sessionId: handle.parentSessionId,
                transcriptPath: handle.transcriptPath,
                message,
              });
            },
          });
        },
        onToolCall: async (call) => {
          handle.lastActivityAt = Date.now();
          try {
            return await this.invokeTool({
              bridge: params.bridge,
              handle,
              toolDependencies: params.toolDependencies,
              allowedToolNames,
              call,
            });
          } catch (error) {
            // The program receives this as the call's rejection; if that
            // escapes, the run failed with the host's failure, not the tool's.
            if (error instanceof ScriptRunError) {
              handle.callFailures.set(call.toolUseId, error.failure());
            }
            throw error;
          } finally {
            handle.tasks.settle(call);
            handle.lastActivityAt = Date.now();
          }
        },
      });
      void evaluation.result.catch(() => {});
      await evaluation.started;
      const evaluationStartedAt = Date.now();
      handle.lastActivityAt = evaluationStartedAt;
      const admitted = await mutateReplRunState(
        this.rootDir,
        identity,
        (current) =>
          current.status === ScriptRunStatus.Running &&
          current.toolUseId === handle.toolUseId
            ? { ...current, evaluationStartedAt }
            : current
      );
      if (
        admitted.status === ScriptRunStatus.Running &&
        admitted.toolUseId === handle.toolUseId &&
        admitted.evaluationStartedAt !== undefined
      ) {
        handle.evaluationAdmission.resolve();
      }
      await evaluation.result;
      if (handle.exitRequested) {
        await handle.tasks.drainAdmissions();
      }
      await this.ensureAdmittedCallsPersisted(handle);
      await handle.transcript.drainResults();
      if (handle.transcript.firstAdmissionError) {
        throw handle.transcript.firstAdmissionError;
      }
      if (handle.transcript.firstResultError) {
        throw handle.transcript.firstResultError;
      }
      if (handle.controller.signal.aborted && !handle.exitRequested) return;
      const current = readReplRunState(this.rootDir, identity);
      if (
        current?.status !== 'running' ||
        current.toolUseId !== handle.toolUseId
      ) {
        return;
      }
      if (handle.controller.signal.aborted && !handle.exitRequested) return;
      await this.admitClosingLine(identity, handle, { failed: false });
      const completed = await this.terminalizeRun(identity, {
        kind: handle.exitRequested ? 'exited' : 'completed',
      });
      if (
        completed.status === ScriptRunStatus.Completed &&
        completed.toolUseId === handle.toolUseId
      ) {
        this.lifecycle.notify(completed);
      }
    } catch (error) {
      if (isAbort(error, handle.controller.signal)) {
        return;
      }
      const workerExit = getReplWorkerExitDiagnostic(error);
      if (workerExit) {
        logException(
          error,
          '[Script] Worker-system process exited unexpectedly',
          {
            runId: identity.runId,
            length: Buffer.byteLength(workerExit.stderrTail),
          }
        );
      }
      handle.controller.abort();
      await this.disposeWorker(handle, 'abort');
      await handle.outputAdmission;
      await handle.tasks.drainAdmissions();
      await this.retryAdmittedCallRecords(handle);
      await handle.transcript.drainResults();
      // A failed run still hands back what it emitted, a text() whose worker
      // died before its last frame included; the closing line says where it
      // stopped and which results it retained, so a chained edit → test →
      // verify that dies midway is not a blank.
      await this.flushHeldText(identity, handle).catch(
        (flushError: unknown) => {
          logWarn('[Script] held text() output not admitted after failure', {
            runId: identity.runId,
            cause: flushError,
          });
        }
      );
      await this.admitClosingLine(identity, handle, { failed: true }).catch(
        (closingError: unknown) => {
          logWarn('[Script] failure closing line not admitted', {
            runId: identity.runId,
            cause: closingError,
          });
        }
      );
      const failed = await this.terminalizeRun(identity, {
        kind: 'failed',
        error: await this.boundFailureText(handle, errorMessage(error)),
        failure:
          error instanceof ScriptRunError
            ? error.failure(handle.callFailures)
            : { category: ScriptFailureCategory.Unknown },
        stopAllTasks: handle.exitRequested,
      });
      if (
        failed.status === ScriptRunStatus.Failed &&
        failed.toolUseId === handle.toolUseId
      ) {
        this.lifecycle.notify(failed);
      }
    } finally {
      await this.disposeWorker(
        handle,
        handle.controller.signal.aborted || handle.exitRequested
          ? 'abort'
          : 'complete'
      );
      handle.worker = null;
      await handle.log.settled();
      handle.log.close();
    }
  }

  /**
   * Admit one worker output frame. The worker marks every frame of a split
   * text() but the last with `more`, and sends them back to back, so the call
   * is admitted whole: the echo match and the budget see it as the program
   * made it, and a result larger than a frame still previews instead of
   * being cut raw.
   */
  private async admitOutputContent(
    identity: ReplRunIdentity,
    handle: LiveEvaluation,
    content: ReplOutputContent,
    options: {
      textCallId?: string;
      more?: true;
    }
  ): Promise<void> {
    await this.enqueueOutputAdmission(handle, async () => {
      if (content.type === 'text' && options.textCallId !== undefined) {
        const held = handle.heldText;
        const frames =
          held?.textCallId === options.textCallId
            ? [...held.frames, content.text]
            : [content.text];
        if (options.more) {
          handle.heldText = { textCallId: options.textCallId, frames };
          return;
        }
        handle.heldText = null;
        await this.admitOutputItem(identity, handle, {
          content: { type: 'text', text: frames.join('') },
          textCallId: options.textCallId,
        });
        return;
      }
      await this.admitOutputItem(identity, handle, {
        content,
        textCallId: options.textCallId,
      });
    });
  }

  /** Admit a split text() whose last frame never came: the worker failed. */
  private async flushHeldText(
    identity: ReplRunIdentity,
    handle: LiveEvaluation
  ): Promise<void> {
    await this.enqueueOutputAdmission(handle, async () => {
      const held = handle.heldText;
      if (held === null) return;
      handle.heldText = null;
      await this.admitOutputItem(identity, handle, {
        content: { type: 'text', text: held.frames.join('') },
        textCallId: held.textCallId,
      });
    });
  }

  /**
   * Append `section` to the run's log and name where its whole lives once the
   * write has landed: the section in the log, or why it is not there.
   */
  private async logSectionPointer(
    handle: LiveEvaluation,
    section: { heading: string; body: string }
  ): Promise<string> {
    const pointer: { logPath?: string } = {};
    handle.log.append(section, pointer);
    await handle.log.settled();
    if (pointer.logPath !== undefined) {
      return `${section.heading} in ${pointer.logPath}`;
    }
    return handle.log.failed
      ? 'not kept (log write failed)'
      : 'not in the log (log full)';
  }

  /**
   * A failed run's error text for the model. A thrown error is the program's
   * to size and never crosses text() admission, so it gets the plain result
   * budget here: within it the text passes; over it the whole goes to the
   * run's log under `## error` and the model keeps head and tail around a
   * notice naming that section, the same pointer text() uses.
   */
  private async boundFailureText(
    handle: LiveEvaluation,
    text: string
  ): Promise<string> {
    if (Buffer.byteLength(text) <= MODEL_RESULT_BUDGET_BYTES) return text;
    const whole = await this.logSectionPointer(handle, {
      heading: '## error',
      body: text,
    });
    return boundText(text, MODEL_RESULT_BUDGET_BYTES, whole).text;
  }

  private async admitOutputItem(
    identity: ReplRunIdentity,
    handle: LiveEvaluation,
    { content, textCallId }: { content: ReplOutputContent; textCallId?: string }
  ): Promise<void> {
    let admitted: ReplOutputContent = content;
    if (content.type === 'text') {
      handle.textCalls += 1;
      const section = {
        heading: `## text ${handle.textCalls}`,
        body: content.text,
      };
      // Once the budget has been cut, later text() goes whole to the log and
      // not to the model; the closing line counts it.
      if (handle.modelOutputCut) {
        handle.log.append(section, {});
        handle.textAfterCap += 1;
        return;
      }
      // A log pointer is published once its write has landed, so an echo of
      // a result this Script received waits for the log before the preview
      // names where the whole lives; text() that echoes nothing does not wait.
      let previewed = this.retained.preview(
        handle.parentSessionId,
        content.text
      );
      if (previewed.previewed > 0) {
        await handle.log.settled();
        previewed = this.retained.preview(handle.parentSessionId, content.text);
      }
      const remaining = MODEL_TEXT_BUDGET_BYTES - handle.modelTextBytes;
      let whole = '';
      if (Buffer.byteLength(previewed.text) > remaining) {
        whole = await this.logSectionPointer(handle, section);
        handle.modelOutputCut = true;
      }
      admitted = {
        ...content,
        text: boundText(previewed.text, remaining, whole).text,
      };
      handle.modelTextBytes += Buffer.byteLength(admitted.text);
      handle.tally.emitted(
        this.retained.echoedBytes(handle.parentSessionId, admitted.text)
      );
    }
    const decodedBytes =
      admitted.type === 'text'
        ? Buffer.byteLength(admitted.text)
        : Math.min(
            Buffer.byteLength(admitted.source.data, 'base64'),
            HIGH_QUALITY_IMAGE_COMPRESSION.maxSizeBytes
          );
    this.assertOutputAdmissionCapacity(handle, decodedBytes, 1);
    const normalized = await this.prepareOutputContent(admitted);
    const outputEntry: ReplOutputEntry =
      normalized.type === 'text' && textCallId !== undefined
        ? { ...normalized, textCallId }
        : normalized;
    await mutateReplRunState(this.rootDir, identity, (current) => {
      const output = current.output ?? [];
      if (output.length >= REPL_OUTPUT_MAX_ITEMS) {
        throw new ScriptRunError(
          'Script output exceeds the 1024 item limit',
          ScriptFailureCategory.OutputLimit
        );
      }
      return { ...current, output: [...output, outputEntry] };
    });
    handle.outputBytes += decodedBytes;
    handle.outputItems += 1;
    handle.lastActivityAt = Date.now();
  }

  /**
   * Admit the host's entries once the Script's log has settled, so the
   * closing line names a path that holds every result the Script received:
   * the reminders those results carried for the model, then the closing
   * line. Both are host output: they spend neither the model output budget
   * nor the program's item and byte caps. A run being cancelled still owes
   * the reminders, because the model reads the output the program already
   * emitted, but gets no closing line: the terminal fence seals it with a
   * status line of its own.
   */
  private async admitClosingLine(
    identity: ReplRunIdentity,
    handle: LiveEvaluation,
    outcome: { failed: boolean } | 'cancelled'
  ): Promise<void> {
    await handle.log.settled();
    await this.enqueueOutputAdmission(handle, async () => {
      const reminders = handle.tally.remindersEntry();
      await mutateReplRunState(this.rootDir, identity, (current) => {
        if (
          !isActiveScriptRunState(current) ||
          current.toolUseId !== handle.toolUseId
        ) {
          return current;
        }
        const closingLine =
          outcome !== 'cancelled' && current.status === ScriptRunStatus.Running
            ? handle.tally.closingLine({
                textAfterCap: handle.textAfterCap,
                log: handle.log.reference,
                failed: outcome.failed,
                backgroundExecutesRunning: getRunningOwedWakes(
                  backgroundProcessTracker.getOwedCompletionWakes(
                    handle.parentSessionId
                  )
                ).length,
              })
            : undefined;
        const entries = [reminders, closingLine].filter(
          (entry) => entry !== undefined
        );
        if (entries.length === 0) return current;
        return { ...current, output: [...(current.output ?? []), ...entries] };
      });
      handle.tally.remindersAdmitted();
    });
  }

  private async enqueueOutputAdmission(
    handle: LiveEvaluation,
    operation: () => Promise<void>
  ): Promise<void> {
    const admission = handle.outputAdmission.then(operation);
    handle.outputAdmission = admission.catch(() => {});
    await admission;
  }

  private assertOutputAdmissionCapacity(
    handle: LiveEvaluation,
    bytes: number,
    items: number
  ): void {
    if (handle.outputBytes + bytes > REPL_OUTPUT_MAX_BYTES) {
      throw new ScriptRunError(
        'Script output exceeds the 5 MiB aggregate limit',
        ScriptFailureCategory.OutputLimit
      );
    }
    if (handle.outputItems + items > REPL_OUTPUT_MAX_ITEMS) {
      throw new ScriptRunError(
        'Script output exceeds the 1024 item limit',
        ScriptFailureCategory.OutputLimit
      );
    }
  }

  private async prepareOutputContent(
    content: ReplOutputContent
  ): Promise<ReplOutputContent> {
    if (content.type === 'text') return content;
    let compressed: CompressedImageResult;
    try {
      // Images from Read are already compressed at the requested quality, so
      // only images beyond the high-quality limits are re-encoded.
      compressed = await compressImageForLLM(
        Buffer.from(content.source.data, 'base64'),
        content.source.mediaType,
        { ...HIGH_QUALITY_IMAGE_COMPRESSION, keepOriginalWithinLimits: true }
      );
    } catch (error) {
      // image() has already returned in the guest, so failing here would end
      // the run with an error the Script cannot catch.
      logWarn('[Script] Failed to prepare output image', {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return {
        type: 'text',
        text: `[Image omitted: ${error instanceof Error ? error.message : String(error)}]`,
      };
    }
    const mediaType = compressed.contentType;
    if (mediaType !== 'image/jpeg' && mediaType !== 'image/png') {
      throw new MetaError('Script image compression returned an invalid type');
    }
    return {
      type: 'image',
      source: {
        type: 'base64',
        mediaType,
        data: compressed.buffer.toString('base64'),
      },
      ...(content.generated === undefined
        ? {}
        : { generated: content.generated }),
    };
  }

  private async queueParentMessage(params: {
    identity: ReplRunIdentity;
    messageId: string;
    text: string;
    content: UserMessageContentBlock[];
  }): Promise<{ completion?: Promise<void> }> {
    return await queueSessionTurn({
      client: getTuiDaemonAdapter(),
      sessionId: params.identity.parentSessionId,
      messageId: params.messageId,
      text: params.text,
      content: params.content,
      role: MessageRole.User,
      visibility: MessageVisibility.LLMOnly,
    });
  }

  private async queueOutputEntries({
    identity,
    toolCallId,
    messageId,
    entries,
  }: {
    identity: ReplRunIdentity;
    toolCallId: string;
    messageId: string;
    entries: readonly ReplOutputEntry[];
  }): Promise<{ completion?: Promise<void> }> {
    const turn = replOutputToSessionTurn(
      materializeOutputEntries(scriptOutputLabel(toolCallId), entries, true)
    );
    return await this.queueParentMessage({
      identity,
      messageId,
      ...turn,
    });
  }

  private pendingQueuedOutputThrough(
    identity: ReplRunIdentity,
    output: readonly ReplOutputEntry[]
  ): number {
    let through = 0;
    while (through < output.length) {
      const messageId = outputEntryMessageId(identity, output[through]!);
      if (!messageId || !this.pendingQueuedOutputIds.has(messageId)) break;
      through += 1;
    }
    return through;
  }

  private markQueuedOutputPending(messageId: string): void {
    this.pendingQueuedOutputIds.add(messageId);
  }

  private trackQueuedOutputCompletion(
    identity: ReplRunIdentity,
    messageId: string,
    completion: Promise<void>
  ): void {
    void completion
      .then(
        async () => {
          await this.finishQueuedOutput(identity, messageId, true);
          // Retained queued entries may have been the last thing a terminal
          // run owed; release it now rather than on the session's next load.
          const current = readReplRunState(this.rootDir, identity);
          if (current && !isActiveScriptRunState(current)) {
            await this.lifecycle.releaseIfPublished(current);
          }
        },
        async () => {
          await this.finishQueuedOutput(identity, messageId, false);
          await sleep(TERMINAL_DELIVERY_RETRY_DELAY_MS);
          const current = readReplRunState(this.rootDir, identity);
          if (!current) return;
          if (isActiveScriptRunState(current)) {
            await this.dispatchOutputEvents(identity);
          } else {
            this.lifecycle.notify(current);
          }
        }
      )
      .catch((error) => {
        logException(error, '[Script] Failed to settle queued output', {
          runId: identity.runId,
        });
      });
  }

  private async retainQueuedOutputUntilCompletion(
    identity: ReplRunIdentity,
    messageId: string,
    completion: Promise<void>
  ): Promise<void> {
    this.markQueuedOutputPending(messageId);
    try {
      await this.settleOutputReservation(identity, messageId, false);
    } catch (error) {
      this.pendingQueuedOutputIds.delete(messageId);
      throw error;
    }
    this.trackQueuedOutputCompletion(identity, messageId, completion);
  }

  private async finishQueuedOutput(
    identity: ReplRunIdentity,
    messageId: string,
    published: boolean
  ): Promise<void> {
    if (!published) {
      this.pendingQueuedOutputIds.delete(messageId);
      return;
    }
    try {
      await mutateReplRunState(this.rootDir, identity, (current) => {
        const currentOutput = current.output ?? [];
        const reservation = current.outputReservation;
        let removed = 0;
        let removedBeforeFrom = 0;
        let removedBeforeThrough = 0;
        const output = currentOutput.filter((entry, index) => {
          if (outputEntryMessageId(identity, entry) !== messageId) return true;
          removed += 1;
          if (reservation?.from !== undefined && index < reservation.from) {
            removedBeforeFrom += 1;
          }
          if (reservation && index < reservation.through) {
            removedBeforeThrough += 1;
          }
          return false;
        });
        if (removed === 0) return current;
        const adjustedReservation = reservation
          ? {
              ...reservation,
              ...(reservation.from === undefined
                ? {}
                : { from: reservation.from - removedBeforeFrom }),
              through: reservation.through - removedBeforeThrough,
            }
          : undefined;
        return {
          ...current,
          output,
          ...(adjustedReservation
            ? { outputReservation: adjustedReservation }
            : { outputReservation: undefined }),
        };
      });
    } finally {
      this.pendingQueuedOutputIds.delete(messageId);
    }
  }

  private async admitNotification(
    identity: ReplRunIdentity,
    eventId: string,
    message: string
  ): Promise<void> {
    await mutateReplRunState(this.rootDir, identity, (current) => {
      const output = current.output ?? [];
      const tailStart = pendingOutputTailStart(current);
      const nextOutput: ReplOutputEntry[] = [
        ...output.slice(0, tailStart),
        {
          type: 'text',
          text: message,
          delivery: { kind: 'notification', eventId },
        },
        ...output.slice(tailStart),
      ];
      if (nextOutput.length > REPL_OUTPUT_MAX_ITEMS) {
        throw new ScriptRunError(
          'Script output exceeds the 1024 item limit',
          ScriptFailureCategory.OutputLimit
        );
      }
      return {
        ...current,
        output: nextOutput,
      };
    });
  }

  private async dispatchOutputEvents(
    identity: ReplRunIdentity,
    force = false
  ): Promise<void> {
    if (!force && this.lifecycle.hasForegroundLease(identity)) return;
    while (true) {
      const initial = readReplRunState(this.rootDir, identity);
      if (!initial) return;
      const state = await this.reconcileOutputReservation(initial);
      if (state.outputReservation) return;
      const output = state.output ?? [];
      const start = Math.max(
        state.outputDeliveredThrough ?? 0,
        this.pendingQueuedOutputThrough(identity, output)
      );
      const next = output[start];
      const messageId = next && outputEntryMessageId(identity, next);
      if (!messageId) return;
      const reservedEntries = await this.reserveOutputEntries(
        identity,
        messageId,
        'queued-turn',
        { limit: 1 }
      );
      if (reservedEntries.length === 0) return;
      try {
        const queued = await this.queueOutputEntries({
          identity,
          toolCallId: state.toolUseId,
          messageId,
          entries: reservedEntries,
        });
        if (queued.completion) {
          await this.retainQueuedOutputUntilCompletion(
            identity,
            messageId,
            queued.completion
          );
        } else {
          await this.settleOutputReservation(identity, messageId, true);
        }
      } catch (error) {
        await this.settleOutputReservation(identity, messageId, false);
        throw error;
      }
    }
  }

  private async reconcileOutputReservation(
    state: ReplRunState
  ): Promise<ReplRunState> {
    const reservation = state.outputReservation;
    if (!reservation) return state;
    const reservationKey = this.outputReservationKey(state);
    if (
      this.activeOutputReservations.get(reservationKey) ===
      reservation.outerToolUseId
    ) {
      return state;
    }
    const terminalDeliveryId = getScriptTerminalDeliveryId(state);
    const kind =
      reservation.kind ??
      (reservation.outerToolUseId === terminalDeliveryId
        ? 'terminal-turn'
        : 'outer-tool-result');
    const reservedEntries = (state.output ?? []).slice(
      reservation.from ?? state.outputDeliveredThrough ?? 0,
      reservation.through
    );
    let published: boolean;
    if (kind === 'queued-turn') {
      const identity = identityFor(state.runId, state.parentSessionId);
      const queued = await this.queueOutputEntries({
        identity,
        toolCallId: state.toolUseId,
        messageId: reservation.outerToolUseId,
        entries: reservedEntries,
      });
      if (queued.completion) {
        await this.retainQueuedOutputUntilCompletion(
          identity,
          reservation.outerToolUseId,
          queued.completion
        );
        return readReplRunState(this.rootDir, identity) ?? state;
      }
      published = true;
    } else if (kind === 'terminal-turn') {
      // The delivery message was composed from the output reserved under its
      // id and is never appended twice, so it carried exactly that
      // reservation, whether or not its turn outcome became durable.
      published = hasTranscriptMessageSync(
        state.transcriptPath,
        reservation.outerToolUseId
      );
    } else {
      const outputLabel = scriptOutputLabel(state.toolUseId);
      const labeled = reservation.labeled ?? false;
      published =
        (await hasOuterToolResult(
          state.transcriptPath,
          reservation.outerToolUseId,
          materializeOutputEntries(outputLabel, reservedEntries, labeled)
        )) ||
        // Older builds also labeled program output in a result that carried
        // a notification.
        (!labeled &&
          reservedEntries.some(
            (entry) => outputDelivery(entry) !== undefined
          ) &&
          (await hasOuterToolResult(
            state.transcriptPath,
            reservation.outerToolUseId,
            materializeOutputEntries(outputLabel, reservedEntries, true)
          )));
    }
    return await mutateReplRunState(
      this.rootDir,
      identityFor(state.runId, state.parentSessionId),
      (current) =>
        settleOutputState(current, reservation.outerToolUseId, published)
    );
  }

  private async reserveOutput({
    identity,
    toolCallId,
    outerToolUseId,
    kind,
    forceOutputLabel = false,
    beforeStatusLine = false,
  }: {
    identity: ReplRunIdentity;
    toolCallId: string;
    outerToolUseId: string;
    kind: OutputReservationKind;
    forceOutputLabel?: boolean;
    beforeStatusLine?: boolean;
  }): Promise<ReplOutputContent[]> {
    const entries = await this.reserveOutputEntries(
      identity,
      outerToolUseId,
      kind,
      { labeled: forceOutputLabel, beforeStatusLine }
    );
    return materializeOutputEntries(
      scriptOutputLabel(toolCallId),
      entries,
      forceOutputLabel
    );
  }

  private async reserveOutputEntries(
    identity: ReplRunIdentity,
    outerToolUseId: string,
    kind: OutputReservationKind,
    options: {
      limit?: number;
      labeled?: boolean;
      beforeStatusLine?: boolean;
    } = {}
  ): Promise<ReplOutputEntry[]> {
    const state = readReplRunState(this.rootDir, identity);
    if (!state) throw new ScriptRunNotFoundError(identity.runId);
    const reconciled = await this.reconcileOutputReservation(state);
    const persistedOutput = reconciled.output ?? [];
    const persistedStart = Math.max(
      reconciled.outputDeliveredThrough ?? 0,
      this.pendingQueuedOutputThrough(identity, persistedOutput)
    );
    if (persistedOutput.length <= persistedStart) {
      return [];
    }
    const reservationKey = this.outputReservationKey(identity);
    const activeReservation = this.activeOutputReservations.get(reservationKey);
    if (activeReservation) {
      const terminalDeliveryId = getScriptTerminalDeliveryId(reconciled);
      if (
        activeReservation === terminalDeliveryId &&
        outerToolUseId !== terminalDeliveryId &&
        (await cancelSessionTurnDelivery({
          sessionId: identity.parentSessionId,
          messageId: activeReservation,
        }))
      ) {
        await this.settleOutputReservation(identity, activeReservation, false);
        return await this.reserveOutputEntries(
          identity,
          outerToolUseId,
          kind,
          options
        );
      }
      return [];
    }
    this.activeOutputReservations.set(reservationKey, outerToolUseId);
    let output: ReplOutputEntry[] = [];
    try {
      await mutateReplRunState(this.rootDir, identity, (current) => {
        if (current.outputReservation) return current;
        const currentOutput = current.output ?? [];
        const start = Math.max(
          current.outputDeliveredThrough ?? 0,
          this.pendingQueuedOutputThrough(identity, currentOutput)
        );
        const end =
          options.limit === undefined
            ? currentOutput.length
            : Math.min(currentOutput.length, start + options.limit);
        const statusLine = options.beforeStatusLine
          ? currentOutput.slice(start, end).findIndex(isScriptStatusLineEntry)
          : -1;
        const through = statusLine === -1 ? end : start + statusLine;
        output = currentOutput.slice(start, through);
        return output.length === 0
          ? current
          : {
              ...current,
              outputReservation: {
                outerToolUseId,
                from: start,
                through,
                kind,
                ...(options.labeled === undefined
                  ? {}
                  : { labeled: options.labeled }),
              },
            };
      });
    } catch (error) {
      this.activeOutputReservations.delete(reservationKey);
      throw error;
    }
    if (output.length === 0) {
      this.activeOutputReservations.delete(reservationKey);
    }
    return output;
  }

  /**
   * Settle one outer publication's output reservation. `carriedTerminalSnapshot`
   * marks a durable outer ToolResult that held the full terminal snapshot, so
   * the same write also clears any result deferred to WaitForScript.
   */
  private async settleOutputReservation(
    identity: ReplRunIdentity,
    outerToolUseId: string,
    published: boolean,
    carriedTerminalSnapshot = false
  ): Promise<void> {
    const reservationKey = this.outputReservationKey(identity);
    try {
      const current = readReplRunState(this.rootDir, identity);
      if (
        current?.outputReservation?.outerToolUseId !== outerToolUseId &&
        !(carriedTerminalSnapshot && current?.resultOwed)
      ) {
        return;
      }
      await mutateReplRunState(this.rootDir, identity, (state) => {
        const settled = settleOutputState(state, outerToolUseId, published);
        if (!carriedTerminalSnapshot || !settled.resultOwed) return settled;
        const { resultOwed: _carried, ...carried } = settled;
        return carried;
      });
    } finally {
      if (
        this.activeOutputReservations.get(reservationKey) === outerToolUseId
      ) {
        this.activeOutputReservations.delete(reservationKey);
      }
    }
  }

  private outputReservationKey(identity: ReplRunIdentity): string {
    return [identity.parentSessionId, identity.runId].join('\0');
  }

  private async invokeTool(
    params: InvocationContext
  ): Promise<ReplInnerToolResult> {
    const callAppend = params.handle.transcript.admissionFor(
      params.call.toolUseId
    );
    if (!callAppend) {
      throw new MetaError('Script tool call was not admitted durably', {
        toolUseId: params.call.toolUseId,
      });
    }
    await callAppend;
    this.assertCanPersistResult(params.handle);
    const policyError = params.allowedToolNames.has(params.call.toolName)
      ? undefined
      : `Script tool ${params.call.toolName} is no longer available in the current script environment`;
    const call: TranscriptToolCall = {
      id: params.call.toolUseId,
      name: params.call.toolName,
      input: params.call.input,
    };
    if (policyError) {
      const result = { isError: true, content: policyError };
      await this.appendResult(params, call.id, result);
      return result;
    }
    return await this.executeAttempt(params, call);
  }

  private async executeAttempt(
    params: InvocationContext,
    call: TranscriptToolCall
  ): Promise<ReplInnerToolResult> {
    const isDetachedTask = params.call.detached === true;
    // Foreground interruption preserves a bare Task just like a direct
    // background Task. Explicit kill separately aborts this controller and
    // closes every durable Task invocation owned by the run.
    const signal = params.handle.tasks.signalFor(
      params.call,
      params.call.abortSignal
    );
    this.assertCanPersistResult(params.handle);
    let result: ReplDispatchedToolResult;
    const dispatchPromise = params.bridge.dispatchTool(
      {
        ...params.toolDependencies,
        sessionId: params.handle.parentSessionId,
        toolCallId: call.id,
        abortSignal: signal,
        // This invocation owns its answer, including a rejection or a tool
        // failure after approval. Never stamp the enclosing Script instead.
        onRespondedBy: (author) => {
          params.handle.respondedBy.set(call.id, author);
        },
        ...(params.handle.tasks.isTaskToolName(call.name)
          ? { runTaskInBackground: isDetachedTask }
          : {}),
      },
      {
        toolUseId: call.id,
        toolName: call.name,
        input: call.input,
      },
      {
        parentToolUseId: params.handle.toolUseId,
        onToolUpdate: () => {
          params.handle.lastActivityAt = Date.now();
        },
        beginPendingUserAction: () => {
          params.handle.lastActivityAt = Date.now();
        },
        endPendingUserAction: () => {
          params.handle.lastActivityAt = Date.now();
        },
      }
    );
    params.handle.tasks.trackDispatch(params.call, dispatchPromise);
    try {
      result = await dispatchPromise;
    } catch (error) {
      // Only the selected run signal owns Script-level cancellation. A nested
      // tool can be cancelled independently while Promise.allSettled keeps the
      // Script alive. Persist its ordinary interrupted result so the transcript
      // cannot retain a permanently pending ToolUse.
      if (signal.aborted) throw new ToolAbortError();
      if (error instanceof ToolFeedbackError && error.errorType) {
        params.handle.callFailures.set(call.id, {
          category: ScriptFailureCategory.NestedTool,
          toolErrorType: error.errorType,
        });
      }
      result = {
        isError: true,
        content: isToolAbortError(error)
          ? TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT
          : errorMessage(error),
      };
    } finally {
      params.handle.tasks.finishDispatch(dispatchPromise);
    }
    const respondedBy = params.handle.respondedBy.get(call.id);
    if (respondedBy) {
      result = { ...result, respondedBy };
    }

    // The transcript's display text stays on the host; the program, the echo
    // policy and the log all see the same data the Script code received, an
    // error's message included. A detached Task has no result yet to keep.
    const scriptResult: ReplInnerToolResult = {
      isError: result.isError,
      content: result.content,
    };
    // The file is the record of a Read: the transcript row and the log name
    // the range and its size, and only the program holds the bytes.
    const record =
      !result.isError &&
      call.name === TOOL_LLM_ID_READ &&
      typeof scriptResult.content === 'string'
        ? fileReadRecord(call.input, scriptResult.content)
        : undefined;
    await this.appendResult(
      params,
      call.id,
      record === undefined ? result : { ...result, userContent: record },
      isDetachedTask
    );
    const entry = isDetachedTask
      ? undefined
      : this.retained.retain({
          sessionId: params.handle.parentSessionId,
          toolName: call.name,
          input: call.input,
          content: scriptResult.content,
          budgetBytes: modelResultBudget(
            getTUIToolRegistry().getToolByLlmId(call.name)
          ),
        });
    // A detached Task's admission is not retained, but the guidance it
    // carried (a PreToolUse hook warning) is still the model's.
    if (result.llmReminders?.length) {
      params.handle.tally.reminded(
        entry ?? { toolName: call.name, input: call.input },
        result.llmReminders
      );
    }
    if (entry !== undefined) {
      params.handle.log.append(
        retainedLogSection(entry, record ?? scriptResult.content),
        entry
      );
    }
    return scriptResult;
  }

  private async appendResult(
    params: InvocationContext,
    toolUseId: string,
    result: ReplDispatchedToolResult,
    allowAfterAbort = false
  ): Promise<void> {
    this.assertCanPersistResult(params.handle, allowAfterAbort);
    await params.handle.transcript.settle(toolUseId, async () => {
      this.assertCanPersistResult(params.handle, allowAfterAbort);
      const resultMessage = createResultMessage(toolUseId, result);
      await appendScriptTranscriptMessage({
        sessionId: params.handle.parentSessionId,
        transcriptPath: params.handle.transcriptPath,
        message: resultMessage,
      });
      if (
        resultMessage.content[0]?.type !== MessageContentBlockType.ToolResult
      ) {
        throw new MetaError('Script result message is invalid');
      }
      params.handle.tally.settled({
        toolName: params.call.toolName,
        input: params.call.input,
      });
    });
  }

  private assertCanPersistResult(
    handle: LiveEvaluation,
    allowAfterAbort = false
  ): void {
    const identity = identityFor(handle.runId, handle.parentSessionId);
    const state = readReplRunState(this.rootDir, identity);
    if (
      !state ||
      !(
        state.status === ScriptRunStatus.Running ||
        (allowAfterAbort && state.status === ScriptRunStatus.Interrupting)
      ) ||
      (!allowAfterAbort &&
        (handle.controller.signal.aborted || handle.exitRequested)) ||
      state.toolUseId !== handle.toolUseId ||
      this.lifecycle.getLive(identity) !== handle
    ) {
      throw new ToolAbortError();
    }
  }

  private async cancelLiveEvaluation(
    handle: LiveEvaluation,
    cancellation: LifecycleCancellation,
    interruptionResultContent: InterruptionResultContent
  ): Promise<void> {
    const identity = identityFor(handle.runId, handle.parentSessionId);
    const fenced = await this.lifecycle.beginCancellation(
      identity,
      cancellation
    );
    if (!isActiveScriptRunState(fenced)) {
      return;
    }
    if (cancellation === 'kill') {
      handle.tasks.abortDetached();
    }
    handle.controller.abort();
    await this.disposeWorker(handle, 'abort');
    await handle.outputAdmission;

    // A foreground Task owns a child runner whose creation can finish after
    // cancellation begins. Let that abort path close the child before reading
    // its durable public task id.
    await handle.tasks.drainAdmissions();
    await this.retryAdmittedCallRecords(handle);
    await handle.transcript.drainResults();
    await this.admitClosingLine(identity, handle, 'cancelled').catch(
      (closingError: unknown) => {
        logWarn('[Script] nested reminders not admitted before cancellation', {
          runId: identity.runId,
          cause: closingError,
        });
      }
    );

    await this.terminalizeRun(identity, {
      kind: 'cancelled',
      interruptionResultContent,
    });
  }

  private async cancelEvaluation(
    identity: ReplRunIdentity,
    cancellation: LifecycleCancellation,
    interruptionResultContent: InterruptionResultContent
  ): Promise<ReplRunState> {
    let state = readReplRunState(this.rootDir, identity);
    if (!state) {
      throw new ScriptRunNotFoundError(identity.runId);
    }

    const live = this.lifecycle.getLive(identity);
    if (isActiveScriptRunState(state) && live?.toolUseId === state.toolUseId) {
      if (!live.cancellationPromise) {
        live.cancellationPromise = this.cancelLiveEvaluation(
          live,
          cancellation,
          interruptionResultContent
        );
      } else if (cancellation === 'kill') {
        await this.lifecycle.beginCancellation(identity, 'kill');
        live.tasks.abortDetached();
      }
      await live.cancellationPromise;
    } else if (isActiveScriptRunState(state)) {
      await this.cancelPersistedEvaluation(
        identity,
        cancellation,
        interruptionResultContent
      );
    }

    state = readReplRunState(this.rootDir, identity) ?? state;
    return state;
  }

  private async ensureAdmittedCallsPersisted(
    handle: LiveEvaluation
  ): Promise<void> {
    await handle.transcript.drainAdmissions();
    await handle.transcript.persistPending(async (message) => {
      await appendScriptTranscriptMessage({
        sessionId: handle.parentSessionId,
        transcriptPath: handle.transcriptPath,
        message,
      });
    });
  }

  /**
   * Retry admitted call records ahead of a terminal fence without letting a
   * failed write skip it: the fence interrupts every call the transcript
   * holds, and a call whose record never landed was never shown anywhere.
   */
  private async retryAdmittedCallRecords(
    handle: LiveEvaluation
  ): Promise<void> {
    await this.ensureAdmittedCallsPersisted(handle).catch((error: unknown) => {
      logWarn('[Script] admitted call records not persisted before terminal', {
        runId: handle.runId,
        cause: error,
      });
    });
  }

  private async cancelPersistedEvaluation(
    identity: ReplRunIdentity,
    cancellation: LifecycleCancellation,
    interruptionResultContent: InterruptionResultContent
  ): Promise<ReplRunState> {
    const paths = getReplRunPaths(this.rootDir, identity);
    let lockToken: string;
    try {
      lockToken = await acquireFileLock(paths.evaluationLockPath, {
        waitMs: 0,
      });
    } catch (error) {
      if (error instanceof FileLockTimeoutError) {
        const joined =
          await this.lifecycle.joinConcurrentCancellation(identity);
        if (joined) return joined;
        throw new MetaError(
          'Script run is owned by another process; cancellation is unavailable from this process',
          { runId: identity.runId }
        );
      }
      throw error;
    }
    try {
      let state = readReplRunState(this.rootDir, identity);
      if (!state) {
        throw new ScriptRunNotFoundError(identity.runId);
      }
      if (isActiveScriptRunState(state)) {
        state = await this.lifecycle.beginCancellation(identity, cancellation);
      }
      return isActiveScriptRunState(state)
        ? await this.terminalizeRun(identity, {
            kind: 'cancelled',
            interruptionResultContent,
          })
        : state;
    } finally {
      await releaseFileLock(paths.evaluationLockPath, lockToken);
    }
  }

  private async reconcileAbandonedRun(
    identity: ReplRunIdentity,
    repairedMessages?: FactoryDroidMessage[],
    publishTranscriptEvents = true
  ): Promise<ReplRunState> {
    const state = readReplRunState(this.rootDir, identity);
    if (!state) throw new ScriptRunNotFoundError(identity.runId);
    const needsCancellation = isActiveScriptRunState(state);
    if (
      !needsCancellation ||
      (state.status === ScriptRunStatus.Running &&
        this.lifecycle.hasLive(identity))
    ) {
      return state;
    }

    const paths = getReplRunPaths(this.rootDir, identity);
    let token: string;
    try {
      token = await acquireFileLock(paths.evaluationLockPath, { waitMs: 0 });
    } catch (error) {
      if (error instanceof FileLockTimeoutError) return state;
      throw error;
    }
    try {
      const lockedState = readReplRunState(this.rootDir, identity);
      if (!lockedState) {
        throw new ScriptRunNotFoundError(identity.runId);
      }
      if (isActiveScriptRunState(lockedState)) {
        if (
          lockedState.status === ScriptRunStatus.Running &&
          lockedState.evaluationStartedAt === undefined
        ) {
          return await this.terminalizeRun(
            identity,
            {
              kind: 'failed',
              error: 'Script worker owner exited before evaluation started',
              failure: { category: ScriptFailureCategory.WorkerStartup },
            },
            { repairedMessages }
          );
        }
        if (lockedState.status === ScriptRunStatus.Running) {
          await this.lifecycle.beginCancellation(identity, 'interrupt');
        }
        return await this.terminalizeRun(
          identity,
          { kind: 'cancelled', publishTranscriptEvents },
          { repairedMessages }
        );
      }
      return lockedState;
    } finally {
      await releaseFileLock(paths.evaluationLockPath, token);
    }
  }

  /**
   * The single terminal fence for natural completion, failure, cancellation,
   * and abandoned-run recovery. Accepted writes are drained by the live owner
   * before entry; this method scans the durable transcript once, repairs every
   * unresolved call, snapshots detached Task handoff, and only then commits a
   * terminal state. A repair write that fails still ends the run; the terminal
   * state then marks the transcript repair that session recovery owes.
   * `recovery` is present when an abandoned run is repaired.
   */
  private async terminalizeRun(
    identity: ReplRunIdentity,
    request: TerminalizationRequest,
    recovery?: { repairedMessages?: FactoryDroidMessage[] }
  ): Promise<ReplRunState> {
    const repairedMessages = recovery?.repairedMessages;
    const state = readReplRunState(this.rootDir, identity);
    if (!state) {
      throw new ScriptRunNotFoundError(identity.runId);
    }
    if (!isActiveScriptRunState(state)) return state;
    const cancellation =
      request.kind === 'exited' ||
      (request.kind === 'failed' && request.stopAllTasks) ||
      state.status === ScriptRunStatus.Killing
        ? 'kill'
        : 'interrupt';
    const effectiveTranscriptPath = state.transcriptPath;
    const { unresolvedCalls, taskToolUseIds } = await scanTranscriptCalls({
      transcriptPath: effectiveTranscriptPath,
      state,
      relevantTaskToolUseIds: scriptTasks.unfinishedToolUseIds(
        identity.parentSessionId
      ),
    });
    const seenInvocations = new Set<string>();
    const taskIds = new Map<string, string>();
    const taskShutdownErrors: unknown[] = [];
    const captureTaskInvocation = async (
      toolUseId: string,
      includeBackground: boolean
    ) => {
      const taskId = await scriptTasks.closeForToolUse({
        parentSessionId: identity.parentSessionId,
        toolUseId,
        includeBackground,
        seenInvocations,
      });
      if (taskId) taskIds.set(toolUseId, taskId);
    };
    const captureTaskInvocations = async (
      toolUseIds: readonly string[],
      includeBackground: boolean
    ) => {
      const { errors } = await promisePool(
        toolUseIds.map(
          (toolUseId) => () =>
            captureTaskInvocation(toolUseId, includeBackground)
        ),
        TASK_SHUTDOWN_CONCURRENCY,
        { throwErrors: false }
      );
      taskShutdownErrors.push(
        ...errors.map(
          ({ error }) => error ?? new MetaError('Task shutdown failed')
        )
      );
    };

    const stopsAllTasksRequested =
      (request.kind === 'cancelled' && cancellation === 'kill') ||
      request.kind === 'exited' ||
      (request.kind === 'failed' && request.stopAllTasks === true);
    if (stopsAllTasksRequested) {
      await captureTaskInvocations(taskToolUseIds, true);
    } else if (request.kind !== 'completed') {
      await captureTaskInvocations(
        unresolvedCalls.flatMap(({ call }) =>
          scriptTasks.isTaskToolName(call.name) ? [call.id] : []
        ),
        false
      );
    }

    const cleanupFailed = taskShutdownErrors.length > 0;
    const stopsAllTasks = stopsAllTasksRequested && !cleanupFailed;
    const backgroundTasks = stopsAllTasks
      ? undefined
      : scriptTasks.prepareHandoff({
          parentSessionId: identity.parentSessionId,
          taskToolUseIds,
          includeForeground: cleanupFailed,
        });

    let transcriptRepairPending = false;
    let transcriptRepairRespondedBy: Record<string, MessageAuthor> | undefined;
    // A terminal state records the interrupted results it could not make
    // durable, so session recovery still owes those transcript writes. The
    // debt lands even when a racing fence already ended the run; repair
    // rescans the transcript, so a debt someone else paid clears for free.
    // The mutator runs once under the store lock, so only the writer that
    // turns an active state terminal counts it, and only once it is saved.
    const commitTerminal = async (
      mutator: (current: ReplRunState) => ReplRunState
    ): Promise<ReplRunState> => {
      let won = false;
      const committed = await mutateReplRunState(
        this.rootDir,
        identity,
        (current) => {
          const mutated = mutator(current);
          won =
            isActiveScriptRunState(current) && !isActiveScriptRunState(mutated);
          const next = won
            ? withScriptRunStatusLine({ ...mutated, endedAt: Date.now() })
            : mutated;
          return transcriptRepairPending && !isActiveScriptRunState(next)
            ? {
                ...next,
                transcriptRepairPending: true,
                ...(transcriptRepairRespondedBy
                  ? { transcriptRepairRespondedBy }
                  : {}),
              }
            : next;
        }
      );
      if (won)
        recordScriptRunTerminal(committed, recovery ? 'recovery' : 'live');
      return committed;
    };

    // Built from the locked state, not `state`: a running observation can
    // deliver output during the transcript scan above, and the stale
    // snapshot would hand that output back as undelivered.
    const commitCompleted = async (): Promise<ReplRunState> =>
      await commitTerminal((current) =>
        current.status === ScriptRunStatus.Running &&
        current.toolUseId === state.toolUseId
          ? {
              ...buildCompletedScriptRunState(current),
              ...(backgroundTasks ? { backgroundTasks } : {}),
            }
          : current
      );

    if (request.kind === 'completed') {
      return await commitCompleted();
    }

    const respondedBy = this.lifecycle.getLive(identity)?.respondedBy;
    transcriptRepairPending = !(await this.interruptUnresolvedCalls({
      identity,
      transcriptPath: effectiveTranscriptPath,
      unresolvedCalls,
      content:
        (request.kind === 'cancelled'
          ? request.interruptionResultContent
          : undefined) ?? TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT,
      publish:
        request.kind === 'cancelled'
          ? (request.publishTranscriptEvents ?? true)
          : true,
      repairedMessages,
      respondedBy,
    }));
    if (transcriptRepairPending && respondedBy) {
      const owed = unresolvedCalls.flatMap(({ call }) => {
        const author = respondedBy.get(call.id);
        return author ? [[call.id, author] as const] : [];
      });
      if (owed.length > 0) {
        transcriptRepairRespondedBy = Object.fromEntries(owed);
      }
    }
    const interruptedCalls: InterruptedCall[] = unresolvedCalls.map(
      ({ call }) => ({
        toolUseId: call.id,
        name: call.name,
        input: ScriptRunResultValueSchema.parse(
          call.input
        ) as InterruptedCall['input'],
        ...(taskIds.has(call.id) ? { taskId: taskIds.get(call.id)! } : {}),
      })
    );
    if (request.kind === 'exited') {
      if (cleanupFailed) {
        return await commitTerminal((current) =>
          current.status === ScriptRunStatus.Running
            ? {
                ...scriptRunStateBase(current),
                status: ScriptRunStatus.Failed,
                failure: { category: ScriptFailureCategory.TaskCleanup },
                error: `Script exit could not stop ${taskShutdownErrors.length} Task invocation${taskShutdownErrors.length === 1 ? '' : 's'}: ${errorMessage(taskShutdownErrors[0])}`,
                ...(backgroundTasks ? { backgroundTasks } : {}),
              }
            : current
        );
      }
      return await commitCompleted();
    }
    return await commitTerminal((current) => {
      if (!isActiveScriptRunState(current)) return current;
      if (request.kind === 'failed') {
        // A failed run whose Task cleanup also failed keeps its own category.
        return current.status === ScriptRunStatus.Running
          ? {
              ...scriptRunStateBase(current),
              status: ScriptRunStatus.Failed,
              failure: request.failure,
              error: cleanupFailed
                ? `${request.error}; Task cleanup failed: ${errorMessage(taskShutdownErrors[0])}`
                : request.error,
              ...(backgroundTasks ? { backgroundTasks } : {}),
            }
          : current;
      }
      if (cleanupFailed) {
        return {
          ...scriptRunStateBase(current),
          status: ScriptRunStatus.Failed,
          failure: { category: ScriptFailureCategory.TaskCleanup },
          error: `Script cancellation could not stop ${taskShutdownErrors.length} Task invocation${taskShutdownErrors.length === 1 ? '' : 's'}: ${errorMessage(taskShutdownErrors[0])}`,
          ...(backgroundTasks ? { backgroundTasks } : {}),
        };
      }
      return {
        ...scriptRunStateBase(current),
        status: ScriptRunStatus.Cancelled,
        interruptedCalls,
        ...(backgroundTasks ? { backgroundTasks } : {}),
      };
    });
  }

  /**
   * Record an interrupted result for each nested call the transcript leaves
   * unresolved. A result that cannot be written durably (a full disk) is still
   * published to the live surfaces, so its row settles and stops pinning the
   * transcript; false tells the caller that recovery owes the write.
   */
  private async interruptUnresolvedCalls(params: {
    identity: ReplRunIdentity;
    transcriptPath: string;
    unresolvedCalls: readonly UnresolvedTranscriptCall[];
    content: InterruptionResultContent;
    publish: boolean;
    repairedMessages?: FactoryDroidMessage[];
    respondedBy?: ReadonlyMap<string, MessageAuthor>;
  }): Promise<boolean> {
    let durable = true;
    for (const unresolved of params.unresolvedCalls) {
      params.repairedMessages?.push(unresolved.callMessage);
      let resultMessage = unresolved.interruptedResultMessage;
      if (!unresolved.interruptedResultPresent) {
        const interrupted = createInterruptedResultMessage(
          unresolved.call.id,
          params.content,
          params.respondedBy?.get(unresolved.call.id)
        );
        resultMessage = interrupted;
        try {
          await appendScriptTranscriptMessage({
            sessionId: params.identity.parentSessionId,
            transcriptPath: params.transcriptPath,
            message: interrupted,
            publish: params.publish,
          });
        } catch (error) {
          logException(
            error,
            '[Script] Interrupted nested result not persisted',
            {
              runId: params.identity.runId,
            }
          );
          if (params.publish) {
            publishScriptTranscriptMessage(
              params.identity.parentSessionId,
              interrupted
            );
          }
          durable = false;
        }
      }
      if (resultMessage) params.repairedMessages?.push(resultMessage);
    }
    return durable;
  }

  /** Write the interrupted results a terminal fence could not make durable. */
  private async repairTerminalTranscript(
    identity: ReplRunIdentity,
    repairedMessages: FactoryDroidMessage[],
    publishTranscriptEvents: boolean
  ): Promise<ReplRunState> {
    const state = readReplRunState(this.rootDir, identity);
    if (!state) {
      throw new ScriptRunNotFoundError(identity.runId);
    }
    if (!state.transcriptRepairPending) return state;
    const { unresolvedCalls } = await scanTranscriptCalls({
      transcriptPath: state.transcriptPath,
      state,
      relevantTaskToolUseIds: new Set(),
    });
    const durable = await this.interruptUnresolvedCalls({
      identity,
      transcriptPath: state.transcriptPath,
      unresolvedCalls,
      content: TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT,
      publish: publishTranscriptEvents,
      repairedMessages,
      respondedBy: new Map(
        Object.entries(state.transcriptRepairRespondedBy ?? {})
      ),
    });
    if (!durable) return state;
    return await mutateReplRunState(this.rootDir, identity, (current) => {
      if (!current.transcriptRepairPending) return current;
      const {
        transcriptRepairPending: _repaired,
        transcriptRepairRespondedBy: _respondedBy,
        ...repaired
      } = current;
      return repaired;
    });
  }

  private disposeWorker(
    handle: LiveEvaluation,
    reason: 'abort' | 'complete'
  ): Promise<void> {
    if (!handle.worker) return Promise.resolve();
    handle.workerDisposal ??= handle.worker.dispose(reason).catch(() => {});
    return handle.workerDisposal;
  }
}

let scriptRuns: ScriptRuns | null = null;

/**
 * Peek at the coordinator without constructing it. Teardown paths use this
 * to fence live Script evaluations before killing tracked processes; a
 * process that never ran a Script must not build the singleton (and register
 * its shutdown hooks) mid-teardown just to observe that nothing is live.
 */
export function getScriptRunsIfStarted(): ScriptRuns | null {
  return scriptRuns;
}

/**
 * Reap run state no lifecycle event will reach again: terminal runs whose
 * publication landed without releasing them (a process that died in that
 * window, or builds that kept terminal runs on disk), any run whose session
 * transcript is gone, and terminal runs whose record has not changed for the
 * retention window, whatever they still owe. Active runs and younger runs
 * still owed a delivery or a transcript repair belong to their session's
 * next load and are kept. Every read is asynchronous so a root holding
 * thousands of runs never parks the event loop, each transcript is indexed
 * once, and one run's failure is logged without ending the sweep.
 */
export async function reapDeadScriptRuns(
  rootDir = getDefaultReplRunsRoot(),
  runs = getScriptRunsIfStarted(),
  now = Date.now()
): Promise<number> {
  const retentionCutoffMs = now - REPL_TERMINAL_RUN_RETENTION_MS;
  const isExpired = (
    current: ReplRunState | null,
    modifiedAtMs: number | undefined
  ): boolean =>
    current !== null &&
    !isActiveScriptRunState(current) &&
    modifiedAtMs !== undefined &&
    modifiedAtMs <= retentionCutoffMs;
  const indexes = new Map<string, Promise<SessionPublicationIndex | null>>();
  const publicationIndex = (transcriptPath: string) => {
    let index = indexes.get(transcriptPath);
    if (!index) {
      index = fs.promises.stat(transcriptPath).then(
        () => buildSessionPublicationIndex(transcriptPath),
        (error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw error;
        }
      );
      indexes.set(transcriptPath, index);
    }
    return index;
  };
  let reaped = 0;
  for await (const { runDir, state, modifiedAtMs } of iterateReplRunDirectories(
    rootDir
  )) {
    if (
      state &&
      runs?.observes(identityFor(state.runId, state.parentSessionId))
    ) {
      continue;
    }
    try {
      if (state === null) {
        // start() creates the directory through its evaluation lock before
        // it writes the state, and releases the lock only when the run
        // settles. A directory still empty under this lock is one nothing
        // can read again.
        if (await deleteReplRun(runDir, (current) => current === null)) {
          reaped += 1;
        }
        continue;
      }
      if (isExpired(state, modifiedAtMs)) {
        if (await deleteReplRun(runDir, isExpired)) reaped += 1;
        continue;
      }
      const index = await publicationIndex(state.transcriptPath);
      if (index === null) {
        // The session transcript is gone: nothing can read this run again.
        const isOrphan = (current: ReplRunState | null): boolean =>
          current === null || current.transcriptPath === state.transcriptPath;
        if (await deleteReplRun(runDir, isOrphan)) reaped += 1;
        continue;
      }
      const isDead = (current: ReplRunState | null): boolean =>
        current !== null &&
        current.toolUseId === state.toolUseId &&
        isTerminalPublishedInIndex(current, index) &&
        isReleasableScriptRunState(
          current,
          hasTerminalResultInIndex(current, index)
        );
      if (!isDead(state)) continue;
      if (await deleteReplRun(runDir, isDead)) reaped += 1;
    } catch (error) {
      logException(error, '[Script] Failed to reap run state', {
        runId: state?.runId,
      });
    }
  }
  return reaped;
}

let deadScriptRunReapStarted = false;

/**
 * Start the process's one reap of dead run state, detached from the session
 * bootstrap that reaches it: every entrypoint that loads or creates a session
 * sweeps the shared root once, and none waits on the sweep.
 */
export function startDeadScriptRunReap(): void {
  if (deadScriptRunReapStarted) return;
  deadScriptRunReapStarted = true;
  startBackgroundStartupTask(StartupPhase.ScriptRunReap, () =>
    reapDeadScriptRuns()
  );
}

/** Return the process-wide durable Script coordinator. */
export function getScriptRuns(): ScriptRuns {
  if (!scriptRuns) {
    scriptRuns = new ScriptRuns();
    getShutdownCoordinator().registerHook(
      'repl-runs',
      () => scriptRuns!.shutdown(),
      { priority: SHUTDOWN_HOOK_PRIORITY.ReplRuns }
    );
    getSandboxService().onReinitialized(() => {
      void scriptRuns?.shutdown();
    });
  }
  return scriptRuns;
}

/** Repair abandoned Script runs before load and publish owed wake-ups after it. */
export async function prepareScriptSessionRecovery(
  parentSessionId: string
): Promise<{
  repairedMessages: FactoryDroidMessage[];
  sessionLoaded(): void;
}> {
  const runs = getScriptRuns();
  const { repairedMessages } = await runs.reconcileSession(parentSessionId);
  return {
    repairedMessages,
    sessionLoaded: () => runs.publishSessionDeliveries(parentSessionId),
  };
}

/**
 * Like getParentDeliveryEligibleTaskInvocationIds, but also reports the
 * Script-owned children a terminal Script has listed for handoff and not yet
 * published. Those become eligible once the Script publishes, so they are not
 * abandoned in the meantime.
 */
export async function getParentTaskHandoffs(
  parentSessionId: string,
  invocations: readonly TaskInvocationState[]
): Promise<ParentTaskHandoffs> {
  const { deliveryEligible, pendingHandoff } = await classifyParentTaskHandoffs(
    getDefaultReplRunsRoot(),
    parentSessionId,
    invocations
  );
  return { deliveryEligible, pendingHandoff };
}

/** Derive which Task recovery candidates are direct or durably handed off. */
export async function getParentDeliveryEligibleTaskInvocationIds(
  parentSessionId: string,
  invocations: readonly TaskInvocationState[]
): Promise<Set<string>> {
  return (await getParentTaskHandoffs(parentSessionId, invocations))
    .deliveryEligible;
}
