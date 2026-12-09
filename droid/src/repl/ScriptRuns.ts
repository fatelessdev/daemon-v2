import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import {
  convertMessageEventToFactoryDroidMessage,
  SCRIPT_DELIVERY_ID_PREFIX,
  ScriptFailureCategory,
  type ScriptFailure,
} from '@factory/common/session';
import {
  TOOL_EXECUTION_CANCELLED_BY_USER_RESULT_TEXT,
  TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT,
} from '@factory/common/sessionV2';
import {
  REPL_OUTPUT_MAX_BYTES,
  REPL_OUTPUT_MAX_ITEMS,
  resolveWaitForScriptTarget,
} from '@factory/droid-core/tools/definitions/cli/script';
import { scriptPathKey } from '@factory/droid-core/tools/utils';
import {
  MODEL_RESULT_BUDGET_BYTES,
  MODEL_TEXT_BUDGET_BYTES,
} from '@factory/droid-core/tools/utils/constants';
import { boundText } from '@factory/droid-core/tools/utils/large-output';
import {
  InterruptReason,
  ResolveQueuedUserMessageAction,
  type SessionBackgroundProcessesSnapshot,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  type FactoryDroidMessage,
  type MessageAuthor,
  type ToolResultBlock,
  type ToolUseBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  ScriptRunResultValueSchema,
  TOOL_LLM_ID_SCRIPT,
  TOOL_LLM_ID_WAIT_FOR_SCRIPT,
} from '@factory/droid-sdk-core/protocol/tools';
import { logException, logInfo, logWarn, Metrics } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { Metric, ScriptCountBucket } from '@factory/logging/metrics/enums';
import { StartupPhase } from '@factory/logging/tracing/startup';
import {
  acquireFileLock,
  FileLockAbortedError,
  FileLockTimeoutError,
  readFileLockOwnerSync,
  releaseFileLock,
} from '@factory/runtime/file-lock';
import {
  mayContainJsonString,
  visitTranscriptRecordBuffers,
} from '@factory/runtime/session-paths';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { withTimeout } from '@factory/utils/function/timeout';
import { parsePersistedScriptRunResultContent } from '@factory/utils/messages';
import { promisePool } from '@factory/utils/promise';
import { sleep } from '@factory/utils/time';

import { getClientRequestAttribution } from '@/api/config';
import { userMessageContentText } from '@/core/userMessageInjection';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import type { StateAction } from '@/hooks/types';
import { EXIT_STOP_BUDGET_MS } from '@/repl/constants';
import { PendingCallJournal } from '@/repl/lifecycle/PendingCallJournal';
import { RunLifecycleCore } from '@/repl/lifecycle/RunLifecycleCore';
import type {
  ForegroundStopCause,
  PublicationHold,
  TerminalAdmission,
} from '@/repl/lifecycle/types';
import {
  appendScriptTranscriptMessage,
  createCallMessage,
  errorMessage,
  isToolAbortError,
  launchedInFusionContext,
  NestedCalls,
  publishScriptTranscriptMessage,
  transcriptMessageId,
} from '@/repl/NestedCalls';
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
  REPL_TERMINAL_RUN_RETENTION_MS,
} from '@/repl/protocol/constants';
import {
  QueuedOutputHoldPhase,
  ScriptRunStatus,
  type ScriptRuntimeErrorClass,
} from '@/repl/protocol/enums';
import type {
  ReplOutputContent,
  ReplOutputEntry,
  ReplRunIdentity,
  ReplRunState,
  ReplWorkerContent,
  ScriptBackgroundTask,
  ScriptRunObservation,
  ScriptRunWaitResult,
} from '@/repl/protocol/types';
import { RetainedResults } from '@/repl/RetainedResults';
import { ScriptLog } from '@/repl/ScriptLog';
import {
  buildCompletedScriptRunState,
  createInterruptedResultMessage,
  fenceScriptRunState,
  fitsInlineTerminalResult,
  getScriptInterruptNoticeText,
  getScriptTerminalBatchDeliveryId,
  getScriptTerminalBatchDeliveryText,
  getScriptTerminalDeliveryId,
  getScriptTerminalDeliveryText,
  isActiveScriptRunState,
  isScriptStatusLineEntry,
  isUnfencedScriptRunState,
  outputDelivery,
  outputEntryMessageId,
  outputText,
  passedThroughBytes,
  runningScriptLabel,
  scriptInterruptReason,
  scriptRunProgressLine,
  scriptRunStateBase,
  scriptRunStateToWaitResult,
  ScriptRunTally,
  selectOutputReservation,
  withScriptRunStatusLine,
} from '@/repl/ScriptRunPolicy';
import { ScriptTasks } from '@/repl/ScriptTasks';
import type {
  LiveEvaluation,
  ObservationWindow,
  OutputPublication,
  OutputReservationKind,
  QueuedOutputHold,
  RunningScriptRun,
  ScriptBinding,
  ScriptRunToolBridge,
  ScriptStopNotice,
  TranscriptToolCall,
} from '@/repl/types';
import { ScriptRunError, ScriptRunNotFoundError } from '@/repl/worker/errors';
import { getReplWorkerExitDiagnostic } from '@/repl/worker/processClient';
import { acquireReplWorker } from '@/repl/worker/workerPool';
import { captureAgentLiveness } from '@/runtime/agent/AgentRuntimeScope';
import { getRunningOwedWakes } from '@/services/backgroundExecuteWakes';
import { backgroundProcessTracker } from '@/services/BackgroundProcessTracker';
import {
  cancelSessionTurnDelivery,
  deliverSessionTurn,
  getSessionTurnDelivery,
  hasQueuedSteering,
  queueSessionTurn,
} from '@/services/daemon/sessionTurnDelivery';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { stopBeforeExitKill } from '@/services/ProcessTracker';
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
import type { CliClientToolDependencies } from '@/tools/types';
import type { UserMessageContentBlock } from '@/types/types';
import { stoppedToolResultText } from '@/utils/error-messages';
import { compressImageForLLM } from '@/utils/images/compressForLLM';
import { HIGH_QUALITY_IMAGE_COMPRESSION } from '@/utils/images/constants';
import type { CompressedImageResult } from '@/utils/images/types';
import { HarnessReminder } from '@/utils/messages/enums';
import {
  generateHarnessReminderMessageId,
  persistLlmOnlyReminder,
} from '@/utils/messages/persistSystem';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import { startBackgroundStartupTask } from '@/utils/startupLatency';

import type { ScriptCliParams } from '@factory/droid-core/tools/definitions/cli';
import type { ClientRequestAttribution } from '@factory/droid-sdk-core/protocol/shared';

const TERMINAL_DELIVERY_ATTEMPTS = 3;
const TERMINAL_DELIVERY_RETRY_DELAY_MS = 2_000;
const RUN_RELEASE_LOCK_WAIT_MS = 2_000;
// A start waits, with the allowance a run's release gives Windows, whenever
// the rename that publishes a new run's lock is refused and the lock path
// then holds nothing: on Windows from a refusal (EPERM or EACCES) while no one
// holds the lock, and on any platform when the holder releases between the
// refused rename and its inspection. A lock someone holds is refused at once
// (`refuseBlocked`): the replay read after the refusal recognizes the
// holder's run, so waiting the holder out would only delay it.
const RUN_START_LOCK_WAIT_MS = RUN_RELEASE_LOCK_WAIT_MS;
// Buffered output folded into one session-load summary shares this budget;
// output past it stays owed and is delivered by a later load or WaitForScript.
const TERMINAL_BATCH_OUTPUT_BUDGET_BYTES = REPL_INLINE_RESULT_MAX_BYTES;
const TASK_SHUTDOWN_CONCURRENCY = 8;
// How long a stop another process fenced can wait before the holder sees it,
// well inside the stopper's own wait. Reading the state on a tick, rather than
// on every write, keeps the holder from re-reading each of its own writes.
const FENCE_TICK_MS = 1_000;
const SCRIPT_NOTIFICATION_LABEL = 'Script notification:';

function replOutputToSessionTurn(
  output: readonly ReplOutputContent[],
  trailingText?: string
): {
  text: string;
  content: UserMessageContentBlock[];
} {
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
  return { text: userMessageContentText(content), content };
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

/**
 * A run an interrupt is stopping, awaiting the notice that publishes it.
 * The hold keeps automatic delivery and release off the run until the
 * notice's stamp is durable.
 */
interface PendingInterruptNotice {
  hold: PublicationHold;
  /**
   * What the stop that took the hold tells the model of the run: the notice
   * that names it, and what an outer ToolResult carries in its place.
   */
  formatNotice: ScriptStopNotice;
  /**
   * The run's cancelled state once its stop settles, and the cause of the
   * claim that stopped it. A notice names only these, each under the cause
   * its fence recorded, or under the claim's where the fence recorded none.
   */
  stopped?: { state: ReplRunState; reason: InterruptReason };
  /**
   * The message that tells the model of the stop, while it is stored: the
   * notice that names the run, or the outer ToolResult that carried the
   * notice's words. It gives the id the transcript stored that message
   * under, or undefined when the transcript did not take the notice. The
   * run's state carries the id only once the stamp is written.
   */
  notice?: Promise<string | undefined>;
}

/** Task invocation ids classified by where their parent handoff stands. */
interface ParentTaskHandoffs {
  /** Direct children, or Script children whose handoff has been published. */
  deliveryEligible: Set<string>;
  /** Script children listed by a terminal Script that has not published yet. */
  pendingHandoff: Set<string>;
}

type StartScriptRunParams = ScriptCliParams & {
  runId: string;
  /** The bindings the call was admitted with, which its preflight and approval prompt judged. */
  bindings: readonly ScriptBinding[];
  bridge: ScriptRunToolBridge;
  toolDependencies: CliClientToolDependencies;
};

type WaitForScriptRunParams = ReplRunIdentity & {
  timeoutMs?: number;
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
  | { kind: 'failed'; cause: unknown; stopAllTasks?: boolean }
  | {
      kind: 'cancelled';
      publishTranscriptEvents?: boolean;
    };

function countBucket(count: number): ScriptCountBucket {
  if (count === 0) return ScriptCountBucket.Zero;
  return count === 1 ? ScriptCountBucket.One : ScriptCountBucket.TwoPlus;
}

/**
 * Count one won terminal transition; `source` names the owner that won it.
 * `live` is the evaluation that ran in this process, absent when recovery
 * ends a run nobody here watched.
 */
function recordScriptRunTerminal(
  state: ReplRunState,
  source: 'live' | 'recovery',
  {
    live,
    runtimeErrorClass,
  }: {
    live?: Pick<LiveEvaluation, 'mutations' | 'undefinedOutputs'>;
    runtimeErrorClass?: ScriptRuntimeErrorClass;
  }
): void {
  const failure =
    state.status === ScriptRunStatus.Failed ? state.failure : undefined;
  const errorCode =
    failure?.category === ScriptFailureCategory.NestedTool
      ? failure.toolErrorType
      : failure?.category === ScriptFailureCategory.ProgramRuntime
        ? runtimeErrorClass
        : undefined;
  Metrics.addToCounter(Metric.CLI_SCRIPT_RUN_TERMINAL, 1, {
    status: state.status,
    source,
    ...(failure ? { errorType: failure.category } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(live
      ? {
          ...(failure ? { priorMutations: countBucket(live.mutations) } : {}),
          undefinedOutputs: countBucket(live.undefinedOutputs),
        }
      : {}),
  });
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || isToolAbortError(error);
}

function identityFor(runId: string, parentSessionId: string): ReplRunIdentity {
  return { runId, parentSessionId };
}

/**
 * A stop asked of a run: its strength, its cause, and whether its fence
 * records that cause. A stop of the session (`interruptSession`) and of a
 * foreground call (`interrupt`) record theirs, at either strength. The
 * model's `kill` of one run and the kill at process exit record none, so the
 * calls of a run no other stop fenced before them read as interrupted
 * wherever their results are written.
 */
type RunStop = {
  cancellation: LifecycleCancellation;
  reason: InterruptReason;
  recordsCause: boolean;
};

/**
 * What is written for the nested calls a stop cut off, wherever it is
 * written: the text of the cause the run's fence recorded, and that they
 * were interrupted where it recorded none.
 */
function interruptionResultContentFor(
  state: ReplRunState
): InterruptionResultContent {
  const cause = scriptInterruptReason(state);
  return cause === undefined
    ? TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT
    : stoppedToolResultText(cause);
}

function isTerminalScriptResultContent(
  content: ToolResultBlock['content']
): boolean {
  let parsed: ReturnType<typeof parsePersistedScriptRunResultContent>;
  try {
    parsed = parsePersistedScriptRunResultContent(content);
  } catch {
    return false;
  }
  const status = parsed?.status;
  return (
    status === ScriptRunStatus.Completed ||
    status === ScriptRunStatus.Failed ||
    status === ScriptRunStatus.Cancelled
  );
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
  if (!Array.isArray(resultContent)) return false;
  // The reserved output opens the result. Earlier builds led it with a
  // PreToolUse hook's warning, as a block of its own or written into the first
  // text block as `${warning}\n\n${text}`, and a recovered transcript can
  // still hold either.
  const carriedFrom = (content: readonly unknown[], offset: number) =>
    expectedOutput.every((expectedContent, index) =>
      isDeepStrictEqual(content[offset + index], expectedContent)
    );
  const [first, ...rest] = resultContent;
  const [expectedFirst] = expectedOutput;
  return (
    carriedFrom(resultContent, 0) ||
    carriedFrom(resultContent, 1) ||
    (first?.type === MessageContentBlockType.Text &&
      expectedFirst?.type === MessageContentBlockType.Text &&
      first.text.endsWith(`\n\n${expectedFirst.text}`) &&
      carriedFrom([{ ...first, text: expectedFirst.text }, ...rest], 0))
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
      // toolCallId; a payload that can spell neither cannot prove
      // publication.
      if (
        !mayContainJsonString(
          record,
          SCRIPT_TOOL_NAME_MARKER,
          SCRIPT_TOOL_CALL_ID_FIELD
        )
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

async function notifyTerminalTurn(params: {
  requestAttribution: ClientRequestAttribution | undefined;
  sessionId: string;
  messageId: string;
  turn: ReturnType<typeof replOutputToSessionTurn>;
  admission: TerminalAdmission;
}): Promise<void> {
  const { messageId, sessionId, turn, admission } = params;
  const ownerAlive = captureAgentLiveness();
  const client = getTuiDaemonAdapter();
  for (let attempt = 1; attempt <= TERMINAL_DELIVERY_ATTEMPTS; attempt += 1) {
    try {
      const delivered = deliverSessionTurn({
        requestAttribution: params.requestAttribution,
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
        survivesProcess: true,
        cancelQueuedTurn: async () => {
          await client.resolveQueuedUserMessage({
            sessionId,
            requestId: messageId,
            action: ResolveQueuedUserMessageAction.Delete,
          });
        },
      });
      const delivery = getSessionTurnDelivery({ sessionId, messageId });
      admission.attempt = delivery && {
        turnId: messageId,
        returned: false,
        delivery,
      };
      await delivered;
      // A delivery also returns without its host queuing the turn, when the
      // turn's outcome was already on record or the turn was withdrawn.
      admission.attempt = { turnId: messageId, returned: true };
      return;
    } catch (error) {
      // A host can queue the turn and then drop it (a refused or closing
      // host, a failed outcome check), so a failed attempt is never held.
      admission.attempt = undefined;
      if (attempt === TERMINAL_DELIVERY_ATTEMPTS) throw error;
      await sleep(TERMINAL_DELIVERY_RETRY_DELAY_MS);
      if (!ownerAlive()) throw error;
    }
  }
}

async function notifyTerminalState(
  state: ReplRunState,
  turn: ReturnType<typeof replOutputToSessionTurn>,
  admission: TerminalAdmission,
  requestAttribution: ClientRequestAttribution | undefined
): Promise<void> {
  const messageId = getScriptTerminalDeliveryId(state);
  if (!messageId) return;
  await notifyTerminalTurn({
    requestAttribution,
    sessionId: state.parentSessionId,
    messageId,
    turn,
    admission,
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

async function isTerminalPublished(state: ReplRunState): Promise<boolean> {
  // An interrupt notice already told the model about this run; its remaining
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

/**
 * Observe one exact outer ToolResult's append. `settled` gets the id of the
 * message the transcript stored it in, or undefined when the append failed.
 */
export function observeOuterToolResultAppend(params: {
  sessionId: string;
  toolUseId: string;
  expectedOutput?: () => readonly ReplOutputContent[];
  settled(messageId: string | undefined): void;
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
  const settle = (messageId: string | undefined): void => {
    if (finished) return;
    finished = true;
    unsubscribe();
    params.settled(messageId);
  };
  const onMessageCreated = (event: {
    sessionId: string;
    message: FactoryDroidMessage;
  }): void => {
    if (matchingResult(event)) settle(event.message.id);
  };
  const onToolMessage = (event: {
    sessionId: string;
    message: FactoryDroidMessage;
  }): void => {
    // ToolMessage settles after the append attempt. MessageCreated fires first
    // on success, so an unmatched prior success means the append failed.
    if (matchingId(event)) settle(undefined);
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

  // Runs whose start waits for its evaluation lock, before their durable
  // state exists. A WaitForScript sent beside the Script can ask then.
  private readonly startingRuns = new Map<string, ReplRunIdentity>();

  // This existing per-run delivery owner also retains the producer after its
  // live evaluation drains, until deferred output/terminal publication ends.
  // Never persist it: recovery by a different process/auth owner is unknown.
  private readonly outputDeliveryStates = new Map<
    string,
    {
      activeReservation?: string;
      requestAttribution?: ClientRequestAttribution;
    }
  >();

  /**
   * Every queued notify() turn this process admitted and has not seen
   * settle, one hold per admission. Each keeps its notification out of any
   * other message id until it settles, whoever owns it. Only a live owner's
   * hold paces queued turns: admitted, it keeps that notification out of a
   * second queued turn until its outcome is durable; retrying, it keeps the
   * failed turn's place, and the notifications behind it, through its backoff.
   */
  private readonly pendingQueuedOutput = new Set<QueuedOutputHold>();

  /**
   * Refused completions of each queued notify() turn, by message id. One at
   * the cap is not queued again by this process.
   */
  private readonly queuedOutputRefusals = new Map<string, number>();

  readonly retained = new RetainedResults();

  private readonly nested = new NestedCalls(this);

  /** Runs an interrupt terminated whose notice the session has not persisted yet. */
  private readonly pendingInterruptNotices = new Map<
    string,
    Map<string, PendingInterruptNotice>
  >();

  /** Live runs already named in a turn-end reminder. */
  private readonly turnEndRemindedToolUseIds = new Set<string>();

  private exitStop: Promise<void> | undefined;

  /**
   * The lifetime of the starts begun since the last shutdown. A shutdown and
   * the exit stop end it before taking their snapshot, so a start still
   * acquiring its run's lock stops instead of adding a run the snapshot
   * missed. Once the exit stop has begun none is ended again: a later start
   * still acquires and may replay a recorded run, and `exitStop` alone
   * refuses its new one.
   */
  private generation = new AbortController();

  constructor() {
    this.lifecycle = new RunLifecycleCore({
      readState: (identity) =>
        readReplRunState(this.rootDir, identity) ?? undefined,
      mutateState: async (identity, update) =>
        await mutateReplRunState(this.rootDir, identity, update),
      missingRunError: (identity) => new ScriptRunNotFoundError(identity.runId),
      isActive: isActiveScriptRunState,
      fenceState: (state, cancellation, interruptReason) =>
        isActiveScriptRunState(state)
          ? fenceScriptRunState(state, cancellation, interruptReason)
          : state,
      projectWaitResult: scriptRunStateToWaitResult,
      reconcileAbandoned: async (state) =>
        await this.reconcileAbandonedRun(
          identityFor(state.runId, state.parentSessionId)
        ),
      terminalDeliveryId: getScriptTerminalDeliveryId,
      isTerminalPublished: (state) => isTerminalPublished(state),
      // A count pins no owner of its own, so the agent reading it is the one
      // its turns would reach.
      admitsTurn: (identity) =>
        this.owesOutputTurn(identity, captureAgentLiveness()),
      deliverTerminal: async (state, admission) => {
        const messageId = getScriptTerminalDeliveryId(state);
        const identity = identityFor(state.runId, state.parentSessionId);
        await this.dispatchOutputEvents(identity);
        if (!fitsInlineTerminalResult(state)) {
          await this.markResultOwed(identity);
        }
        // Settlement reads this id's message in the transcript as proof that
        // the reservation was delivered, so one id must carry one payload. The
        // message exists only once this run's terminal turn was recorded, and
        // `isTerminalPublished` can still be false afterwards because output
        // stayed unreserved; reserving that output now would settle it as
        // delivered without ever sending it. It stays owed instead: a refused
        // notification's own retry carries it, and plain output waits for
        // WaitForScript, as the coalesced summary already tells the model.
        const terminalTurnRecorded =
          messageId !== undefined &&
          hasTranscriptMessageSync(state.transcriptPath, messageId);
        const output =
          messageId && !terminalTurnRecorded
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
            ),
            admission,
            this.outputDeliveryStates.get(this.outputReservationKey(identity))
              ?.requestAttribution
          );
          if (messageId) {
            await this.settleTerminalOutputAndResumeNotifications(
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
            await this.settleTerminalOutputAndResumeNotifications(
              identity,
              messageId,
              recorded
            );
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

  /**
   * Whether this process is evaluating a run or holds its publication: an
   * outer call observing it, or an interrupt notice not yet stamped on it.
   */
  observes(identity: ReplRunIdentity): boolean {
    return (
      this.lifecycle.hasLive(identity) ||
      this.lifecycle.hasPublicationHold(identity)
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
    if (this.lifecycle.hasPublicationHold(identity)) return;
    const { runDir } = getReplRunPaths(this.rootDir, identity);
    // Judge only records read under the lock: callers may hold a snapshot
    // taken before the delivery that just settled its output, or before an
    // interrupt notice stamped the run. Two publication paths can release one
    // run at once (a queued output turn finishing and the terminal wake-up
    // landing), and the one holding the lock may have read the record before
    // the other settled it, so a release waits for the lock instead of
    // leaving the run on disk until the next startup. An outer call can start
    // observing the run during that wait, so its hold is checked again under
    // the lock.
    const releasable = (
      current: ReplRunState | null,
      carriedByToolResult: boolean
    ) =>
      current !== null &&
      current.toolUseId === state.toolUseId &&
      !this.lifecycle.hasPublicationHold(identity) &&
      isReleasableScriptRunState(current, carriedByToolResult);
    const releaseUnderLock = (carriedByToolResult: boolean) =>
      deleteReplRun(
        runDir,
        (current) => releasable(current, carriedByToolResult),
        { waitMs: RUN_RELEASE_LOCK_WAIT_MS }
      );
    try {
      if (await releaseUnderLock(false)) {
        this.outputDeliveryStates.delete(this.outputReservationKey(identity));
        return;
      }
      // A result its notice could not carry is proven by the outer ToolResult
      // in the transcript. That read stays outside the lock, so the record is
      // judged again under it once the proof is in.
      if (
        !releasable(readReplRunState(this.rootDir, identity), true) ||
        !(await hasTerminalOuterToolResult(state))
      ) {
        return;
      }
      if (await releaseUnderLock(true)) {
        this.outputDeliveryStates.delete(this.outputReservationKey(identity));
      }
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
   * Any other missing run gets the session's running Scripts, starting ones
   * included, or the bare error when they cannot be listed.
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
    if (transcriptPath) {
      const index = await buildSessionPublicationIndex(transcriptPath);
      // The Script call's own ToolUse id is its run id; a WaitForScript naming
      // the id only proves that something asked about it.
      if (
        index.lifecycleCallsByToolCallId
          .get(identity.runId)
          ?.includes(identity.runId)
      ) {
        return new MetaError(
          'Script run already finished and reported its result in this session; there is nothing left to wait for',
          { runId: identity.runId }
        );
      }
    }
    // Taken before the scan: a start that leaves this set during the scan
    // has already written the state the scan then reads.
    const starting = [...this.startingRuns.values()]
      .filter((run) => run.parentSessionId === identity.parentSessionId)
      .map(({ runId }) => runId);
    const running: ReplRunState[] = [];
    try {
      for await (const { state } of iterateReplRunDirectories(this.rootDir)) {
        if (
          state?.parentSessionId === identity.parentSessionId &&
          isActiveScriptRunState(state)
        ) {
          running.push(state);
        }
      }
    } catch (listError) {
      logException(listError, '[Script] Failed to list session runs', {
        sessionId: identity.parentSessionId,
      });
      return error;
    }
    // A run still taking its lock is the newest, then one not yet admitted,
    // which has no start time.
    const durable = running
      .sort(
        (a, b) =>
          (b.evaluationStartedAt ?? Infinity) -
          (a.evaluationStartedAt ?? Infinity)
      )
      .map(({ runId }) => runId);
    return new ScriptRunNotFoundError(identity.runId, [
      ...new Set([...starting, ...durable]),
    ]);
  }

  /**
   * Repair abandoned runs' transcripts before their parent session loads.
   * Durable writes only: every session turn goes through the daemon, which
   * admits it only once this load has answered, so a turn awaited here would
   * wait on the load that is waiting on it. Owed output and wake-ups are
   * published by the publisher `prepareSessionDeliveries` returns.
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

  /**
   * Classify every terminal run of a session about to load, and return the
   * publisher to call once the load has answered. Like reconcileSession this
   * queues no turn, so the load awaits it. The publisher owes each run not
   * yet published from its call, before any await, so the load's answer
   * already counts them. It lists the session's runs again once the load has
   * answered, which skips state it can no longer read and finds runs written
   * since, and queues each run's owed notify() turns first, so they precede
   * the wake-up that reports the run's end. Those turns can publish a run or
   * expose output a reservation hid, so each run is read again after its
   * turns, and the model is woken once from that answer: a single owed run
   * takes the ordinary per-run turn, several owed runs are folded into one
   * summary turn instead of a burst of concurrent turns, and a run no longer
   * owed stops counting. A run live when the load prepares stays its owner's
   * to publish throughout. Its promise settles with every delivery and never
   * rejects.
   */
  async prepareSessionDeliveries(
    parentSessionId: string
  ): Promise<() => Promise<void>> {
    const persisted = [
      ...iterateReplRunStatesForSession(this.rootDir, parentSessionId),
    ];
    const live = new Set(
      persisted.flatMap((state) =>
        this.lifecycle.hasLive(state) ? [state.runId] : []
      )
    );
    const prepared = await this.classifyTerminalRuns(
      parentSessionId,
      persisted.filter((state) => !live.has(state.runId))
    );
    const owed = [
      ...[...prepared.recorded.values()].flat(),
      ...prepared.unread,
    ];
    const classified = new Set(
      [...owed, ...prepared.published].map((state) => state.runId)
    );

    return () => {
      const deliveries: Array<Promise<void>> = [];
      const settle = (delivery: Promise<void>) =>
        delivery.catch((error: unknown) => {
          logException(
            error,
            '[Script] Failed to publish owed session deliveries',
            { sessionId: parentSessionId }
          );
        });
      const deliverBatch = (batch: {
        batchId: string;
        states: ReplRunState[];
        recorded: boolean;
      }) =>
        settle(
          this.lifecycle.deliverOwed(
            batch.states,
            async (admission) =>
              await this.deliverCoalescedTerminalStates({
                ...batch,
                parentSessionId,
                admission,
              })
          )
        );
      // Listed before the first await, so the span owes from its start every
      // run written since the load prepared that it may publish, beside the
      // runs the load's answer already owes. The listing runs inside the
      // settled body, so a directory it cannot read fails this load's
      // deliveries like any other error instead of escaping the load.
      const route = async () => {
        const listed = [
          ...iterateReplRunStatesForSession(this.rootDir, parentSessionId),
        ].filter((state) => !live.has(state.runId));
        const added = listed.filter(
          (state) =>
            !classified.has(state.runId) &&
            this.recoverableDeliveryId(state) !== undefined
        );
        await this.lifecycle.owe([...owed, ...added], async () => {
          const recovered: ReplRunState[] = [];
          for (const listedState of listed) {
            let state = listedState;
            if (!this.lifecycle.hasLive(state)) {
              const identity = identityFor(state.runId, state.parentSessionId);
              try {
                await this.dispatchOutputEvents(identity, true);
              } catch (error) {
                logException(error, '[Script] Failed to publish owed output', {
                  runId: state.runId,
                });
              }
              // Like a run the listing could not read, a run removed or
              // unreadable since it was listed is left out of this load's
              // wake-up instead of holding back the others.
              let current: ReplRunState | null;
              try {
                current = readReplRunState(this.rootDir, identity);
              } catch (error) {
                logException(
                  error,
                  '[Script] Failed to read a run after publishing its owed output',
                  { runId: state.runId }
                );
                continue;
              }
              if (!current) continue;
              state = current;
            }
            recovered.push(state);
          }
          const { published, recorded, unread } =
            await this.classifyTerminalRuns(parentSessionId, recovered);
          // Every delivery owes its runs before its first await, so this span
          // hands them over instead of waiting on them, and stops owing the
          // runs the replay published.
          for (const state of published) {
            deliveries.push(settle(this.lifecycle.terminalPublished(state)));
          }
          for (const [batchId, states] of recorded) {
            deliveries.push(deliverBatch({ batchId, states, recorded: true }));
          }
          if (unread.length === 1) {
            deliveries.push(this.lifecycle.notify(unread[0]!));
          } else if (unread.length > 1) {
            // One publication shares one output budget. The batch formatter
            // retains a common producer, or seals mixed producers as unknown.
            deliveries.push(
              deliverBatch({
                batchId: getScriptTerminalBatchDeliveryId(
                  parentSessionId,
                  unread
                ),
                states: unread,
                recorded: false,
              })
            );
          }
        });
      };
      return settle(route()).then(async () => {
        await Promise.all(deliveries);
      });
    };
  }

  /**
   * Classify the terminal runs among `states` that nothing else publishes,
   * reading each transcript once.
   */
  private async classifyTerminalRuns(
    parentSessionId: string,
    states: readonly ReplRunState[]
  ): Promise<{
    published: ReplRunState[];
    recorded: Map<string, ReplRunState[]>;
    unread: ReplRunState[];
  }> {
    const indexes = new Map<string, SessionPublicationIndex | undefined>();
    const published: ReplRunState[] = [];
    // A delivery already in the transcript was admitted by a turn whose
    // outcome never became durable. It is sent again under its id only so its
    // host writes that outcome: AgentLoop does not append it twice, so it
    // carries nothing new, and output it left out stays owed to WaitForScript,
    // as its text says. Only runs the model has not read are folded into one
    // summary.
    const recorded = new Map<string, ReplRunState[]>();
    const unread: ReplRunState[] = [];
    for (const state of states) {
      const deliveryId = this.recoverableDeliveryId(state);
      if (!deliveryId) continue;
      let index = indexes.get(state.transcriptPath);
      if (!indexes.has(state.transcriptPath)) {
        index = await buildSessionPublicationIndex(state.transcriptPath).catch(
          (error: unknown) => {
            logException(
              error,
              '[Script] Failed to index a session transcript for owed deliveries',
              { sessionId: parentSessionId }
            );
            return undefined;
          }
        );
        indexes.set(state.transcriptPath, index);
      }
      // A failed classification skips wake-ups, not output or transcript repairs.
      if (!index) continue;
      if (isTerminalPublishedInIndex(state, index)) {
        published.push(state);
      } else if (index.deliveryMessageIds.has(deliveryId)) {
        const members = recorded.get(deliveryId);
        if (members) members.push(state);
        else recorded.set(deliveryId, [state]);
      } else {
        unread.push(state);
      }
    }
    unread.sort((left, right) => left.runId.localeCompare(right.runId));
    return { published, recorded, unread };
  }

  /**
   * The terminal delivery a load may publish `state` under: none while it
   * runs, or while something else holds its publication.
   */
  private recoverableDeliveryId(state: ReplRunState): string | undefined {
    return this.lifecycle.hasPublicationHold(state)
      ? undefined
      : getScriptTerminalDeliveryId(state);
  }

  private pendingOutputBytes(state: ReplRunState): number {
    const pendingStart =
      state.outputReservation?.through ?? state.outputDeliveredThrough ?? 0;
    return Buffer.byteLength(
      JSON.stringify((state.output ?? []).slice(pendingStart))
    );
  }

  /**
   * Publish one message carrying several runs' terminal results, and return
   * the states of the runs it published. A message already `recorded` in the
   * transcript is final: sending it again settles its outcome but reserves no
   * output and decides no result debt, since nothing it sends now would reach
   * the model.
   */
  private async deliverCoalescedTerminalStates({
    parentSessionId,
    batchId,
    states,
    recorded,
    admission,
  }: {
    parentSessionId: string;
    batchId: string;
    states: readonly ReplRunState[];
    recorded: boolean;
    admission: TerminalAdmission;
  }): Promise<ReplRunState[]> {
    const ownerAlive = captureAgentLiveness();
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
    const requestAttribution = this.outputDeliveryStates.get(
      this.outputReservationKey(members[0]!.identity)
    )?.requestAttribution;
    const sameProducer = members.every((member) =>
      isDeepStrictEqual(
        requestAttribution,
        this.outputDeliveryStates.get(
          this.outputReservationKey(member.identity)
        )?.requestAttribution
      )
    );
    let published: boolean;
    try {
      await notifyTerminalTurn({
        requestAttribution: sameProducer ? requestAttribution : undefined,
        sessionId: parentSessionId,
        messageId: batchId,
        turn,
        admission,
      });
      const carried = hasTranscriptMessageSync(transcriptPath, batchId);
      for (const member of members) {
        await this.settleTerminalOutputAndResumeNotifications(
          member.identity,
          batchId,
          carried
        );
      }
      published = await getSessionService().hasAgentTurnOutcome({
        sessionId: parentSessionId,
        turnId: batchId,
      });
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
        await this.settleTerminalOutputAndResumeNotifications(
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
      // An agent that ends mid-delivery leaves the batch owed to the next
      // load, exactly as a single run's delivery does.
      if (!ownerAlive()) {
        logInfo('[Script] Left a terminal batch owed after its agent ended', {
          batchId,
          reason: 'owner-ended',
          cause: error,
        });
        return [];
      }
      throw error;
    }
    if (!published) return [];
    return members.flatMap(
      (member) => readReplRunState(this.rootDir, member.identity) ?? []
    );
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
              status: live.tasks.latestStatus,
            },
          }
        : {}),
    });
    return line === undefined ? [] : [{ type: 'text', text: line }];
  }

  /**
   * Observe a run through one exact outer Script lifecycle ToolUse. Every
   * observation, running or terminal, returns the output collected since the
   * previous one and keeps its publication hold until AgentLoop reports that
   * outer ToolResult's durable append, which settles that output as delivered.
   * AgentLoop appends a batch's ToolResults together, so with parallel calls a
   * running result's hold lasts until the slowest sibling returns; until
   * then the run's queued notify() turns and completion delivery wait behind
   * it. `onForegroundStop` stays registered only while `operation` runs.
   * `window` is the wait `operation` observes, read once it returns, so a
   * running result that came back late can say so.
   */
  async observeForegroundResult(params: {
    identity: ReplRunIdentity;
    outerToolUseId: string;
    publicationAborted?: AbortSignal;
    onForegroundStop?: (cause: ForegroundStopCause) => void;
    window?: ObservationWindow;
    operation(): Promise<ScriptRunWaitResult>;
  }): Promise<ScriptRunObservation> {
    const hold = this.lifecycle.acquirePublicationHold(
      params.identity,
      params.onForegroundStop
    );
    let finished = false;
    let reservedOutput: ReplOutputContent[] = [];
    let outputReservationReady = false;
    let publicationWasAborted = false;
    let observedTerminalSnapshot = false;
    let carriedInterruptNotice = false;
    let unsubscribe = (): void => {};
    let removePublicationAbortListener = (): void => {};
    /**
     * Settle this observation's output and return the run's state if its
     * ToolResult carried the terminal result and all of its output. Anything
     * less resumes publication here, while this call still owes the run, so
     * notify takes it over without a gap.
     */
    const handOff = async (published: boolean): Promise<ReplRunState[]> => {
      let shouldRetry = !published;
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
            if (observedTerminalSnapshot && !outputStillOwed) return [settled];
            shouldRetry = true;
          }
        }
      } catch (error) {
        shouldRetry = true;
        logException(error, '[Script] Failed to publish terminal handoff', {
          runId: params.identity.runId,
        });
      } finally {
        hold.release();
      }
      if (shouldRetry) {
        // Completion can race the state read above while this call's hold
        // still suppresses automatic publication. Resume only after releasing
        // the hold so either side of that boundary schedules the wake-up.
        await this.resumePublication(params.identity);
        return [];
      }
      const current = readReplRunState(this.rootDir, params.identity);
      if (current && isActiveScriptRunState(current)) {
        await this.dispatchOutputEvents(params.identity);
      }
      return [];
    };
    /** `resultMessageId`: the stored message of this call's ToolResult, if any. */
    const finish = async (resultMessageId?: string): Promise<void> => {
      if (finished) return;
      finished = true;
      unsubscribe();
      removePublicationAbortListener();
      const published = resultMessageId !== undefined;
      if (published && observedTerminalSnapshot) {
        // This ToolResult is the run's terminal publication, so an interrupt
        // notice naming the run would report the same stop twice. One that
        // carried the notice's words is the run's notice: its message names
        // the run here, before any await, so wrap-up writes none, and stamps
        // it.
        const pending = this.pendingInterruptNotice(params.identity);
        if (pending && carriedInterruptNotice) {
          pending.notice = Promise.resolve(resultMessageId);
          await this.stampInterruptNotice(params.identity, pending);
        } else {
          this.forgetInterruptNotice(params.identity);
        }
      }
      // The parent turn can end before this settles, and this call's hold
      // keeps notify from owing the run until handOff releases it.
      await this.lifecycle.deliverOwed(
        [params.identity],
        async () => await handOff(published)
      );
    };
    unsubscribe = observeOuterToolResultAppend({
      sessionId: params.identity.parentSessionId,
      toolUseId: params.outerToolUseId,
      expectedOutput: () => reservedOutput,
      settled: (messageId) => {
        finish(messageId).catch((error) => {
          logException(error, '[Script] Failed to settle outer publication', {
            runId: params.identity.runId,
          });
        });
      },
    });
    const abortPublication = () => {
      publicationWasAborted = true;
      if (!outputReservationReady) return;
      finish().catch((error) => {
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
        hold.stopForegroundRouting();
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
        const live = this.lifecycle.getLive(params.identity);
        // The run can end between the wait's answer and here. Marked after
        // its terminal commit, it would be listed until its evaluation let
        // it go.
        if (live && !live.background && this.isStillRunning(live)) {
          live.background = true;
          backgroundProcessTracker.notifyChanged();
        }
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
          await finish();
        }
        return { snapshot: result, output };
      }
      if (publicationWasAborted) await finish();
      const recorded =
        result.status === ScriptRunStatus.Failed
          ? readReplRunState(this.rootDir, params.identity)
          : null;
      const failure =
        recorded?.status === ScriptRunStatus.Failed
          ? recorded.failure
          : undefined;
      const notice = this.owedInterruptNotice(params.identity);
      carriedInterruptNotice = notice.length > 0;
      return {
        snapshot: result,
        output: [...reservedOutput, ...notice],
        ...(failure ? { failure } : {}),
      };
    } catch (error) {
      await finish();
      throw error;
    }
  }

  endForegroundTurn(
    identity: ReplRunIdentity,
    cause: ForegroundStopCause
  ): void {
    this.lifecycle.endForegroundTurn(identity, cause);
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
    const toolSignal = params.toolDependencies.abortSignal;
    const generation = this.generation.signal;
    const signal = toolSignal
      ? AbortSignal.any([toolSignal, generation])
      : generation;
    let lockToken: string;
    const startingKey = this.outputReservationKey(identity);
    this.startingRuns.set(startingKey, identity);
    try {
      lockToken = await acquireFileLock(paths.evaluationLockPath, {
        waitMs: RUN_START_LOCK_WAIT_MS,
        refuseBlocked: true,
        signal,
      });
      // Nothing awaits between here and createReplRunState, so no reader
      // finds the run in neither place.
      this.startingRuns.delete(startingKey);
    } catch (error) {
      this.startingRuns.delete(startingKey);
      const current = readReplRunState(this.rootDir, identity);
      if (current && current.toolUseId === toolUseId) {
        // Only this start's own signal ended the acquisition, so it publishes
        // the record as the join under the lock would have.
        if (error instanceof FileLockAbortedError)
          void this.lifecycle.notify(current);
        onDurableRunCreated?.();
        await this.waitForEvaluationAdmission(identity, toolUseId);
        return;
      }
      if (error instanceof FileLockAbortedError) throw new ToolAbortError();
      if (error instanceof FileLockTimeoutError) {
        let holder: { pids: number[] } | { cause: unknown };
        try {
          const owner = readFileLockOwnerSync(paths.evaluationLockPath);
          holder = { pids: owner ? [owner.pid] : [] };
        } catch (cause) {
          holder = { cause };
        }
        // The tool executor records only a thrown error's message, so the
        // holder reaches the log here or nowhere.
        logWarn('[Script] Run lock held at start', {
          runId: identity.runId,
          toolUseId,
          pid: process.pid,
          ...holder,
        });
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
        void this.lifecycle.notify(current);
        if (current.toolUseId === toolUseId) {
          existingRun = true;
        } else {
          throw new MetaError('Script run already exists', {
            runId: identity.runId,
          });
        }
      }

      if (!existingRun) {
        // Checked after the lock await and synchronously before the run is
        // registered, so a start its caller, a shutdown or the exit stop
        // ended during the await cannot add a run that stop never sees.
        if (this.exitStop || signal.aborted) throw new ToolAbortError();
        const source = params.script;
        const transcript = new PendingCallJournal<FactoryDroidMessage>();
        const running: ReplRunState = {
          ...identity,
          toolUseId,
          transcriptPath,
          status: ScriptRunStatus.Running,
          output: [],
          outputDeliveredThrough: 0,
        };
        createReplRunState(this.rootDir, running);
        this.outputDeliveryStates.set(this.outputReservationKey(identity), {
          requestAttribution: getClientRequestAttribution(),
        });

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
          tasks: new ScriptTasks(),
          transcript,
          cancellation: null,
          background: false,
          startedAt: Date.now(),
          label: runningScriptLabel(source),
          lastActivityAt: Date.now(),
          outputBytes: 0,
          outputItems: 0,
          modelTextBytes: 0,
          modelOutputCut: false,
          textCalls: 0,
          textAfterCap: 0,
          tally: new ScriptRunTally(),
          log: new ScriptLog({
            sessionId: parentSessionId,
            toolUseId,
            referenced: () => this.retained.logPaths(parentSessionId),
          }),
          outputAdmission: Promise.resolve(),
          exitRequested: false,
          callFailures: new Map(),
          mutations: 0,
          undefinedOutputs: 0,
          respondedBy: new Map(),
        };
        this.lifecycle.registerLive(handle);
        const endFenceWatch = this.watchFence(handle);
        const evaluation = this.evaluateRun({
          bridge: params.bridge,
          bindings: params.bindings,
          handle,
          source,
          inputs: params.inputs,
          toolDependencies: params.toolDependencies,
        }).finally(async () => {
          try {
            endFenceWatch();
            await handle.cancellation?.promise.catch(() => {});
            await handle.tasks.drainAdmissions();
            await handle.transcript.drainAdmissions();
            await handle.transcript.drainResults();
          } finally {
            await releaseFileLock(paths.evaluationLockPath, lockToken);
            this.lifecycle.deleteLive(handle);
            // A run let go with its row still up committed no end here.
            if (handle.background) backgroundProcessTracker.notifyChanged();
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

  /**
   * A stop requested by a process that does not hold the run can only write
   * its fence; the holder carries the stop out once a tick sees the fence,
   * and publishes its end as it would any end it reached on its own. The
   * returned end of the watch checks once more, since a fence can land as
   * the program ends.
   */
  private watchFence(handle: LiveEvaluation): () => void {
    const identity = identityFor(handle.runId, handle.parentSessionId);
    const check = () => {
      if (handle.cancellation?.kind === 'kill') return;
      let state: ReplRunState | null;
      try {
        state = readReplRunState(this.rootDir, identity);
      } catch (error) {
        logWarn('[Script] Run state unreadable while watching for a fence', {
          runId: handle.runId,
          cause: error,
        });
        return;
      }
      if (
        !state ||
        state.toolUseId !== handle.toolUseId ||
        !isActiveScriptRunState(state) ||
        isUnfencedScriptRunState(state)
      ) {
        return;
      }
      const cancellation: LifecycleCancellation =
        state.status === ScriptRunStatus.Killing ? 'kill' : 'interrupt';
      if (handle.cancellation?.kind === cancellation) return;
      // A stop of this process claims the run in the synchronous stretch
      // that asks for its fence (`claimLiveCancellation`), so a fence on an
      // unclaimed run came from another process (or is this process's own
      // stop that failed and gave its claim back).
      const foreign = !handle.cancellation;
      // The claim takes the cause the fence recorded; a fence that recorded
      // none is another process's stop named as a user's.
      void this.cancelEvaluation(identity, {
        cancellation,
        reason: scriptInterruptReason(state) ?? InterruptReason.User,
        // The fence carried out is already written and keeps its own cause.
        recordsCause: cancellation === 'interrupt',
      })
        .then((stopped) => {
          if (foreign) void this.lifecycle.notify(stopped);
        })
        .catch((error: unknown) => {
          logException(error, '[Script] Failed to carry out a fenced stop', {
            runId: handle.runId,
          });
        });
    };
    const tick = setInterval(check, FENCE_TICK_MS);
    tick.unref();
    return () => {
      check();
      clearInterval(tick);
    };
  }

  /** Permanently stop a run and terminalize every unresolved inner call. */
  async kill(params: ReplRunIdentity) {
    const identity = identityFor(params.runId, params.parentSessionId);
    let state: ReplRunState;
    try {
      // The model's kill records no cause, so a stop that joins it publishes
      // the ordinary notice.
      state = await this.cancelEvaluation(identity, {
        cancellation: 'kill',
        reason: InterruptReason.User,
        recordsCause: false,
      });
    } catch (error) {
      throw await this.explainMissingRun(identity, error);
    }
    // A terminal state has already won ownership. Its exported Tasks are now
    // controlled by TaskOutput/TaskStop; a later Script kill is a no-op.
    void this.lifecycle.notify(state);
    return scriptRunStateToWaitResult(state);
  }

  /** Kill a run because its foreground Script or WaitForScript was cancelled. */
  async interrupt(
    params: ReplRunIdentity,
    reason: InterruptReason
  ): Promise<ScriptRunWaitResult> {
    const state = await this.cancelEvaluation(
      identityFor(params.runId, params.parentSessionId),
      { cancellation: 'interrupt', reason, recordsCause: true }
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
   */
  runningScripts(parentSessionId: string): RunningScriptRun[] {
    return this.lifecycle
      .liveSnapshot()
      .filter(
        (handle) =>
          handle.parentSessionId === parentSessionId &&
          this.isStillRunning(handle)
      )
      .map((handle) => ({
        toolCallId: handle.toolUseId,
        label: handle.label,
        startedAt: handle.startedAt,
        status: 'running' as const,
      }));
  }

  /**
   * The session's runs that outlived their Script call, as the background
   * processes clients list: each named by its call, which is also what stops
   * it, with the pid of the worker evaluating it.
   */
  backgroundProcesses(
    parentSessionId: string
  ): SessionBackgroundProcessesSnapshot['processes'] {
    return this.lifecycle.liveSnapshot().flatMap((handle) =>
      handle.parentSessionId === parentSessionId && this.isListed(handle)
        ? [
            {
              id: handle.toolUseId,
              pid: handle.worker.pid,
              command: handle.label,
              startedAtMs: handle.startedAt,
              toolUseId: handle.toolUseId,
            },
          ]
        : []
    );
  }

  /**
   * How many of its runs the session is still owed, by the lifecycle's rule
   * ({@link RunLifecycleCore.countOwedRuns}). The turn that rule asks about
   * is, for a Script, one that may still carry the run's output
   * ({@link admitsOutputTurn}): a run an interrupt stopped (a user stop or a
   * shutdown) owes none, whether or not its interrupt notice is written yet.
   */
  countOwedRuns(
    parentSessionId: string,
    releases: (turnId: string) => boolean
  ): number {
    return this.lifecycle.countOwedRuns(parentSessionId, releases);
  }

  /** The completion turns {@link countOwedRuns} asks `releases` about. */
  heldCompletionTurnIds(parentSessionId: string): string[] {
    return this.lifecycle.heldCompletionTurnIds(parentSessionId);
  }

  completionQueued(parentSessionId: string): boolean {
    return this.lifecycle.completionQueued(parentSessionId);
  }

  /**
   * Whether a live run is still running. Its handle stays registered while
   * its evaluation cleans up after its terminal state is committed, so the
   * persisted state decides.
   */
  private isStillRunning(handle: LiveEvaluation): boolean {
    const state = readReplRunState(
      this.rootDir,
      identityFor(handle.runId, handle.parentSessionId)
    );
    return (
      state !== null &&
      isActiveScriptRunState(state) &&
      state.toolUseId === handle.toolUseId
    );
  }

  /**
   * Whether clients list the run ({@link backgroundProcesses}). The handle
   * alone decides, so a state that cannot be read fails no listing: the
   * terminal commit clears the mark, and only the process holding the handle
   * can make that commit.
   */
  private isListed(handle: LiveEvaluation): handle is LiveEvaluation & {
    worker: NonNullable<LiveEvaluation['worker']>;
  } {
    return handle.background && handle.worker !== null;
  }

  /**
   * Stop every live run of a session because its agent was stopped or its
   * host is closing it: an `interrupt` leaves the background Tasks the runs
   * detached running, and a `kill` closes them too, for a session nothing
   * reads again. Script is a meta tool call, so this follows the direct-tool
   * policy: runs the model already released as running are cancelled too,
   * and their nested calls are interrupted. The terminated runs wait for
   * publishInterruptNotice, which is how a run with no outer tool call left
   * to report through reaches the model.
   *
   * Either strength resolves with the runs the stop left cancelled, which
   * the notice names.
   *
   * Only a run still running as the stop arrives is this stop's to cancel and
   * name. One already terminal ended by itself or by an earlier stop: it is
   * left as it is, and so is the notice an earlier stop still owes it.
   *
   * Every run the stop takes is held for that notice before this first
   * awaits, so a caller that starts it with the stop keeps the runs' output
   * out of new turns while their cancellations are still running. A run its
   * stop did not cancel goes back to automatic publication.
   *
   * `only` narrows the stop to the run of that Script call, if clients list
   * it ({@link backgroundProcesses}): a person's stop of one background run.
   * `held` is told each run the stop takes as it is held, so a host whose
   * turn goes on can refuse what the run had already queued for it.
   * `formatNotice` is what the stop tells the model of the runs it takes,
   * which an automatic cleanup words for itself.
   */
  async interruptSession(
    parentSessionId: string,
    reason: InterruptReason,
    {
      cancellation = 'interrupt',
      only,
      held,
      formatNotice = getScriptInterruptNoticeText,
    }: {
      cancellation?: LifecycleCancellation;
      only?: string;
      held?: (run: ReplRunIdentity) => void;
      formatNotice?: ScriptStopNotice;
    } = {}
  ): Promise<ReplRunState[]> {
    const handles = this.lifecycle
      .liveSnapshot()
      .filter(
        (handle) =>
          handle.parentSessionId === parentSessionId &&
          (only === undefined ||
            (handle.toolUseId === only && this.isListed(handle)))
      );
    const settled = await Promise.allSettled(
      handles.map(async (handle): Promise<ReplRunState | null> => {
        if (!this.isStillRunning(handle)) return null;
        const identity = identityFor(handle.runId, parentSessionId);
        this.holdForInterruptNotice(identity, formatNotice);
        try {
          held?.(identity);
          const state = await this.cancelEvaluation(identity, {
            cancellation,
            reason,
            recordsCause: true,
          });
          // The claim that stopped the run, this stop's or an earlier one it
          // joined, recorded the cause the run's nested results name.
          const claim = handle.cancellation;
          if (state.status !== ScriptRunStatus.Cancelled || !claim) {
            this.releaseInterruptHold(identity);
            return state;
          }
          this.recordInterruptStop(state, claim.reason);
          return state;
        } catch (error) {
          this.releaseInterruptHold(identity);
          throw error;
        }
      })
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
      if (outcome.value?.status === ScriptRunStatus.Cancelled) {
        terminated.push(outcome.value);
      }
    });
    return terminated;
  }

  private holdForInterruptNotice(
    identity: ReplRunIdentity,
    formatNotice: ScriptStopNotice
  ): void {
    const pending =
      this.pendingInterruptNotices.get(identity.parentSessionId) ??
      new Map<string, PendingInterruptNotice>();
    if (!pending.has(identity.runId)) {
      pending.set(identity.runId, {
        hold: this.lifecycle.acquirePublicationHold(identity),
        formatNotice,
      });
    }
    this.pendingInterruptNotices.set(identity.parentSessionId, pending);
  }

  /**
   * Give a held run the cancelled state its notice names, and the cause it
   * names it under. The hold is gone when the run's foreground ToolResult
   * already reported the stop, which leaves no notice to name it in.
   */
  private recordInterruptStop(
    state: ReplRunState,
    reason: InterruptReason
  ): void {
    const pending = this.pendingInterruptNotice(state);
    if (pending) pending.stopped = { state, reason };
  }

  /**
   * Drop the hold of a run its stop did not cancel. Notifications the hold
   * kept back and a terminal transition that landed under it woke nothing,
   * so publication resumes here, without making the stop wait for it.
   */
  private releaseInterruptHold(identity: ReplRunIdentity): void {
    this.forgetInterruptNotice(identity);
    void this.lifecycle
      .owe([identity], () => this.resumePublication(identity))
      .catch((error: unknown) => {
        logException(
          error,
          '[Script] Failed to resume publication after a stop',
          {
            runId: identity.runId,
          }
        );
      });
  }

  /**
   * Resume a run's automatic publication once whatever held it back lets go:
   * a retry backoff, an outer call's hold, or an interrupt notice's. Owed
   * notifications are queued first, since a terminal result must not stand
   * in for them, and the terminal lifecycle is woken from the state that
   * leaves. A notification that cannot be queued stays owed and does not
   * cost the run its wake-up.
   */
  private async resumePublication(identity: ReplRunIdentity): Promise<void> {
    await this.dispatchOutputEvents(identity).catch((error: unknown) => {
      logException(error, '[Script] Failed to queue owed output', {
        runId: identity.runId,
      });
    });
    const current = readReplRunState(this.rootDir, identity);
    if (current && !isActiveScriptRunState(current)) {
      void this.lifecycle.notify(current);
    }
  }

  /**
   * Write the LLM-only notice for runs interruptSession terminated into
   * their session's transcript, one per cause their stops recorded and in
   * their stops' own words, then stamp them so recovery treats the notice
   * as their terminal publication. `updateAction` publishes each stored
   * notice to that session's live history.
   */
  async publishInterruptNotice(
    parentSessionId: string,
    updateAction: (action: StateAction) => void
  ): Promise<void> {
    const pending = this.pendingInterruptNotices.get(parentSessionId);
    if (!pending) return;
    // A run stays pending until its stamp is written, so this process
    // neither queues its output nor publishes or releases it until the
    // durable stamp takes over. A run still being cancelled waits for the
    // next notice, which names it stopped.
    const stopped = [...pending.values()].filter(
      (
        entry
      ): entry is PendingInterruptNotice & {
        stopped: NonNullable<PendingInterruptNotice['stopped']>;
      } => entry.stopped !== undefined
    );
    // A pending run an earlier notice names gets no second one: that notice
    // is still being written, or its stamp failed.
    const unnamed = stopped.filter(({ notice }) => notice === undefined);
    // One notice per wording and cause: the first is written in this call,
    // each next one once the one before it settled, so their rows keep the
    // causes' order.
    let earlier: Promise<unknown> | undefined;
    for (const [formatNotice, worded] of Map.groupBy(
      unnamed,
      (entry) => entry.formatNotice
    )) {
      for (const [reason, entries] of Map.groupBy(
        worded,
        (entry) =>
          scriptInterruptReason(entry.stopped.state) ?? entry.stopped.reason
      )) {
        const write = async () => {
          const text = formatNotice(
            entries.map(({ stopped: { state } }) => state),
            reason
          );
          const id = generateHarnessReminderMessageId(
            HarnessReminder.ScriptInterrupted
          );
          const stored = await persistLlmOnlyReminder(updateAction, text, {
            messageId: id,
            sessionId: parentSessionId,
          });
          return stored ? id : undefined;
        };
        const notice = (earlier ? earlier.then(write) : write()).catch(
          (error: unknown) => {
            logException(error, '[Script] Failed to write interrupt notice');
            return undefined;
          }
        );
        // Named before any write settles, so a call that enters meanwhile
        // waits for these notices instead of writing a second one.
        for (const entry of entries) entry.notice = notice;
        earlier = notice;
      }
    }
    await Promise.all(
      stopped.map(
        async (entry) =>
          await this.stampInterruptNotice(
            identityFor(entry.stopped.state.runId, parentSessionId),
            entry
          )
      )
    );
  }

  /**
   * Stamp a run with the message that told the model of its stop, once that
   * message is stored: the notice `entry` names, or the outer ToolResult that
   * carried its words. The stamp takes over from the pending notice as what
   * keeps the output the run still owes pull-only.
   */
  private async stampInterruptNotice(
    identity: ReplRunIdentity,
    entry: PendingInterruptNotice
  ): Promise<void> {
    const noticeId = await entry.notice;
    // The run's outer call published it while the notice was written.
    if (this.pendingInterruptNotice(identity) !== entry) return;
    // A notice the transcript does not hold names no run, so the run
    // stays held: nothing of it starts a turn after the stop, and the
    // next notice names it. The stop ended the delivery its parent's Idle
    // waits on, which a stamped run releases at its stamp.
    if (noticeId === undefined) {
      entry.notice = undefined;
      getBackgroundTaskCompletionInjector().releaseScriptRun(identity);
      return;
    }
    try {
      const stamped = await mutateReplRunState(
        this.rootDir,
        identity,
        (current) =>
          isActiveScriptRunState(current)
            ? current
            : { ...current, interruptNoticeMessageId: noticeId }
      );
      this.forgetInterruptNotice(identity);
      void this.lifecycle.notify(stamped);
    } catch (error) {
      // The run's outer call published it and released its state first.
      if (error instanceof ScriptRunNotFoundError) {
        this.forgetInterruptNotice(identity);
        return;
      }
      // Still pending: the next notice stamps it again.
      logException(error, '[Script] Failed to record interrupt notice', {
        runId: identity.runId,
      });
    }
  }

  private pendingInterruptNotice(
    identity: ReplRunIdentity
  ): PendingInterruptNotice | undefined {
    return this.pendingInterruptNotices
      .get(identity.parentSessionId)
      ?.get(identity.runId);
  }

  /**
   * What the interrupt notice a stop owes the run says beyond the outer
   * ToolResult that reports the run in the notice's place: a model waiting
   * on a run reads there why it stopped, under the cause the notice would
   * name and in the stop's own words.
   */
  private owedInterruptNotice(identity: ReplRunIdentity): ReplOutputContent[] {
    const pending = this.pendingInterruptNotice(identity);
    if (!pending) return [];
    const state = readReplRunState(this.rootDir, identity);
    if (state?.status !== ScriptRunStatus.Cancelled) return [];
    const reason = scriptInterruptReason(state) ?? pending.stopped?.reason;
    return reason === undefined
      ? []
      : [{ type: 'text', text: pending.formatNotice([state], reason, true) }];
  }

  private forgetInterruptNotice(identity: ReplRunIdentity): void {
    const pending = this.pendingInterruptNotices.get(identity.parentSessionId);
    pending?.get(identity.runId)?.hold.release();
    pending?.delete(identity.runId);
    if (pending?.size === 0) {
      this.pendingInterruptNotices.delete(identity.parentSessionId);
    }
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

  /**
   * Wait until a run stops running, or return its current state on timeout
   * or once the session queues steering for its running turn.
   */
  async wait(params: WaitForScriptRunParams): Promise<ScriptRunWaitResult> {
    const identity = identityFor(params.runId, params.parentSessionId);
    try {
      await this.waitForEvaluationAdmission(identity);
      return await this.lifecycle.wait({
        identity,
        timeoutMs: params.timeoutMs,
        isReleased: () => hasQueuedSteering(params.parentSessionId),
      });
    } catch (error) {
      throw await this.explainMissingRun(identity, error);
    }
  }

  /**
   * Stop local workers without inventing a user or model cancellation.
   * Durable active state remains recoverable by the next owner.
   */
  async shutdown(): Promise<void> {
    this.endGeneration();
    // A sandbox enforcement reset invalidates the delivery owner immediately.
    this.outputDeliveryStates.clear();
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
   * Droid is exiting, so every run this process holds stops, detached work
   * included, once: every exit kill starts it (`stopBeforeExitKill`), and a
   * later kill joins the stop the first one started. From the first call no
   * new run starts, so the runs it stops are all there are. Settles when
   * every stop has, or when the exit's budget for them runs out.
   */
  stopForExit(): Promise<void> {
    this.endGeneration();
    this.exitStop ??= this.stopHeldRuns();
    return this.exitStop;
  }

  private endGeneration(): void {
    if (this.exitStop) return;
    this.generation.abort();
    this.generation = new AbortController();
  }

  /**
   * Each run is claimed for the stop before its fence can be read, so the
   * fence watch reads the exit's fence as this process's own stop and the
   * wake-up stays owed to the run's next owner. The program is aborted on
   * the claim, ahead of its fence when the state lock is busy, so a worker
   * the exit kill ends meanwhile ends the stop instead of failing the run.
   * The reminders the run's nested results already carried are recorded
   * beside the stop, which would otherwise admit them only after its worker
   * is gone. The exit is held for all of it, inside one budget: an exit
   * owner with a deadline of its own (the TUI) abandons the shutdown hooks
   * long before a stop settles.
   */
  private async stopHeldRuns(): Promise<void> {
    // Teardown invalidates the delivery owner immediately.
    this.outputDeliveryStates.clear();
    const handles = this.lifecycle.liveSnapshot();
    const stops = handles.flatMap((handle) => {
      const identity = identityFor(handle.runId, handle.parentSessionId);
      const stopped = this.claimLiveCancellation(handle, {
        cancellation: 'kill',
        reason: InterruptReason.Shutdown,
        recordsCause: false,
      });
      handle.controller.abort();
      return [
        stopped.catch((error: unknown) => {
          logException(error, '[Script] Failed to stop run at exit', {
            runId: handle.runId,
          });
        }),
        this.admitClosingLine(identity, handle, 'cancelled').catch(
          (error: unknown) => {
            logWarn('[Script] Owed reminders not recorded at exit', {
              runId: handle.runId,
              cause: error,
            });
          }
        ),
      ];
    });
    const settled = withTimeout(Promise.all(stops), EXIT_STOP_BUDGET_MS);
    getShutdownCoordinator().deferExit(settled);
    // Every stop catches its own failure, so only the budget rejects.
    await settled.catch(() => {
      logWarn(
        '[Script] Runs still stopping at exit; their next owner ends them',
        {
          count: handles.filter(
            (handle) => this.lifecycle.getLive(handle) === handle
          ).length,
          timeout: EXIT_STOP_BUDGET_MS,
        }
      );
    });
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
    bindings: readonly ScriptBinding[];
    handle: LiveEvaluation;
    source: string;
    inputs?: Readonly<Record<string, string>>;
    toolDependencies: CliClientToolDependencies;
  }): Promise<void> {
    const { bindings, handle } = params;
    const identity = identityFor(handle.runId, handle.parentSessionId);
    let completed = false;
    try {
      if (handle.controller.signal.aborted) return;
      const allowedToolBindings = new Map(
        bindings.map(({ path, selector }) => [scriptPathKey(path), selector])
      );
      const worker = await acquireReplWorker({
        sessionId: handle.parentSessionId,
        cwd: params.toolDependencies.workingDirectoryFullPath,
        signal: handle.controller.signal,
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
        bindings: [...bindings],
        abortSignal: handle.controller.signal,
        onContent: async (content, textCallId) =>
          await this.enqueueOutputAdmission(handle, async () => {
            await this.admitOutputItem(identity, handle, {
              content,
              textCallId,
            });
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
          handle.tasks.accept(call);
          handle.tally.dispatched();
          if (handle.tasks.isTaskToolName(call.toolName)) {
            // The parent's Idle waits for this run's own result from here: an
            // awaited child's result reaches the program first.
            getBackgroundTaskCompletionInjector().trackScriptRun({
              parentSessionId: handle.parentSessionId,
              runId: handle.runId,
            });
          }
          const message = createCallMessage(handle, call);
          handle.transcript.admit({
            callId: call.toolUseId,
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
        // A host-side rejection the worker received (a transcript admission
        // or result append that failed) settles the call for the closing
        // line as a tool's own error does; the program has the rejection.
        // It says nothing about a launch: only the tool's answer does.
        onToolCallRefused: (call) => {
          handle.tally.settled(call);
        },
        onTaskClaimed: (toolUseId) => handle.tasks.claim(toolUseId),
        onToolCall: async (call) => {
          handle.lastActivityAt = Date.now();
          try {
            return await this.nested.invokeTool({
              bridge: params.bridge,
              handle,
              toolDependencies: params.toolDependencies,
              allowedToolBindings,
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
      if (launchedInFusionContext(params.toolDependencies)) {
        await this.ensureAdmittedCallsPersisted(handle);
        // Settle detached Task launches too, so a failed one is reported in
        // this result rather than after it. A launch is tracked only once its
        // call record is durable, so this waits for the records first.
        await handle.tasks.drainAdmissions();
        if (handle.exitRequested) {
          await handle.tasks.drainCommitted();
        }
      } else {
        if (handle.exitRequested) {
          await handle.tasks.drainAdmissions();
          await handle.tasks.drainCommitted();
        }
        await this.ensureAdmittedCallsPersisted(handle);
      }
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
      // A refused launch the program never claimed fails a run that ended
      // well, so a failure is published here too.
      const ended = await this.terminalizeRun(identity, {
        kind: handle.exitRequested ? 'exited' : 'completed',
      });
      if (ended.toolUseId !== handle.toolUseId) return;
      completed = ended.status === ScriptRunStatus.Completed;
      if (completed || ended.status === ScriptRunStatus.Failed) {
        void this.lifecycle.notify(ended);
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
      await handle.tasks.drainCommitted();
      await this.retryAdmittedCallRecords(handle);
      await handle.transcript.drainResults();
      // A failed run still hands back what it emitted; the closing line says
      // where it stopped and which results it retained, so a chained edit →
      // test → verify that dies midway is not a blank.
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
        cause: error,
        stopAllTasks: handle.exitRequested,
      });
      if (
        failed.status === ScriptRunStatus.Failed &&
        failed.toolUseId === handle.toolUseId
      ) {
        void this.lifecycle.notify(failed);
      }
    } finally {
      // Only a run this process completed as its own, with nothing stopping
      // it by then, parks its worker for the session's next run.
      await this.disposeWorker(
        handle,
        completed && !handle.exitRequested && !handle.controller.signal.aborted
          ? 'complete'
          : 'abort'
      );
      handle.worker = null;
      await handle.log.settled();
      handle.log.close();
    }
  }

  /**
   * Append `section` to the run's log and name where its whole lives once the
   * write has landed: the section in the log, or why it is not there.
   */
  private async logSectionPointer(
    handle: LiveEvaluation,
    section: { heading: string; body: string }
  ): Promise<string> {
    const accepted = handle.log.append(section, {});
    await handle.log.settled();
    return handle.log.whole(section.heading, accepted);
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
    { content, textCallId }: { content: ReplWorkerContent; textCallId?: string }
  ): Promise<void> {
    let admitted: ReplOutputContent;
    if (content.type === 'text') {
      handle.textCalls += 1;
      const text = outputText(content.value, content.render);
      if (text === 'undefined') handle.undefinedOutputs += 1;
      const section = { heading: `## text ${handle.textCalls}`, body: text };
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
      let echoes = this.retained.echoes(handle.parentSessionId, content.value);
      if (echoes.previewed > 0) {
        await handle.log.settled();
        echoes = this.retained.echoes(handle.parentSessionId, content.value);
      }
      const shown =
        echoes.value === content.value
          ? text
          : outputText(echoes.value, content.render);
      const remaining = MODEL_TEXT_BUDGET_BYTES - handle.modelTextBytes;
      let whole = '';
      if (Buffer.byteLength(shown) > remaining) {
        whole = await this.logSectionPointer(handle, section);
        handle.modelOutputCut = true;
      }
      admitted = {
        type: 'text',
        text: boundText(shown, remaining, whole).text,
      };
      handle.modelTextBytes += Buffer.byteLength(admitted.text);
      handle.tally.emitted(passedThroughBytes(echoes.echoed, admitted.text));
    } else {
      admitted = content;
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
          `Script output exceeds the ${REPL_OUTPUT_MAX_ITEMS} item limit`,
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
      const nestedFailures = handle.tally.nestedFailuresEntry();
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
        const entries = [reminders?.entry, nestedFailures, closingLine].filter(
          (entry) => entry !== undefined
        );
        if (entries.length === 0) return current;
        return { ...current, output: [...(current.output ?? []), ...entries] };
      });
      reminders?.admitted();
    });
  }

  /**
   * Reports a detached Task launch that failed as host output in the
   * Script's result, since the program never sees that call's result.
   */
  async admitDetachedTaskFailure(
    handle: LiveEvaluation,
    failure: string
  ): Promise<void> {
    const text = `A tools.Task(...) call this Script did not await failed, so no subagent started:\n${failure}`;
    const identity = identityFor(handle.runId, handle.parentSessionId);
    await this.enqueueOutputAdmission(handle, async () => {
      await mutateReplRunState(this.rootDir, identity, (current) =>
        current.status === ScriptRunStatus.Running &&
        current.toolUseId === handle.toolUseId
          ? {
              ...current,
              output: [...(current.output ?? []), { type: 'text', text }],
            }
          : current
      );
    }).catch((admissionError: unknown) => {
      logWarn('[Script] detached Task failure not admitted', {
        runId: handle.runId,
        cause: admissionError,
      });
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
        `Script output exceeds the ${REPL_OUTPUT_MAX_BYTES / (1024 * 1024)} MiB aggregate limit`,
        ScriptFailureCategory.OutputLimit
      );
    }
    if (handle.outputItems + items > REPL_OUTPUT_MAX_ITEMS) {
      throw new ScriptRunError(
        `Script output exceeds the ${REPL_OUTPUT_MAX_ITEMS} item limit`,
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
  }): Promise<{ completion?: Promise<void> } | null> {
    const ownerAlive = captureAgentLiveness();
    return await queueSessionTurn({
      requestAttribution: this.outputDeliveryStates.get(
        this.outputReservationKey(params.identity)
      )?.requestAttribution,
      client: getTuiDaemonAdapter(),
      sessionId: params.identity.parentSessionId,
      messageId: params.messageId,
      text: params.text,
      content: params.content,
      role: MessageRole.User,
      visibility: MessageVisibility.LLMOnly,
      survivesProcess: true,
      // Decided after the durable-outcome lookup, the last await before the
      // host takes the turn: an agent end or a stop that lands during
      // any earlier step, that lookup included, withdraws it here.
      admit: () => this.admitsOutputTurn(params.identity, ownerAlive),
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
  }): Promise<{ completion?: Promise<void> } | null> {
    const turn = replOutputToSessionTurn(
      materializeOutputEntries(scriptOutputLabel(toolCallId), entries, true)
    );
    return await this.queueParentMessage({
      identity,
      messageId,
      ...turn,
    });
  }

  /**
   * Whether an interrupt (a user stop or a shutdown) stopped this run. Its
   * notice, recorded or still to be written at turn wrap-up, is the run's
   * publication, so the output the run still owes is pull-only through
   * WaitForScript. A notice still to be written is known in memory, so a
   * bare identity answers for it without the run's state.
   */
  private isStoppedByInterrupt(
    run: ReplRunIdentity & Pick<ReplRunState, 'interruptNoticeMessageId'>
  ): boolean {
    return (
      run.interruptNoticeMessageId !== undefined ||
      this.pendingInterruptNotice(run) !== undefined
    );
  }

  /**
   * Whether an automatic turn may still carry this run's output for the
   * owner `ownerAlive` checks: that owner has not ended, the run still has a
   * state, and no interrupt made the output pull-only. What memory
   * shows answers before the state is read: an ended owner or a stop whose
   * notice is still to be written admits no turn. Past those, a state that
   * cannot be read throws: it admits no turn.
   */
  private admitsOutputTurn(
    identity: ReplRunIdentity,
    ownerAlive: () => boolean
  ): boolean {
    if (!ownerAlive() || this.isStoppedByInterrupt(identity)) return false;
    const current = readReplRunState(this.rootDir, identity);
    return current !== null && !this.isStoppedByInterrupt(current);
  }

  /**
   * Whether the session is still owed this run: an automatic turn may still
   * carry its output ({@link admitsOutputTurn}). An Idle report reads the
   * count (countOwedRuns) and must not throw, so a state that cannot be read
   * keeps owed a run that nothing in memory has withdrawn: its owner has not
   * ended and no interrupt notice is pending. A run stays owed that way until
   * its state reads or the count no longer asks about it; a refused output,
   * through its one backoff (trackQueuedOutputCompletion).
   */
  private owesOutputTurn(
    identity: ReplRunIdentity,
    ownerAlive: () => boolean
  ): boolean {
    try {
      return this.admitsOutputTurn(identity, ownerAlive);
    } catch (error) {
      logWarn('[Script] Failed to read whether a run is still owed', {
        runId: identity.runId,
        cause: error,
      });
      return true;
    }
  }

  private trackQueuedOutputCompletion(
    identity: ReplRunIdentity,
    completion: Promise<void>,
    hold: QueuedOutputHold
  ): void {
    void completion
      .then(
        async () => {
          this.queuedOutputRefusals.delete(hold.messageId);
          await this.finishQueuedOutput(identity, hold);
          // Retained queued entries may have been the last thing a terminal
          // run owed; release it now rather than on the session's next load.
          const current = readReplRunState(this.rootDir, identity);
          if (current && !isActiveScriptRunState(current)) {
            await this.lifecycle.releaseIfPublished(current);
          }
        },
        async () => {
          // A failed completion does not prove its turn was withdrawn: a turn
          // already running keeps its copy. The hold stays through the backoff
          // so no other message id carries that copy's notification meanwhile.
          hold.phase = QueuedOutputHoldPhase.Retrying;
          const refusals =
            (this.queuedOutputRefusals.get(hold.messageId) ?? 0) + 1;
          this.queuedOutputRefusals.set(hold.messageId, refusals);
          if (refusals === TERMINAL_DELIVERY_ATTEMPTS) {
            logWarn(
              '[Script] Stopped queuing a notification its session refused on every attempt',
              {
                sessionId: identity.parentSessionId,
                runId: identity.runId,
                attempt: refusals,
              }
            );
          }
          // A run whose retry may queue it again is owed from the refusal, not
          // only once the retry starts, and notify takes over without a gap.
          // One whose owner ended or that an interrupt stopped owes no turn.
          try {
            await this.lifecycle.owe(
              this.owesOutputTurn(identity, hold.ownerAlive) ? [identity] : [],
              async () => {
                await sleep(TERMINAL_DELIVERY_RETRY_DELAY_MS);
                this.pendingQueuedOutput.delete(hold);
                // The one backoff is all an unreadable state is owed here.
                // A retry needs the state it queues from, so a run whose
                // state still cannot be read ends this delivery as one whose
                // owner ended does: the output stays on disk for the
                // session's next load.
                let retry: boolean;
                try {
                  retry = this.admitsOutputTurn(identity, hold.ownerAlive);
                } catch (error) {
                  logWarn(
                    '[Script] Left refused output to the next session load: its run state still cannot be read',
                    {
                      sessionId: identity.parentSessionId,
                      runId: identity.runId,
                      cause: error,
                    }
                  );
                  retry = false;
                }
                if (retry) await this.resumePublication(identity);
              }
            );
          } finally {
            // A span that ends before its backoff must not leave the hold
            // behind.
            this.pendingQueuedOutput.delete(hold);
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
    const hold: QueuedOutputHold = {
      messageId,
      phase: QueuedOutputHoldPhase.Admitted,
      ownerAlive: captureAgentLiveness(),
    };
    this.pendingQueuedOutput.add(hold);
    try {
      await this.settleOutputReservation(identity, messageId, false);
    } catch (error) {
      this.pendingQueuedOutput.delete(hold);
      throw error;
    }
    this.trackQueuedOutputCompletion(identity, completion, hold);
  }

  private async finishQueuedOutput(
    identity: ReplRunIdentity,
    hold: QueuedOutputHold
  ): Promise<void> {
    try {
      await mutateReplRunState(this.rootDir, identity, (current) => {
        const currentOutput = current.output ?? [];
        const reservation = current.outputReservation;
        let removed = 0;
        let removedBeforeFrom = 0;
        let removedBeforeThrough = 0;
        const output = currentOutput.filter((entry, index) => {
          if (outputEntryMessageId(identity, entry) !== hold.messageId) {
            return true;
          }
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
        const adjustedReservation = reservation && {
          ...reservation,
          ...(reservation.from === undefined
            ? {}
            : { from: reservation.from - removedBeforeFrom }),
          through: reservation.through - removedBeforeThrough,
        };
        // A replacement owner may have reserved this very entry before the
        // ended owner's turn landed. Removing it empties that reservation,
        // and an empty range is no reservation: the replacement's own
        // settlement then finds nothing left to settle.
        const stillReserved =
          adjustedReservation !== undefined &&
          adjustedReservation.through >
            (adjustedReservation.from ?? current.outputDeliveredThrough ?? 0);
        return {
          ...current,
          output,
          outputReservation: stillReserved ? adjustedReservation : undefined,
        };
      });
    } finally {
      this.pendingQueuedOutput.delete(hold);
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
          `Script output exceeds the ${REPL_OUTPUT_MAX_ITEMS} item limit`,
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
    if (!force && this.lifecycle.hasPublicationHold(identity)) return;
    const ownerAlive = captureAgentLiveness();
    // An ended owner reconciles and reserves nothing: a reservation another
    // process persisted stays with that process.
    while (ownerAlive()) {
      const initial = readReplRunState(this.rootDir, identity);
      if (!initial || this.isStoppedByInterrupt(initial)) return;
      const state = await this.reconcileOutputReservation(initial);
      if (state.outputReservation) return;
      const reserved = await this.reserveOutputEntries(identity, {
        kind: 'queued-turn',
      });
      if (!reserved) return;
      const { outerToolUseId: messageId, entries } = reserved;
      try {
        const queued = await this.queueOutputEntries({
          identity,
          toolCallId: state.toolUseId,
          messageId,
          entries,
        });
        // Withdrawn: an ended agent leaves the entry to the parent session's
        // recovery, and a stopped run's output is pull-only.
        if (!queued) {
          await this.settleOutputReservation(identity, messageId, false);
          return;
        }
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
      this.outputDeliveryStates.get(reservationKey)?.activeReservation ===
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
    // A stopped run's output is pull-only, so its reserved turn is settled by
    // whether it landed rather than queued again.
    const requeue = kind === 'queued-turn' && !this.isStoppedByInterrupt(state);
    let published: boolean;
    if (requeue) {
      const identity = identityFor(state.runId, state.parentSessionId);
      const queued = await this.queueOutputEntries({
        identity,
        toolCallId: state.toolUseId,
        messageId: reservation.outerToolUseId,
        entries: reservedEntries,
      });
      if (queued?.completion) {
        await this.retainQueuedOutputUntilCompletion(
          identity,
          reservation.outerToolUseId,
          queued.completion
        );
        return readReplRunState(this.rootDir, identity) ?? state;
      }
      published = queued !== null;
    } else if (kind === 'terminal-turn' || kind === 'queued-turn') {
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
    kind: Exclude<OutputReservationKind, 'queued-turn'>;
    forceOutputLabel?: boolean;
    beforeStatusLine?: boolean;
  }): Promise<ReplOutputContent[]> {
    const reserved = await this.reserveOutputEntries(identity, {
      kind,
      outerToolUseId,
      labeled: forceOutputLabel,
      beforeStatusLine,
    });
    return materializeOutputEntries(
      scriptOutputLabel(toolCallId),
      reserved?.entries ?? [],
      forceOutputLabel
    );
  }

  private async reserveOutputEntries(
    identity: ReplRunIdentity,
    publication: OutputPublication
  ): Promise<
    { outerToolUseId: string; entries: ReplOutputEntry[] } | undefined
  > {
    const state = readReplRunState(this.rootDir, identity);
    if (!state) throw new ScriptRunNotFoundError(identity.runId);
    const reconciled = await this.reconcileOutputReservation(state);
    // A refusal that recurs on every copy, as a different stored row under
    // the same id gives, never clears. At the cap no queued turn takes the
    // notification, and those behind it wait as they wait behind a retrying
    // one, so the terminal turn's one range carries it and everything after
    // it. A read carries it too.
    const select = (current: ReplRunState) => {
      const selected = selectOutputReservation({
        state: current,
        publication,
        holds: this.pendingQueuedOutput,
      });
      return publication.kind === 'queued-turn' &&
        selected !== undefined &&
        (this.queuedOutputRefusals.get(selected.outerToolUseId) ?? 0) >=
          TERMINAL_DELIVERY_ATTEMPTS
        ? undefined
        : selected;
    };
    if (!select(reconciled)) return undefined;
    const reservationKey = this.outputReservationKey(identity);
    const activeReservation =
      this.outputDeliveryStates.get(reservationKey)?.activeReservation;
    if (activeReservation) {
      const terminalDeliveryId = getScriptTerminalDeliveryId(reconciled);
      if (
        activeReservation === terminalDeliveryId &&
        (publication.kind === 'queued-turn' ||
          publication.outerToolUseId !== terminalDeliveryId) &&
        (await cancelSessionTurnDelivery({
          sessionId: identity.parentSessionId,
          messageId: activeReservation,
        }))
      ) {
        await this.settleOutputReservation(identity, activeReservation, false);
        return await this.reserveOutputEntries(identity, publication);
      }
      return undefined;
    }
    // The in-process marker is claimed under the write, once the selection
    // it names is known; only this attempt's own claim is released.
    let claimed: string | undefined;
    let reserved:
      | { outerToolUseId: string; entries: ReplOutputEntry[] }
      | undefined;
    const release = () => {
      if (
        claimed !== undefined &&
        this.outputDeliveryStates.get(reservationKey)?.activeReservation ===
          claimed
      ) {
        this.clearActiveOutputReservation(reservationKey);
      }
    };
    try {
      await mutateReplRunState(this.rootDir, identity, (current) => {
        reserved = undefined;
        if (current.outputReservation) return current;
        const selected = select(current);
        if (!selected) return current;
        const { outerToolUseId, from, through } = selected;
        claimed = outerToolUseId;
        this.outputDeliveryStates.set(reservationKey, {
          ...this.outputDeliveryStates.get(reservationKey),
          activeReservation: outerToolUseId,
        });
        reserved = {
          outerToolUseId,
          entries: (current.output ?? []).slice(from, through),
        };
        return {
          ...current,
          outputReservation: {
            outerToolUseId,
            from,
            through,
            kind: publication.kind,
            ...(publication.kind === 'queued-turn'
              ? {}
              : { labeled: publication.labeled }),
          },
        };
      });
    } catch (error) {
      release();
      throw error;
    }
    if (!reserved) release();
    return reserved;
  }

  /**
   * Settle a terminal turn's output reservation, then queue what it held
   * back: a notification whose retry ran into the reservation is admitted
   * once the reservation and its marker are gone, by a live owner only.
   */
  private async settleTerminalOutputAndResumeNotifications(
    identity: ReplRunIdentity,
    messageId: string,
    published: boolean
  ): Promise<void> {
    await this.settleOutputReservation(identity, messageId, published);
    try {
      await this.dispatchOutputEvents(identity);
    } catch (error) {
      logException(
        error,
        '[Script] Failed to queue output after a terminal turn',
        {
          runId: identity.runId,
        }
      );
    }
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
        this.outputDeliveryStates.get(reservationKey)?.activeReservation ===
        outerToolUseId
      ) {
        this.clearActiveOutputReservation(reservationKey);
      }
    }
  }

  private clearActiveOutputReservation(key: string): void {
    const delivery = this.outputDeliveryStates.get(key);
    if (!delivery) return;
    delivery.activeReservation = undefined;
    if (!delivery.requestAttribution) this.outputDeliveryStates.delete(key);
  }

  private outputReservationKey(identity: ReplRunIdentity): string {
    return [identity.parentSessionId, identity.runId].join('\0');
  }

  assertCanPersistResult(
    handle: LiveEvaluation,
    afterAbort?: ReadonlySet<`${ScriptRunStatus}`>
  ): void {
    const identity = identityFor(handle.runId, handle.parentSessionId);
    const state = readReplRunState(this.rootDir, identity);
    if (
      !state ||
      !(
        state.status === ScriptRunStatus.Running ||
        afterAbort?.has(state.status)
      ) ||
      (!afterAbort &&
        (handle.cancellation !== null ||
          handle.controller.signal.aborted ||
          handle.exitRequested)) ||
      state.toolUseId !== handle.toolUseId ||
      this.lifecycle.getLive(identity) !== handle
    ) {
      throw new ToolAbortError();
    }
  }

  private async cancelLiveEvaluation(
    handle: LiveEvaluation,
    { cancellation, reason, recordsCause }: RunStop
  ): Promise<void> {
    const identity = identityFor(handle.runId, handle.parentSessionId);
    const fenced = await this.lifecycle.beginCancellation(
      identity,
      cancellation,
      recordsCause ? reason : undefined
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
    await handle.tasks.drainCommitted();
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

    await this.terminalizeRun(identity, { kind: 'cancelled' });
  }

  /**
   * Claims a run this process holds for a stop, or joins the stop already
   * claimed (raised to a kill when one is asked for), and returns that stop.
   * The claim carries the cause of the stop that took it, which its fences
   * record when the stop records one (`RunStop`) and a stop that joins it
   * does not change. The claim is assigned in the same synchronous stretch
   * that asks for the stop's fence. With the run's state lock free the fence
   * is on disk just before the claim; with it held, the claim comes first
   * and the fence waits. In neither order does anything run while this
   * stop's fence is written and the run unclaimed, so a fence the watch
   * reads on an unclaimed run came from another process, and a caller can
   * abort the program on the claim right away.
   */
  private claimLiveCancellation(
    live: LiveEvaluation,
    stop: RunStop
  ): Promise<void> {
    const claimed = live.cancellation;
    if (!claimed) {
      const attempt = {
        kind: stop.cancellation,
        reason: stop.reason,
        promise: this.cancelLiveEvaluation(live, stop),
      };
      live.cancellation = attempt;
      attempt.promise.catch(() => {
        if (live.cancellation === attempt) live.cancellation = null;
      });
      return attempt.promise;
    }
    if (stop.cancellation !== 'kill' || claimed.kind === 'kill') {
      return claimed.promise;
    }
    return (async () => {
      // This fence can land before the claim's own, so it records the cause
      // of the interrupt the kill joined.
      await this.lifecycle.beginCancellation(
        identityFor(live.runId, live.parentSessionId),
        'kill',
        claimed.reason
      );
      claimed.kind = 'kill';
      live.tasks.abortDetached();
      await claimed.promise;
    })();
  }

  private async cancelEvaluation(
    identity: ReplRunIdentity,
    stop: RunStop
  ): Promise<ReplRunState> {
    let state = readReplRunState(this.rootDir, identity);
    if (!state) {
      throw new ScriptRunNotFoundError(identity.runId);
    }

    const live = this.lifecycle.getLive(identity);
    if (isActiveScriptRunState(state) && live?.toolUseId === state.toolUseId) {
      await this.claimLiveCancellation(live, stop);
    } else if (isActiveScriptRunState(state)) {
      await this.cancelPersistedEvaluation(identity, stop);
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
    { cancellation, reason, recordsCause }: RunStop
  ): Promise<ReplRunState> {
    const paths = getReplRunPaths(this.rootDir, identity);
    const cause = recordsCause ? reason : undefined;
    let lockToken: string;
    try {
      lockToken = await acquireFileLock(paths.evaluationLockPath, {
        waitMs: 0,
      });
    } catch (error) {
      if (error instanceof FileLockTimeoutError) {
        await this.lifecycle.beginCancellation(identity, cancellation, cause);
        return await this.lifecycle.joinCancellation(identity);
      }
      if (this.releasedDuringLockAttempt(identity, error)) {
        throw new ScriptRunNotFoundError(identity.runId);
      }
      throw error;
    }
    try {
      let state = readReplRunState(this.rootDir, identity);
      if (!state) {
        throw new ScriptRunNotFoundError(identity.runId);
      }
      if (isActiveScriptRunState(state)) {
        state = await this.lifecycle.beginCancellation(
          identity,
          cancellation,
          cause
        );
      }
      return isActiveScriptRunState(state)
        ? await this.terminalizeRun(identity, { kind: 'cancelled' })
        : state;
    } finally {
      await releaseFileLock(paths.evaluationLockPath, lockToken);
    }
  }

  /**
   * The evaluation lock lives inside the run directory, so a lock attempt
   * that finds part of it gone raced the release of the run by its holder,
   * which removes the directory once the run's result is published.
   */
  private releasedDuringLockAttempt(
    identity: ReplRunIdentity,
    error: unknown
  ): boolean {
    return (
      getErrorCode(error) === 'ENOENT' &&
      readReplRunState(this.rootDir, identity) === null
    );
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
      if (this.releasedDuringLockAttempt(identity, error)) {
        throw new ScriptRunNotFoundError(identity.runId);
      }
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
              cause: new ScriptRunError(
                'Script worker owner exited before evaluation started',
                ScriptFailureCategory.WorkerStartup
              ),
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
    // Read before the first await: a nested call, a detached Task included,
    // that settles while Tasks are closed or the terminal state is written
    // must not change the counts the run ends with.
    const live = this.lifecycle.getLive(identity);
    const liveCounts = live && {
      mutations: live.mutations,
      undefinedOutputs: live.undefinedOutputs,
    };
    const effectiveTranscriptPath = state.transcriptPath;
    const scan = await scanTranscriptCalls({
      transcriptPath: effectiveTranscriptPath,
      state,
      relevantTaskToolUseIds: scriptTasks.unfinishedToolUseIds(
        identity.parentSessionId
      ),
    });
    const { taskToolUseIds } = scan;
    // A committed call whose own outcome was an abort wrote the interrupted
    // text itself; that row is its result, not one this run interrupted.
    const unresolvedCalls = scan.unresolvedCalls.filter(
      ({ call, interruptedResultPresent }) =>
        !(
          interruptedResultPresent &&
          live?.tasks.isCommitted({ toolUseId: call.id })
        )
    );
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

    let stopsAllTasksRequested =
      (request.kind === 'cancelled' &&
        state.status === ScriptRunStatus.Killing) ||
      request.kind === 'exited' ||
      (request.kind === 'failed' && request.stopAllTasks === true);
    let cleanupFailed = false;
    let backgroundTasks: ScriptBackgroundTask[] | undefined;
    let refusals: ScriptRunError[] = [];
    const closeTasks = async () => {
      if (stopsAllTasksRequested) {
        await captureTaskInvocations(taskToolUseIds, true);
      } else if (request.kind !== 'completed') {
        await captureTaskInvocations(
          scan.unresolvedCalls.flatMap(({ call }) =>
            scriptTasks.isTaskToolName(call.name) ? [call.id] : []
          ),
          false
        );
      }
      cleanupFailed = taskShutdownErrors.length > 0;
      const handoff =
        stopsAllTasksRequested && !cleanupFailed
          ? new Map<string, ScriptBackgroundTask>()
          : scriptTasks.prepareHandoff({
              parentSessionId: identity.parentSessionId,
              taskToolUseIds,
              includeForeground: cleanupFailed,
            });
      backgroundTasks = handoff.size > 0 ? [...handoff.values()] : undefined;
      // One read of the store decides both, so a refused launch is reported
      // either in the handoff or in the run's error. exit() and a kill stop
      // every Task, so they leave no launch to report.
      refusals = stopsAllTasksRequested
        ? []
        : (live?.tasks.unclaimedRefusals(handoff) ?? []);
    };
    await closeTasks();
    // The program's own failure stays first; each launch it left refused
    // follows, since nothing else reports that the Task never ran, and fails
    // a run whose program ended well.
    const causes =
      request.kind === 'failed'
        ? [request.cause, ...refusals]
        : request.kind === 'completed'
          ? refusals
          : [];
    const [cause] = causes;
    const causeText = causes.map((each) => errorMessage(each)).join('; ');
    const runFailure =
      causes.length === 0
        ? undefined
        : {
            contract:
              cause instanceof ScriptRunError
                ? cause.failure(live?.callFailures)
                : { category: ScriptFailureCategory.Unknown },
            error: live
              ? await this.boundFailureText(live, causeText)
              : causeText,
            runtimeErrorClass:
              cause instanceof ScriptRunError
                ? cause.runtimeErrorClass
                : undefined,
          };
    // Another process can fence a kill while an interrupt closes its Tasks;
    // the cancellation it commits must not hand off what the kill stops.
    const killOutranCleanup = (current: ReplRunState) =>
      request.kind === 'cancelled' &&
      !stopsAllTasksRequested &&
      current.status === ScriptRunStatus.Killing;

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
      if (won) {
        recordScriptRunTerminal(committed, recovery ? 'recovery' : 'live', {
          live: liveCounts,
          runtimeErrorClass: runFailure?.runtimeErrorClass,
        });
        // The row leaves with the commit that ends the run.
        if (live?.background) {
          live.background = false;
          backgroundProcessTracker.notifyChanged();
        }
      }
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

    if (request.kind === 'completed' && runFailure === undefined) {
      return await commitCompleted();
    }

    const respondedBy = this.lifecycle.getLive(identity)?.respondedBy;
    transcriptRepairPending = !(await this.interruptUnresolvedCalls({
      identity,
      transcriptPath: effectiveTranscriptPath,
      unresolvedCalls,
      content:
        request.kind === 'cancelled'
          ? interruptionResultContentFor(state)
          : TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT,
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
    // A failed result has no interruptedCalls, and released readers parse it
    // strictly, so its error names the awaited Tasks the run stopped: the
    // task id is the model's only handle on a child it can still resume.
    const stoppedTasks = interruptedCalls.flatMap(({ toolUseId, taskId }) =>
      taskId ? [`${toolUseId} (taskId ${taskId})`] : []
    );
    const failed = (
      current: ReplRunState,
      failure: ScriptFailure,
      error: string
    ): Extract<ReplRunState, { status: 'failed' }> => ({
      ...scriptRunStateBase(current),
      status: ScriptRunStatus.Failed,
      failure,
      error:
        stoppedTasks.length === 0
          ? error
          : `${error}; interrupted Task calls: ${stoppedTasks.join(', ')}`,
      ...(backgroundTasks ? { backgroundTasks } : {}),
    });
    const cleanupFailure = (
      current: ReplRunState,
      ending: 'exit' | 'cancellation'
    ): ReplRunState => ({
      ...failed(
        current,
        { category: ScriptFailureCategory.TaskCleanup },
        `Script ${ending} could not stop ${taskShutdownErrors.length} Task invocation${taskShutdownErrors.length === 1 ? '' : 's'}: ${errorMessage(taskShutdownErrors[0])}`
      ),
      // A cancellation wrote its cut-off calls' results under the cause of
      // the fenced state it ends here; a repair of those results reads the
      // cause from this state.
      ...(current.interruptReason === undefined
        ? {}
        : { interruptReason: current.interruptReason }),
    });
    if (request.kind === 'exited') {
      if (cleanupFailed) {
        return await commitTerminal((current) =>
          current.status === ScriptRunStatus.Running
            ? cleanupFailure(current, 'exit')
            : current
        );
      }
      return await commitCompleted();
    }
    const commitStopped = async (): Promise<ReplRunState> =>
      await commitTerminal((current) => {
        if (!isActiveScriptRunState(current) || killOutranCleanup(current)) {
          return current;
        }
        if (runFailure) {
          // A failed run whose Task cleanup also failed keeps its own category.
          return current.status === ScriptRunStatus.Running
            ? failed(
                current,
                runFailure.contract,
                cleanupFailed
                  ? `${runFailure.error}; Task cleanup failed: ${errorMessage(taskShutdownErrors[0])}`
                  : runFailure.error
              )
            : current;
        }
        if (cleanupFailed) return cleanupFailure(current, 'cancellation');
        return {
          ...scriptRunStateBase(current),
          status: ScriptRunStatus.Cancelled,
          interruptedCalls,
          ...(backgroundTasks ? { backgroundTasks } : {}),
          ...(current.interruptReason === undefined
            ? {}
            : { interruptReason: current.interruptReason }),
        };
      });
    const stopped = await commitStopped();
    if (!killOutranCleanup(stopped)) return stopped;
    stopsAllTasksRequested = true;
    await closeTasks();
    return await commitStopped();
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
          transcriptMessageId('result', unresolved.call.id),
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
            // The terminal state, or the cleared repair debt, is committed
            // next and claims this row is durable. Script-owned calls are
            // excluded from ordinary orphaned tool_use recovery, so a row lost
            // after that commit leaves its call pending forever.
            fsync: true,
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
      content: interruptionResultContentFor(state),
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

  /** The first disposal of the run's worker decides its reason; later ones join it. */
  private disposeWorker(
    handle: LiveEvaluation,
    reason: 'abort' | 'complete'
  ): Promise<void> {
    return handle.worker?.dispose(reason).catch(() => {}) ?? Promise.resolve();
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
        // settles. A directory still without state under this lock is one
        // nothing can read again, unless a start is still waiting for the
        // lock, whose candidate `deleteReplRun` keeps.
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
    stopBeforeExitKill(() => scriptRuns!.stopForExit());
    // Workers keep the confinement they were spawned with. Rule-only changes
    // are still enforced because nested tool calls run on the host against
    // the live policy, so only restart workers when enforcement itself changed.
    getSandboxService().onReinitialized(({ enforcementChanged }) => {
      if (enforcementChanged) void scriptRuns?.shutdown();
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
  const publishDeliveries =
    await runs.prepareSessionDeliveries(parentSessionId);
  return {
    repairedMessages,
    sessionLoaded: () => {
      void publishDeliveries();
    },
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
