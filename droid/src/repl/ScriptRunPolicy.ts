import { createHash } from 'node:crypto';
import path from 'node:path';

import { SCRIPT_DELIVERY_ID_PREFIX } from '@factory/common/session';
import { readCliResultSchema } from '@factory/droid-core/tools/definitions/cli/schema';
import {
  formatBytes,
  REPL_RESULT_MAX_BYTES,
  SCRIPT_OBSERVATION_WINDOW_MS,
  stillRunningScriptGuidance,
} from '@factory/droid-core/tools/definitions/cli/script';
import { MODEL_TEXT_BUDGET_BYTES } from '@factory/droid-core/tools/utils/constants';
import {
  InterruptReason,
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  type DocumentBlock,
  DocumentSourceType,
  type FactoryDroidMessage,
  type ImageBlock,
  type MessageAuthor,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  TOOL_LLM_ID_EXECUTE,
  TOOL_LLM_ID_GREP,
  TOOL_LLM_ID_TASK,
} from '@factory/droid-sdk-core/protocol/tools';
import { assertNever } from '@factory/utils/errors';
import { parsePersistedScriptRunResultContent } from '@factory/utils/messages';
import { truncateString } from '@factory/utils/text';

import {
  REPL_ECHOED_RESULT_MIN_BYTES,
  RUNNING_SCRIPTS_REMINDER_HEADER,
  SCRIPT_COLLECT_RUNNING_GUIDANCE,
  SCRIPT_REMINDER_MAX_CALL_NAMES,
} from '@/repl/constants';
import { REPL_INLINE_RESULT_MAX_BYTES } from '@/repl/protocol/constants';
import { QueuedOutputHoldPhase, ScriptRunStatus } from '@/repl/protocol/enums';
import type {
  ActiveScriptRunState,
  FramePayload,
  ReplOutputContent,
  ReplOutputEntry,
  ReplRunIdentity,
  ReplRunState,
  ReplWorkerTextContent,
  ScriptRunActivity,
  ScriptRunObservation,
  ScriptRunWaitResult,
  ScriptStatusLineEntry,
} from '@/repl/protocol/types';
import type {
  ObservationWindow,
  OutputPublication,
  QueuedOutputHold,
  RetainedCall,
  RunningScriptRun,
  ScriptLogReference,
} from '@/repl/types';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';
import { countReadLines } from '@/utils/text-utils';

// The worker's bootstrap.js keeps its own copy; fixtures.json pins both.
const SCRIPT_IMAGE_DATA_PLACEHOLDER =
  '[image data omitted; pass this image block to image() to view it]';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * A JSON value as text: a string as is, anything else as its JSON. The value
 * crossed the frame as JSON, so this cannot throw where a template literal
 * would (a program can set `toString` on a result's field before text()).
 */
function plainText(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value) ?? String(value);
}

/**
 * A text() value as the program's JSON.stringify would have rendered it; the
 * worker already reduced errors and image data, so the structure encodes as
 * it is. An Execute result the worker tagged renders as console.log would
 * print it: `exit <code>`, each other field but `output` as `· key value`,
 * then string output on its own line.
 */
export function outputText(
  value: unknown,
  render?: ReplWorkerTextContent['render']
): string {
  if (render === 'execute' && isRecord(value)) {
    let line = `exit ${plainText(value.exitCode)}`;
    for (const [key, field] of Object.entries(value)) {
      if (key !== 'exitCode' && key !== 'output') {
        line += ` · ${key} ${plainText(field)}`;
      }
    }
    return typeof value.output === 'string' ? `${line}\n${value.output}` : line;
  }
  return plainText(value);
}

/**
 * Non-overlapping occurrences in `shown` of any of `forms`, left to right,
 * the longest form at a tie: an escaped form holds its raw form where the
 * raw one has backslashes, and a rendered copy is counted once.
 */
function renderedOccurrences(shown: string, forms: readonly string[]): number {
  let count = 0;
  let at = 0;
  for (;;) {
    let start = -1;
    let length = 0;
    for (const form of forms) {
      const found = shown.indexOf(form, at);
      if (
        found >= 0 &&
        (start < 0 ||
          found < start ||
          (found === start && form.length > length))
      ) {
        start = found;
        length = form.length;
      }
    }
    if (start < 0) return count;
    count += 1;
    at = start + length;
  }
}

/**
 * Bytes of the echoed results still whole in `shown` once the budget cut is
 * made, each as the text rendered it: raw, or JSON-escaped inside a
 * structure. An echo the cut removed was not passed through, and a result
 * echoed many times passed through as many times as the cut kept copies of
 * it: rendered copies are counted, not presence tested.
 */
export function passedThroughBytes(
  echoed: readonly string[],
  shown: string
): number {
  const copies = new Map<string, number>();
  for (const text of echoed) copies.set(text, (copies.get(text) ?? 0) + 1);
  let bytes = 0;
  for (const [text, echoes] of copies) {
    const escaped = JSON.stringify(text).slice(1, -1);
    const kept = renderedOccurrences(
      shown,
      escaped === text ? [text] : [text, escaped]
    );
    bytes += Math.min(echoes, kept) * Buffer.byteLength(text);
  }
  return bytes;
}

/**
 * `JSON.stringify` replacer that swaps base64 image payloads for a pointer to
 * `image()`. Serialized Script values are read as text, where image data only
 * consumes context and storage.
 */
export function omitScriptImageData(_key: string, value: unknown): unknown {
  if (!isRecord(value) || value.type !== 'image') return value;
  if (typeof value.data === 'string') {
    return { ...value, data: SCRIPT_IMAGE_DATA_PLACEHOLDER };
  }
  if (isRecord(value.source) && typeof value.source.data === 'string') {
    return {
      ...value,
      source: { ...value.source, data: SCRIPT_IMAGE_DATA_PLACEHOLDER },
    };
  }
  return value;
}

export function isActiveScriptRunState(
  state: ReplRunState
): state is ActiveScriptRunState {
  return (
    state.status === ScriptRunStatus.Running ||
    state.status === ScriptRunStatus.Interrupting ||
    state.status === ScriptRunStatus.Killing
  );
}

function isTerminalScriptRunState(state: ReplRunState): boolean {
  return (
    state.status === ScriptRunStatus.Completed ||
    state.status === ScriptRunStatus.Failed ||
    state.status === ScriptRunStatus.Cancelled
  );
}

export function isUnfencedScriptRunState(state: ReplRunState): boolean {
  return state.status === ScriptRunStatus.Running;
}

/** Copy the immutable lifecycle identity shared by every Script state variant. */
export function scriptRunStateBase(state: ReplRunState) {
  return {
    runId: state.runId,
    parentSessionId: state.parentSessionId,
    toolUseId: state.toolUseId,
    transcriptPath: state.transcriptPath,
    ...(state.evaluationStartedAt === undefined
      ? {}
      : { evaluationStartedAt: state.evaluationStartedAt }),
    ...(state.output ? { output: state.output } : {}),
    ...(state.outputDeliveredThrough === undefined
      ? {}
      : { outputDeliveredThrough: state.outputDeliveredThrough }),
    ...(state.terminalDeliveryBatchId === undefined
      ? {}
      : { terminalDeliveryBatchId: state.terminalDeliveryBatchId }),
    ...(state.outputReservation
      ? { outputReservation: state.outputReservation }
      : {}),
    ...(state.interruptNoticeMessageId === undefined
      ? {}
      : { interruptNoticeMessageId: state.interruptNoticeMessageId }),
    ...(state.transcriptRepairPending
      ? { transcriptRepairPending: state.transcriptRepairPending }
      : {}),
    ...(state.transcriptRepairRespondedBy
      ? { transcriptRepairRespondedBy: state.transcriptRepairRespondedBy }
      : {}),
  };
}

/**
 * Persist the monotonic cancellation policy before any cleanup side effect.
 * The fence that takes a run out of `running` records the cause it is given,
 * once. A later fence only strengthens the status, and keeps that cause.
 */
export function fenceScriptRunState(
  state: ActiveScriptRunState,
  cancellation: 'interrupt' | 'kill',
  interruptReason?: InterruptReason
): ReplRunState {
  const status =
    cancellation === 'kill'
      ? ScriptRunStatus.Killing
      : ScriptRunStatus.Interrupting;
  if (
    state.status === status ||
    (state.status === ScriptRunStatus.Killing && cancellation === 'interrupt')
  ) {
    return state;
  }
  const recorded =
    state.status === ScriptRunStatus.Running
      ? interruptReason
      : state.interruptReason;
  return {
    ...scriptRunStateBase(state),
    status,
    ...(recorded === undefined ? {} : { interruptReason: recorded }),
  };
}

/**
 * The cause a run's fence recorded, which its nested results and its notice
 * name. None where the fence recorded none, or a cause this release does not
 * know.
 */
export function scriptInterruptReason(
  state: Pick<ReplRunState, 'interruptReason'>
): InterruptReason | undefined {
  return Object.values(InterruptReason).find(
    (known) => known === state.interruptReason
  );
}

/** The result of a nested call cut off before it returned, as row `id`. */
export function createInterruptedResultMessage(
  id: string,
  toolUseId: string,
  content: string,
  respondedBy: MessageAuthor | undefined
): FactoryDroidMessage {
  return {
    id,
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

/**
 * Project durable state into the public Script snapshot. A run that has not
 * finished reports its identity and `running` only; released readers parse
 * this object strictly, so progress travels in `scriptRunProgressLine`.
 */
export function scriptRunStateToWaitResult(
  state: ReplRunState
): ScriptRunWaitResult {
  const backgroundTasks =
    'backgroundTasks' in state && state.backgroundTasks
      ? { backgroundTasks: state.backgroundTasks }
      : {};
  switch (state.status) {
    case ScriptRunStatus.Running:
    case ScriptRunStatus.Interrupting:
    case ScriptRunStatus.Killing:
      return { toolCallId: state.toolUseId, status: ScriptRunStatus.Running };
    case ScriptRunStatus.Completed:
      return 'result' in state
        ? {
            toolCallId: state.toolUseId,
            status: state.status,
            result: state.result,
            ...backgroundTasks,
          }
        : {
            toolCallId: state.toolUseId,
            status: state.status,
            resultPath: state.resultPath,
            ...backgroundTasks,
          };
    case ScriptRunStatus.Failed:
      return {
        toolCallId: state.toolUseId,
        status: state.status,
        error: state.error,
        ...backgroundTasks,
      };
    case ScriptRunStatus.Cancelled:
      return {
        toolCallId: state.toolUseId,
        status: state.status,
        interruptedCalls: state.interruptedCalls,
        ...backgroundTasks,
      };
    default: {
      const exhaustiveState: never = state;
      return exhaustiveState;
    }
  }
}

/**
 * What a WaitForScript or Script call hands back: the snapshot alone, or the
 * owed output followed by the snapshot. A completed run whose snapshot holds
 * no result, result path, or background task handle ends on its status line
 * alone. The snapshot is dropped only when that output already parses as a
 * completed result, so a reloaded transcript still proves the run was
 * delivered. The result guard preserves payloads and result paths from runs
 * persisted by older CLI builds; new runs always complete with result: null.
 */
export function observationResult({
  snapshot,
  output,
}: ScriptRunObservation): ScriptRunWaitResult | ReplOutputContent[] {
  if (output.length === 0) return snapshot;
  const last = output.at(-1);
  if (
    snapshot.status === 'completed' &&
    'result' in snapshot &&
    snapshot.result === null &&
    snapshot.backgroundTasks === undefined &&
    last?.type === 'text' &&
    parsePersistedScriptRunResultContent(last.text)?.status === 'completed'
  ) {
    return output;
  }
  return [...output, { type: 'text' as const, text: JSON.stringify(snapshot) }];
}

const RETAINED_LABEL_MAX_CHARS = 80;

/** What a retained result was fetched from, shown next to its handle. */
export function retainedResultLabel(
  toolName: string,
  input: Readonly<Record<string, unknown>>
): string {
  const field = (name: string): string | undefined => {
    const value = input[name];
    const normalized =
      typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
    return normalized === '' ? undefined : normalized;
  };
  const filePath = field('file_path');
  const raw =
    toolName === TOOL_LLM_ID_EXECUTE
      ? (field('summary') ?? field('command')?.slice(0, 40) ?? '')
      : toolName === TOOL_LLM_ID_GREP
        ? (field('pattern') ?? '')
        : toolName === TOOL_LLM_ID_TASK
          ? (field('description')?.slice(0, 40) ?? '')
          : filePath === undefined
            ? ''
            : path.basename(filePath);
  return truncateString(raw, RETAINED_LABEL_MAX_CHARS);
}

/** `<tool> <label>`, or the tool alone: how a call is named in the closing line and the log. */
export function retainedResultName(
  call: Pick<RetainedCall, 'toolName' | 'label'>
): string {
  return call.label === '' ? call.toolName : `${call.toolName} ${call.label}`;
}

/**
 * The error a nested call rejects with when its result, or the error it
 * failed with, is over what a program receives per call: in the text it
 * carries, or in the JSON around that text when it is many small records.
 */
export function nestedResultOverCapMessage(
  bytes: number,
  measure: 'text' | 'json'
): string {
  const limit = `a program receives at most ${REPL_RESULT_MAX_BYTES / (1024 * 1024)} MiB per call`;
  return measure === 'text'
    ? `Script tool result is ${formatBytes(bytes)} of text; ${limit}. Read in slices (offset/limit), narrow the command, or write the output to a file and read what you need.`
    : `Script tool result is ${formatBytes(bytes)} as JSON; ${limit}. Ask for fewer records (head_limit, a narrower pattern or path), or write the output to a file and read what you need.`;
}

/**
 * The refusal a payload earns when it is over what a program receives per
 * call, or nothing: in the text it carries, lifted or inline, which is the
 * quantity a tool's own size check measures, so the two agree; else in the
 * JSON the worker parses into its heap, the skeleton around the strings
 * with the inline ones escaped in it and the slot entries naming where each
 * lifted one lands, which holds the parsed form of a frame at the cap and
 * not of one of many small records far over it, nor of a wide key repeated
 * in the entry of every string under it.
 */
export function nestedPayloadOverCap(
  payload: FramePayload
): string | undefined {
  if (payload.textBytes > REPL_RESULT_MAX_BYTES) {
    return nestedResultOverCapMessage(payload.textBytes, 'text');
  }
  const jsonBytes =
    payload.bytes -
    payload.slots.reduce((total, slot) => total + slot.data.length, 0) +
    payload.headerBytes;
  return jsonBytes > REPL_RESULT_MAX_BYTES
    ? nestedResultOverCapMessage(jsonBytes, 'json')
    : undefined;
}

/** `1 call`, `2 calls`. */
function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function formatSeconds(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)} s`;
}

/**
 * Lateness a `running` result may show before it counts as an overrun: the
 * wait polls on a short interval and reads the snapshot after it.
 */
const OBSERVATION_OVERRUN_TOLERANCE_MS = 5_000;

/**
 * Said when a `running` result came back well after its window closed.
 * `RunLifecycleCore.wait` is a 100 ms poll loop against a `Date.now()`
 * deadline, not a preemptive timer, so a late return means the poll itself
 * did not get to run: the host or process was paused (laptop sleep, SIGSTOP,
 * a frozen or thrashing VM), the event loop was held by a long synchronous
 * task in this process, or the system clock was stepped forward. The one
 * instance seen so far was a whole-process freeze on a memory-starved VM,
 * where the result read as a stuck run; the notice tells the reader the
 * wait stalled, not the run.
 */
function observationOverrunNotice(
  window: ObservationWindow,
  now: number
): string | undefined {
  const lateMs = now - window.startedAt - SCRIPT_OBSERVATION_WINDOW_MS;
  if (lateMs <= OBSERVATION_OVERRUN_TOLERANCE_MS) return undefined;
  return `returned ${formatSeconds(lateMs)} after its ${SCRIPT_OBSERVATION_WINDOW_MS / 1000} s window; this process was not scheduled in between`;
}

/**
 * The progress line a running observation adds after its output: how long
 * the run has run, how long ago its last event was, how many nested calls it
 * is blocked on, the progress text a pending call's server sent last,
 * whether the observation itself came back long after its window, and a stop
 * that was requested but not carried out yet. The reader
 * decides what that means; the host passes no verdict.
 * The last event and pending calls are known only to the process that holds
 * the run live, so they are omitted rather than invented, and a line with
 * nothing known is not written.
 */
export function scriptRunProgressLine(params: {
  state: ReplRunState;
  activity?: ScriptRunActivity;
  window?: ObservationWindow;
}): string | undefined {
  const { state, activity, window } = params;
  const now = Date.now();
  const overrun = window && observationOverrunNotice(window, now);
  const requestedStop =
    state.status === ScriptRunStatus.Killing
      ? 'kill'
      : state.status === ScriptRunStatus.Interrupting
        ? 'interrupt'
        : undefined;
  if (
    state.evaluationStartedAt === undefined &&
    activity === undefined &&
    overrun === undefined &&
    requestedStop === undefined
  ) {
    return undefined;
  }
  const parts = ['Script running'];
  if (state.evaluationStartedAt !== undefined) {
    parts.push(`${formatSeconds(now - state.evaluationStartedAt)} elapsed`);
  }
  if (activity) {
    parts.push(
      `last event ${formatSeconds(now - activity.lastActivityAt)} ago`,
      counted(activity.pendingCalls, 'pending call')
    );
    if (activity.status !== undefined) {
      // Server-authored text: quoted so it cannot pose as the host's own.
      parts.push(`status ${JSON.stringify(activity.status)}`);
    }
  }
  if (overrun) parts.push(overrun);
  if (requestedStop) {
    parts.push(`${requestedStop} requested, not yet carried out`);
  }
  return `[${parts.join(' · ')}]`;
}

/**
 * Whether an entry is the host's closing or status line. Only the host sets
 * the marker, so neither program text nor a persisted text entry of any age
 * can pose as one.
 */
export function isScriptStatusLineEntry(
  entry: ReplOutputEntry
): entry is ScriptStatusLineEntry {
  return entry.type === 'text' && entry.statusLine !== undefined;
}

/** Only a notify() entry carries a delivery: its own parent message. */
export function outputDelivery(entry: ReplOutputEntry | undefined) {
  return entry?.type === 'text' ? entry.delivery : undefined;
}

/** What every parent message of one run's notifications starts with. */
function notificationMessageIdPrefix(identity: ReplRunIdentity): string {
  return `script:notify:${identity.parentSessionId}:${identity.runId}:`;
}

/** The parent message a notification entry is queued under; undefined for plain output. */
export function outputEntryMessageId(
  identity: ReplRunIdentity,
  entry: ReplOutputEntry
): string | undefined {
  const delivery = outputDelivery(entry);
  return delivery
    ? `${notificationMessageIdPrefix(identity)}${delivery.eventId}`
    : undefined;
}

/** Whether a parent message is one of the run's notifications. */
export function isScriptNotificationOf(
  identity: ReplRunIdentity,
  messageId: string
): boolean {
  return messageId.startsWith(notificationMessageIdPrefix(identity));
}

/**
 * What one publication may reserve from a run's output right now. A queued
 * turn claims the first undelivered notification that no live owner has in
 * flight, under its own stable id: a live owner's admitted entries are
 * passed over, its retrying entry ends the scan until that owner retries,
 * and plain output ends it too. An entry only ended owners hold is eligible
 * again under the same id, which delivery dedupes. A terminal turn or outer
 * tool result claims everything after the last held entry, whoever holds it
 * and in whichever phase: a failed completion does not prove its turn was
 * withdrawn, so any held turn may still land under its own id.
 */
export function selectOutputReservation({
  state,
  publication,
  holds,
}: {
  state: ReplRunState;
  publication: OutputPublication;
  /** Every queued turn this process admitted and has not seen settle. */
  holds: Iterable<Readonly<QueuedOutputHold>>;
}): { outerToolUseId: string; from: number; through: number } | undefined {
  const output = state.output ?? [];
  const cursor = state.outputDeliveredThrough ?? 0;
  const held = [...holds];
  if (publication.kind === 'queued-turn') {
    for (let index = cursor; index < output.length; index += 1) {
      const messageId = outputEntryMessageId(state, output[index]!);
      if (messageId === undefined) return undefined;
      const live = held.find(
        (hold) => hold.messageId === messageId && hold.ownerAlive()
      );
      if (live) {
        switch (live.phase) {
          case QueuedOutputHoldPhase.Admitted:
            continue;
          case QueuedOutputHoldPhase.Retrying:
            return undefined;
          default: {
            const unknownPhase: never = live.phase;
            return unknownPhase;
          }
        }
      }
      return { outerToolUseId: messageId, from: index, through: index + 1 };
    }
    return undefined;
  }
  const heldIds = new Set(held.map((hold) => hold.messageId));
  let from = cursor;
  for (let index = cursor; index < output.length; index += 1) {
    const messageId = outputEntryMessageId(state, output[index]!);
    if (messageId !== undefined && heldIds.has(messageId)) from = index + 1;
  }
  const statusLine = publication.beforeStatusLine
    ? output.slice(from).findIndex(isScriptStatusLineEntry)
    : -1;
  const through = statusLine === -1 ? output.length : from + statusLine;
  return through > from
    ? { outerToolUseId: publication.outerToolUseId, from, through }
    : undefined;
}

function scriptStatusLineEntry(
  parts: readonly string[],
  details: string | undefined
): ScriptStatusLineEntry {
  return {
    type: 'text',
    text: `[${[...parts, ...(details === undefined ? [] : [details])].join(' · ')}]`,
    statusLine: details === undefined ? {} : { details },
  };
}

/**
 * `[Script <status> · T elapsed · …]`: the committed status and wall time
 * first, then a cancelled run's interrupted calls, then what the closing line
 * counted, if one was admitted.
 */
function scriptRunStatusLine(
  state: ReplRunState,
  closingDetails: string | undefined
): ScriptStatusLineEntry | undefined {
  if (!isTerminalScriptRunState(state)) return undefined;
  const parts = [`Script ${state.status}`];
  if (state.evaluationStartedAt !== undefined && state.endedAt !== undefined) {
    parts.push(
      `${formatSeconds(state.endedAt - state.evaluationStartedAt)} elapsed`
    );
  }
  if (state.status === ScriptRunStatus.Cancelled) {
    parts.push(counted(state.interruptedCalls.length, 'interrupted call'));
  }
  return scriptStatusLineEntry(parts, closingDetails);
}

/**
 * Seal the output of a run that has just turned terminal with its status
 * line. The closing line is admitted before the terminal state commits, so a
 * kill or a failed Task cleanup can win after it; the status line names the
 * committed status and keeps the closing line's details. A run that never got
 * a closing line (cancelled, or failed before the program could close) gets a
 * status line of its own. A closing line that a delivery already holds is
 * left as it is, so the result never repeats it.
 */
export function withScriptRunStatusLine(state: ReplRunState): ReplRunState {
  const output = state.output ?? [];
  const pendingStart =
    state.outputReservation?.through ?? state.outputDeliveredThrough ?? 0;
  const last = output.at(-1);
  const closing = last && isScriptStatusLineEntry(last) ? last : undefined;
  if (closing && output.length - 1 < pendingStart) return state;
  const statusLine = scriptRunStatusLine(state, closing?.statusLine.details);
  if (statusLine === undefined) return state;
  return {
    ...state,
    output: [...(closing ? output.slice(0, -1) : output), statusLine],
  };
}

/** The lines of a text a Read returned: the range they cover and what they weigh. */
function readTextExtent(
  offset: unknown,
  limit: unknown,
  content: string
): string {
  const lineCount = countReadLines(content, limit, true);
  const lines = counted(lineCount, 'line');
  const size = formatBytes(Buffer.byteLength(content));
  // A negative offset counts from the end of a file whose length the content
  // alone does not tell, so the record names the tail rather than a range.
  const start = typeof offset === 'number' ? offset : 1;
  if (start < 0) return `last ${lines} (${size})`;
  const first = Math.max(start, 1);
  return `lines ${first}-${first + lineCount - 1} (${lines}, ${size})`;
}

/** The media an image or a PDF Read returned: its type and its decoded size. */
function readMediaExtent(
  source: ImageBlock['source'] | DocumentBlock['source']
): string {
  const bytes = Buffer.byteLength(
    source.data,
    source.type === DocumentSourceType.Text ? 'utf8' : 'base64'
  );
  return `${source.mediaType} (${formatBytes(bytes)})`;
}

/**
 * The one line the host keeps for what a program's Read received: a text's
 * range and what it weighed, or the media type and size of an image or a PDF.
 * The file holds the bytes, so the transcript, the Script log and the echo
 * policy record the Read by reference instead of keeping a second copy.
 * A value the Read contract does not describe has no record.
 */
export function fileReadRecord(
  input: Readonly<Record<string, unknown>>,
  value: unknown
): string | undefined {
  const read = readCliResultSchema.safeParse(value);
  if (!read.success) return undefined;
  // A PDF is its document block; the text block beside it only names the file.
  const body = Array.isArray(read.data)
    ? read.data.find(
        (block): block is DocumentBlock =>
          block.type === MessageContentBlockType.Document
      )
    : read.data;
  if (body === undefined) return undefined;
  const extent =
    typeof body === 'string'
      ? readTextExtent(input.offset, input.limit, body)
      : readMediaExtent(body.source);
  return `Read ${String(input.file_path)}: ${extent}; the file holds the bytes`;
}

/** A `fileReadRecord` line as the last line of a row: a hook's warning is stored before it. */
const FILE_READ_RECORD =
  /(?:^|\n)Read .+: (?:lines (\d+)-\d+ \((\d+) lines?, [^()]+\)|last (\d+) lines? \([^()]+\)|([a-z]+\/[\w.+-]+) \([^()]+\)); the file holds the bytes$/u;

/**
 * What a Read's row amounts to, for the label it is shown under. A Script's
 * Read is stored as its record, which names the lines or the media type, and
 * the first line of a range. Any other Read's row is the text it returned:
 * that text may itself end in a record line, as a Script log does, and is
 * still only its own lines, counted against the limit the Read asked for.
 */
export function readResultExtent(
  row: string,
  isScriptOwned: boolean,
  limit?: unknown
): { lines: number; first?: number } | { mediaType: string } {
  const [, first, ranged, tail, mediaType] =
    (isScriptOwned ? FILE_READ_RECORD.exec(row) : null) ?? [];
  if (mediaType !== undefined) return { mediaType };
  if (ranged !== undefined) {
    return { lines: Number(ranged), first: Number(first) };
  }
  return {
    lines:
      tail === undefined
        ? countReadLines(row, limit, isScriptOwned)
        : Number(tail),
  };
}

const NESTED_REMINDERS_LEAD =
  'Nested results this Script received carried guidance for you, not the program:';

// Reserve outer reminder framing, worst-case omission notice, overflow suffix
// (` (+N more)` / `N more calls`), and a handle-width floor up front so every
// rendered `remindersEntry()` stays strictly within `MODEL_TEXT_BUDGET_BYTES`
// and admits the same reminders regardless of sibling `rN` handle width.
const REMINDER_ENVELOPE_BYTES = Buffer.byteLength(
  `${SYSTEM_REMINDER_START}\n${NESTED_REMINDERS_LEAD}\n${SYSTEM_REMINDER_END}`,
  'utf8'
);
const REMINDER_OMISSION_LINE_RESERVE_BYTES = Buffer.byteLength(
  `\n[${Number.MAX_SAFE_INTEGER} additional nested reminders omitted after reaching the run limit]`,
  'utf8'
);
const REMINDER_OVERFLOW_LABEL_RESERVE_BYTES = Buffer.byteLength(
  `${Number.MAX_SAFE_INTEGER} more calls`,
  'utf8'
);
const REMINDER_HANDLE_RESERVE_BYTES = 12;
const REMINDER_CONTENT_BUDGET_BYTES =
  MODEL_TEXT_BUDGET_BYTES -
  REMINDER_ENVELOPE_BYTES -
  REMINDER_OMISSION_LINE_RESERVE_BYTES;

/**
 * What the host says when a Script closes: the closing line's counts (how
 * many nested calls settled, the last of them, how many were dispatched but
 * never settled when the program failed, how much of their results the
 * program passed through unfiltered) and the reminders its nested results
 * carried for the model.
 */
export interface NestedFailureRecord {
  handle?: string;
  callName: string;
  kind: 'error' | 'exit' | 'incomplete';
  detail: string;
}

const MAX_NESTED_FAILURES = 20;
const MAX_NESTED_FAILURE_DETAIL_CHARS = 180;
const MAX_JSON_SCAN_CHARS = 65_536;

function conciseDetail(raw: string): string {
  const first = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  const text = first ?? raw.trim();
  return truncateString(text, MAX_NESTED_FAILURE_DETAIL_CHARS);
}

function inspectStructuredIncomplete(
  text: string
): { reason: string } | undefined {
  if (
    text.length === 0 ||
    text.length > MAX_JSON_SCAN_CHARS ||
    !(
      text.includes('"stopped_reason"') ||
      text.includes('"incomplete"') ||
      text.includes('"ok":false') ||
      text.includes('"ok": false')
    )
  ) {
    return undefined;
  }
  const candidates: string[] = [text.trim()];
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0 && candidates.length < 6; i -= 1) {
    const trimmed = lines[i]?.trim();
    if (trimmed && trimmed.startsWith('{') && trimmed.endsWith('}')) {
      candidates.push(trimmed);
    }
  }
  for (const candidate of candidates) {
    if (!candidate.startsWith('{')) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (!isRecord(parsed)) continue;
      if (typeof parsed.stopped_reason === 'string' && parsed.stopped_reason) {
        const warn =
          typeof parsed.warning === 'string' && parsed.warning
            ? ` (${parsed.warning})`
            : '';
        return { reason: `stopped_reason=${parsed.stopped_reason}${warn}` };
      }
      if (parsed.incomplete === true) {
        const warn =
          typeof parsed.warning === 'string' && parsed.warning
            ? parsed.warning
            : 'incomplete result';
        return { reason: warn };
      }
      if (parsed.ok === false) {
        const err =
          typeof parsed.error === 'string' && parsed.error
            ? parsed.error
            : 'ok: false';
        return { reason: `ok:false (${err})` };
      }
    } catch {
      // Ignore non-JSON output lines.
    }
  }
  return undefined;
}

/**
 * Detect nested tool errors, timeouts, non-zero Execute exits, or structured
 * incomplete/rate-limited JSON payloads that user Script JS could otherwise
 * swallow when formatting or ignoring rejected promises.
 */
export function detectNestedCallFailure(call: {
  toolName: string;
  input: Readonly<Record<string, unknown>>;
  handle?: string;
  isError?: boolean;
  value?: unknown;
  errorText?: string;
}): NestedFailureRecord | undefined {
  const callName = retainedResultName({
    toolName: call.toolName,
    label: truncateString(
      retainedResultLabel(call.toolName, call.input),
      RETAINED_LABEL_MAX_CHARS
    ),
  });
  if (call.isError) {
    const raw =
      (typeof call.errorText === 'string' && call.errorText.trim()) ||
      (typeof call.value === 'string' && call.value.trim()) ||
      (call.value !== undefined ? plainText(call.value) : 'tool error');
    return {
      ...(call.handle ? { handle: call.handle } : {}),
      callName,
      kind: 'error',
      detail: conciseDetail(raw),
    };
  }
  if (isRecord(call.value)) {
    if (
      typeof call.value.exitCode === 'number' &&
      call.value.exitCode !== 0
    ) {
      const outStr =
        typeof call.value.output === 'string' ? call.value.output : '';
      const structured = inspectStructuredIncomplete(outStr);
      const extra = structured
        ? ` · ${structured.reason}`
        : outStr.trim()
          ? ` · ${conciseDetail(outStr)}`
          : '';
      return {
        ...(call.handle ? { handle: call.handle } : {}),
        callName,
        kind: 'exit',
        detail: truncateString(
          `exit ${call.value.exitCode}${extra}`,
          MAX_NESTED_FAILURE_DETAIL_CHARS
        ),
      };
    }
    if (typeof call.value.stopped_reason === 'string' && call.value.stopped_reason) {
      return {
        ...(call.handle ? { handle: call.handle } : {}),
        callName,
        kind: 'incomplete',
        detail: conciseDetail(`stopped_reason=${call.value.stopped_reason}`),
      };
    }
    if (call.value.incomplete === true) {
      const warn =
        typeof call.value.warning === 'string' && call.value.warning
          ? call.value.warning
          : 'incomplete result';
      return {
        ...(call.handle ? { handle: call.handle } : {}),
        callName,
        kind: 'incomplete',
        detail: conciseDetail(warn),
      };
    }
    if (call.value.ok === false) {
      const err =
        typeof call.value.error === 'string' && call.value.error
          ? call.value.error
          : 'ok: false';
      return {
        ...(call.handle ? { handle: call.handle } : {}),
        callName,
        kind: 'incomplete',
        detail: conciseDetail(`ok:false (${err})`),
      };
    }
    if (typeof call.value.output === 'string') {
      const structured = inspectStructuredIncomplete(call.value.output);
      if (structured) {
        return {
          ...(call.handle ? { handle: call.handle } : {}),
          callName,
          kind: 'incomplete',
          detail: conciseDetail(structured.reason),
        };
      }
    }
  }
  return undefined;
}

export class ScriptRunTally {
  private calls = 0;

  private dispatchedCalls = 0;

  private echoedBytes = 0;

  private lastCall: Pick<RetainedCall, 'toolName' | 'label'> | undefined;

  private readonly nestedFailures: NestedFailureRecord[] = [];

  private omittedNestedFailures = 0;

  /** Each distinct escaped reminder body, with capped call names and total call count, in arrival order. */
  private readonly reminders = new Map<
    string,
    { names: string[]; totalCalls: number }
  >();

  /**
   * Reserved UTF-8 bytes charged to `MODEL_TEXT_BUDGET_BYTES` for admitted
   * reminder lines (escaped call names, separators, overflow-label room, and
   * escaped bodies). Framing and the omission notice are reserved up front so
   * every rendered reminder entry stays within `MODEL_TEXT_BUDGET_BYTES`.
   */
  private reminderBytes = 0;

  /** Nested reminder occurrences dropped after reaching `MODEL_TEXT_BUDGET_BYTES`. */
  private omittedReminders = 0;

  /** Count one nested call the program dispatched, whether or not it settles. */
  dispatched(): void {
    this.dispatchedCalls += 1;
  }

  /** Count one nested call whose result settled, an error or a detached Task included. */
  settled(call: {
    toolName: string;
    input: Readonly<Record<string, unknown>>;
    handle?: string;
    isError?: boolean;
    value?: unknown;
    errorText?: string;
  }): void {
    this.calls += 1;
    this.lastCall = {
      toolName: call.toolName,
      label: retainedResultLabel(call.toolName, call.input),
    };
    const failure = detectNestedCallFailure(call);
    if (failure) {
      if (this.nestedFailures.length < MAX_NESTED_FAILURES) {
        this.nestedFailures.push(failure);
      } else {
        this.omittedNestedFailures += 1;
      }
    }
  }

  /**
   * Mandatory host-owned warning entry when any nested call timed out, errored,
   * exited non-zero, or returned an incomplete/rate-limited payload, so user JS
   * cannot silently drop or mask failures. Undefined when every nested call succeeded.
   */
  nestedFailuresEntry():
    | Extract<ReplOutputContent, { type: 'text' }>
    | undefined {
    if (this.nestedFailures.length === 0) return undefined;
    const total = this.nestedFailures.length + this.omittedNestedFailures;
    const lines = this.nestedFailures.map((f) => {
      const prefix = f.handle ? `${f.handle} ${f.callName}` : f.callName;
      return `- [${f.kind}] ${escapeUserMessageSystemTags(prefix)}: ${escapeUserMessageSystemTags(f.detail)}`;
    });
    if (this.omittedNestedFailures > 0) {
      lines.push(
        `- (+${this.omittedNestedFailures} more nested failure${this.omittedNestedFailures === 1 ? '' : 's'})`
      );
    }
    return {
      type: 'text',
      text: `[INCOMPLETE / NESTED CALL FAILURES (${total}) — do NOT treat omitted output as empty or negative proof]\n${lines.join('\n')}`,
    };
  }

  /** Count the bytes of one text() output that were retained results passed through verbatim. */
  emitted(echoedBytes: number): void {
    this.echoedBytes += echoedBytes;
  }

  /**
   * Keep a settled call's model-only reminders for `remindersEntry`, named
   * by its retained handle (or tool name alone when the call has no retained
   * handle, such as a detached Task). Every escaped label, separator, and
   * body is charged to `MODEL_TEXT_BUDGET_BYTES` with a fixed handle-width
   * floor so sibling handle numbering cannot change which reminders fit.
   */
  reminded(
    call: Pick<RetainedCall, 'handle' | 'toolName' | 'label'>,
    reminders: readonly string[]
  ): void {
    const escapedHandle = escapeUserMessageSystemTags(call.handle);
    const escapedCallName = escapeUserMessageSystemTags(
      retainedResultName({
        toolName: call.toolName,
        label: truncateString(call.label, RETAINED_LABEL_MAX_CHARS),
      })
    );
    const name =
      escapedHandle === ''
        ? escapedCallName
        : `${escapedHandle} ${escapedCallName}`;
    // Charge at least REMINDER_HANDLE_RESERVE_BYTES for the handle prefix so
    // `r1` and `r1000` spend the same budget and stay deterministic across
    // sibling call timing while never undercharging a wider handle.
    const chargedNameBytes =
      Math.max(
        REMINDER_HANDLE_RESERVE_BYTES,
        Buffer.byteLength(escapedHandle, 'utf8')
      ) +
      1 +
      Buffer.byteLength(escapedCallName, 'utf8');
    for (const rawBody of reminders) {
      const body = escapeUserMessageSystemTags(rawBody);
      const existing = this.reminders.get(body);
      if (existing) {
        existing.totalCalls += 1;
        if (existing.names.length < SCRIPT_REMINDER_MAX_CALL_NAMES) {
          const nameCost = 2 + chargedNameBytes; // `, ` + name
          if (this.reminderBytes + nameCost <= REMINDER_CONTENT_BUDGET_BYTES) {
            this.reminderBytes += nameCost;
            existing.names.push(name);
          }
        }
        continue;
      }
      const lineCost =
        1 + // `\n`
        chargedNameBytes +
        REMINDER_OVERFLOW_LABEL_RESERVE_BYTES +
        2 + // `: `
        Buffer.byteLength(body, 'utf8');
      if (this.reminderBytes + lineCost > REMINDER_CONTENT_BUDGET_BYTES) {
        this.omittedReminders += 1;
        continue;
      }
      this.reminderBytes += lineCost;
      this.reminders.set(body, { names: [name], totalCalls: 1 });
    }
  }

  /**
   * The reminders nested tools attached to results this Script received, as
   * the one host entry the closing line follows: each distinct body once,
   * named by up to `SCRIPT_REMINDER_MAX_CALL_NAMES` calls that carried it,
   * escaped so neither call labels nor bodies close the block. The program
   * read each result as data, so this is where the model reads what a direct
   * call would have read beside it. Pure: an admission that fails to persist
   * the entry can ask for it again. `admitted` forgets exactly the reminders
   * and omissions the entry names once it is in the run's output, so a later
   * admission repeats none of them and still carries any that arrived while
   * this one was being written.
   */
  remindersEntry():
    | {
        entry: Extract<ReplOutputContent, { type: 'text' }>;
        admitted(): void;
      }
    | undefined {
    if (this.reminders.size === 0 && this.omittedReminders === 0) {
      return undefined;
    }
    const named = [...this.reminders].map(
      ([body, state]) =>
        [
          body,
          { names: [...state.names], totalCalls: state.totalCalls },
        ] as const
    );
    const omitted = this.omittedReminders;
    const lines = named.map(([body, { names, totalCalls }]) => {
      const extra = totalCalls - names.length;
      const label =
        names.length === 0
          ? `${totalCalls} more call${totalCalls === 1 ? '' : 's'}`
          : extra > 0
            ? `${names.join(', ')} (+${extra} more)`
            : names.join(', ');
      return `${label}: ${body}`;
    });
    if (omitted > 0) {
      lines.push(
        `[${omitted} ${named.length > 0 ? 'additional ' : ''}nested reminder${omitted === 1 ? '' : 's'} omitted after reaching the run limit]`
      );
    }
    return {
      entry: {
        type: 'text',
        text: [
          SYSTEM_REMINDER_START,
          NESTED_REMINDERS_LEAD,
          ...lines,
          SYSTEM_REMINDER_END,
        ].join('\n'),
      },
      admitted: () => {
        for (const [body, snapshot] of named) {
          const carried = this.reminders.get(body);
          if (!carried) continue;
          carried.names.splice(0, snapshot.names.length);
          carried.totalCalls -= snapshot.totalCalls;
          if (carried.totalCalls <= 0) this.reminders.delete(body);
        }
        this.omittedReminders -= omitted;
      },
    };
  }

  /**
   * The closing line of a Script: what ran and where its results are.
   * `withScriptRunStatusLine` rebuilds it into the status line from the
   * details it carries once the run's terminal state commits.
   */
  closingLine(params: {
    /** text() calls after the budget was cut: in the log, not shown. */
    textAfterCap: number;
    /** The Script's log once a result is in it; absent when nothing was written or a write failed. */
    log: ScriptLogReference | undefined;
    /** The program threw: the line names the last call that settled and the calls still in flight (the error itself travels in the snapshot). */
    failed: boolean;
    /**
     * Background Executes still running whose completion the parent session
     * is owed, at closing-line admission: the jobs a completion wake reports
     * on, so the count never names a job nothing collects. Only commands
     * launched with `ExecuteBackgroundCompletionWake` on are owed, so with
     * that flag off the count stays zero and the line omits it.
     */
    backgroundExecutesRunning?: number;
  }): ScriptStatusLineEntry {
    const { log } = params;
    const logged =
      log === undefined
        ? ''
        : `${log.incomplete ? ' · log incomplete' : ''} · log: ${log.path}`;
    const background = !params.backgroundExecutesRunning
      ? ''
      : ` · ${params.backgroundExecutesRunning} background execute${params.backgroundExecutesRunning === 1 ? '' : 's'} running`;
    const afterCap =
      params.textAfterCap === 0
        ? ''
        : ` · ${params.textAfterCap} text() after the cap${log && !log.incomplete ? ' in the log' : ''}`;
    if (params.failed) {
      // A call counts as settled once the program has its result; one whose
      // row persisted but whose frame never reached the worker (it died
      // first) is in flight, which is what the program saw.
      const inFlight = this.dispatchedCalls - this.calls;
      const at = this.lastCall
        ? `after call ${this.calls} (${retainedResultName(this.lastCall)})`
        : inFlight > 0
          ? 'before any call settled'
          : 'before any call';
      const unsettled =
        inFlight > 0 ? ` · ${counted(inFlight, 'call')} in flight` : '';
      return scriptStatusLineEntry(
        ['Script failed'],
        `${at}${unsettled}${background}${afterCap}${logged}`
      );
    }
    const passthrough =
      this.echoedBytes >= REPL_ECHOED_RESULT_MIN_BYTES
        ? ` · ${formatBytes(this.echoedBytes)} passed through unfiltered`
        : '';
    // `N calls` stays first and is always followed by a field: released
    // transcript readers recognize a completed line only by `N calls · …`
    // (SCRIPT_COMPLETED_LINE in @factory/utils/messages), and an unrecognized
    // line keeps its JSON snapshot.
    return scriptStatusLineEntry(
      ['Script completed'],
      `${counted(this.calls, 'call')}${passthrough}${background}${afterCap}${logged || ' · no log'}`
    );
  }
}

/**
 * Build a completed state. Only text(), image(), and notify() output reaches
 * the model; the program's trailing value is discarded, as in Codex code mode.
 */
export function buildCompletedScriptRunState(
  state: ReplRunState
): ReplRunState {
  return {
    ...scriptRunStateBase(state),
    status: ScriptRunStatus.Completed,
    result: null,
  };
}

/** The per-run automatic-completion ID before any batch folding. */
function getScriptTerminalRunDeliveryId(
  state: ReplRunState
): string | undefined {
  return isTerminalScriptRunState(state)
    ? `${SCRIPT_DELIVERY_ID_PREFIX}:${state.parentSessionId}:${state.runId}:${state.toolUseId}`
    : undefined;
}

/**
 * Stable automatic-completion ID, independent of terminal classification. A
 * run folded into a session-load summary answers with that summary's id so
 * the summary turn's durable outcome proves publication for every member.
 */
export function getScriptTerminalDeliveryId(
  state: ReplRunState
): string | undefined {
  if (!isTerminalScriptRunState(state)) return undefined;
  return state.terminalDeliveryBatchId ?? getScriptTerminalRunDeliveryId(state);
}

/**
 * Deterministic id for one coalesced summary of several owed terminal runs.
 * The same owed set on a later load reuses the id, so queue admission and the
 * durable turn outcome dedupe it like any other stable session turn.
 */
export function getScriptTerminalBatchDeliveryId(
  parentSessionId: string,
  states: readonly ReplRunState[]
): string {
  const digest = createHash('sha256');
  for (const id of states
    .map((state) => getScriptTerminalRunDeliveryId(state) ?? '')
    .sort()) {
    digest.update(id).update('\0');
  }
  return `${SCRIPT_DELIVERY_ID_PREFIX}-batch:${parentSessionId}:${digest.digest('hex').slice(0, 16)}`;
}

/**
 * The Task sentence of the notice for runs a model switch stopped, only
 * where Script can launch Tasks.
 */
function detachedTasksSentence(
  allowSubagentsInScripts: boolean,
  plural: boolean
): string {
  return allowSubagentsInScripts
    ? ` Any background Task ${plural ? 'they' : 'it'} launched keeps running and reports on completion.`
    : '';
}

/** A run an interrupt terminated, with the background Tasks it left running. */
type InterruptedRun = Pick<ReplRunState, 'runId'> & {
  backgroundTasks?: readonly { taskId: string }[];
};

/**
 * The sentence of a user's stop notice naming the background Tasks the
 * stopped runs left running, each once, by id. Nothing where they left none.
 */
function leftRunningSentence(states: readonly InterruptedRun[]): string {
  const taskIds = [
    ...new Set(
      states
        .flatMap(({ backgroundTasks }) => backgroundTasks ?? [])
        .map(({ taskId }) => `\`${taskId}\``)
    ),
  ].sort();
  if (taskIds.length === 0) return '';
  const one = taskIds.length === 1;
  return ` Background ${one ? 'Task' : 'Tasks'} ${taskIds.join(', ')} ${one ? 'was left running and reports' : 'were left running and report'} on completion.`;
}

/**
 * Build the LLM-only notice naming the Script runs an interrupt terminated.
 * A user's notice names the Tasks those runs left running. A shutdown notice
 * names none: a daemon shutdown stops the Task sessions it hosts too.
 */
export function getScriptInterruptNoticeText(
  states: readonly InterruptedRun[],
  reason: InterruptReason,
  carried = false
): string {
  const runIds = [...new Set(states.map((state) => state.runId))].sort();
  const plural = runIds.length !== 1;
  const list = runIds.map((runId) => `\`${runId}\``).join(', ');
  const terminated = carried
    ? ''
    : `Script ${plural ? 'runs' : 'run'} ${list} ${plural ? 'were' : 'was'} terminated: ${plural ? 'their' : 'its'} nested tool calls were cancelled and may have partially executed, and any deferred output stays readable through WaitForScript. `;
  switch (reason) {
    case InterruptReason.User:
      return `${terminated}The user stopped ${plural ? 'them' : 'it'} on purpose.${leftRunningSentence(states)} Do not repeat the interrupted work unless the user asks.`;
    case InterruptReason.Shutdown:
      return `The agent was interrupted because the process hosting this session shut down. ${terminated}Check what the interrupted work completed before redoing any of it.`;
    default:
      return assertNever(reason);
  }
}

/**
 * Build the LLM-only notice naming the Script runs stopped because the active
 * model switched to direct tools, where WaitForScript is unavailable.
 */
export function getScriptStoppedForDirectToolsNoticeText(
  states: readonly Pick<ReplRunState, 'runId'>[],
  allowSubagentsInScripts: boolean,
  carried = false
): string {
  const runIds = [...new Set(states.map((state) => state.runId))].sort();
  const plural = runIds.length !== 1;
  const list = runIds.map((runId) => `\`${runId}\``).join(', ');
  const tasks = detachedTasksSentence(allowSubagentsInScripts, plural);
  // Only a model that uses Script again reads a result of the run.
  if (carried) {
    return `${plural ? 'They were' : 'It was'} stopped when the session switched to a model that does not use Script.${tasks} Redo the stopped work if it is still needed.`;
  }
  return `The active model does not use Script, so Script ${plural ? 'runs' : 'run'} ${list} that ${plural ? 'were' : 'was'} still running ${plural ? 'were' : 'was'} stopped: ${plural ? 'their' : 'its'} nested tool calls were cancelled and may have partially executed.${tasks} If the stopped work is still needed, redo it with direct tool calls.`;
}

const SCRIPT_NOT_AWAITED_AT_TURN_END =
  'This session does not wait for a running Script to finish';

/**
 * The Script contract of a session its host closes after the turn. The
 * turn-end reminder is that one reminder, so it words its own consequence.
 */
export function scriptClosingSessionGuidance(): string {
  return `${SCRIPT_NOT_AWAITED_AT_TURN_END}: if you end your turn while one runs, you get one reminder, and ending your turn again stops it and discards its result. Before you finish, ${SCRIPT_COLLECT_RUNNING_GUIDANCE}`;
}

/**
 * The Script contract of a session that stays open across input messages and
 * exits when its input stream closes (multi-message `droid exec
 * --input-format stream-json`), which nothing waits on.
 */
export function scriptInputClosingSessionGuidance(): string {
  return `This session stays open across input messages, so a running Script's completion arrives in a later turn, but the session exits when its input stream closes, which stops any Script still running and discards its result. If your answer depends on a running Script, ${SCRIPT_COLLECT_RUNNING_GUIDANCE}`;
}

/** Build the LLM-only notice naming the Script runs stopped because their session closed. */
export function getScriptRunsStoppedAtSessionCloseNoticeText(
  states: readonly Pick<ReplRunState, 'toolUseId'>[],
  carried = false
): string {
  const ids = [...new Set(states.map((state) => state.toolUseId))].sort();
  const plural = ids.length !== 1;
  if (carried) {
    return `${plural ? 'They were' : 'It was'} stopped because this session closed while ${plural ? 'they were' : 'it was'} still running.`;
  }
  const list = ids.map((id) => `\`${id}\``).join(', ');
  return `Script ${plural ? 'runs' : 'run'} ${list} ${plural ? 'were' : 'was'} still running when this session closed, so ${plural ? 'they were' : 'it was'} stopped: ${plural ? 'their' : 'its'} nested tool calls were cancelled and may have partially executed, and ${plural ? 'their results were' : 'its result was'} discarded.`;
}

/**
 * Build the one reminder a Script run gets when the turn of a session whose
 * host closes it after the turn (a one-shot `droid exec`, a Task child, or a
 * mission worker) ends while the run is still evaluating.
 */
export function getScriptRunsOutliveTurnReminderText(
  toolUseIds: readonly string[]
): string {
  const ids = [...new Set(toolUseIds)].sort();
  const plural = ids.length !== 1;
  const list = ids.map((id) => `\`${id}\``).join(', ');
  return `Script ${plural ? 'runs' : 'run'} ${list} ${plural ? 'are' : 'is'} still running. ${SCRIPT_NOT_AWAITED_AT_TURN_END}. Before you finish, ${SCRIPT_COLLECT_RUNNING_GUIDANCE} This is the only reminder: ending your turn again while ${plural ? 'they run' : 'it runs'} stops ${plural ? 'them and discards their results' : 'it and discards its result'}.`;
}

const RUNNING_SCRIPT_LABEL_MAX_CHARS = 100;
const RUNNING_SCRIPT_LABEL_EDGE_CHARS = 50;

/**
 * How a running Script is recognized in a roster: its whole program on one
 * line, or its first and last 50 characters around a truncation marker.
 */
export function runningScriptLabel(source: string): string {
  const line = source.replace(/\s+/gu, ' ').trim();
  // Code points, so truncation never splits a surrogate pair.
  const chars = Array.from(line);
  return chars.length > RUNNING_SCRIPT_LABEL_MAX_CHARS
    ? `${chars.slice(0, RUNNING_SCRIPT_LABEL_EDGE_CHARS).join('')}...[truncated]...${chars.slice(-RUNNING_SCRIPT_LABEL_EDGE_CHARS).join('')}`
    : line;
}

/**
 * The running Scripts whose outer call sits before `suffixStart`, the first
 * message a compaction kept: their calls were summarized away. A Script
 * whose call is in the retained suffix, started after the boundary or kept
 * verbatim, is still in the transcript and is left out, as is one whose call
 * is in no loaded message.
 */
export function scriptsSummarizedAway(
  runs: readonly RunningScriptRun[],
  messages: readonly FactoryDroidMessage[],
  suffixStart: number
): RunningScriptRun[] {
  const summarizedToolUseIds = new Set<string>();
  for (const message of messages.slice(0, suffixStart)) {
    for (const block of message.content) {
      if (block.type === MessageContentBlockType.ToolUse) {
        summarizedToolUseIds.add(block.id);
      }
    }
  }
  return runs.filter((run) => summarizedToolUseIds.has(run.toolCallId));
}

/** `45s`, `2m 5s`, `1h 3m`. */
function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

/**
 * Render the Script runs a compaction summarized away as a system reminder,
 * or `undefined` when none is running. Elapsed times are measured at `now`,
 * the moment the reminder is persisted, so the persisted text never changes.
 */
export function formatRunningScriptsReminder(
  runs: readonly RunningScriptRun[],
  now: number,
  /** Whether Fusion behavior applies to the session. */
  fusionContext: boolean
): string | undefined {
  if (runs.length === 0) return undefined;
  const entries = [...runs]
    .sort(
      (a, b) =>
        a.startedAt - b.startedAt || a.toolCallId.localeCompare(b.toolCallId)
    )
    .map(
      (run) =>
        `- ${escapeUserMessageSystemTags(run.label) || '(empty program)'} [status: ${run.status}, elapsed: ${formatElapsed(now - run.startedAt)}, toolCallId: ${run.toolCallId}]`
    );
  return `${SYSTEM_REMINDER_START}
${RUNNING_SCRIPTS_REMINDER_HEADER}

${entries.join('\n')}

This is not live status. ${stillRunningScriptGuidance('A Script on this list')} When the answer depends on its result now, wait with WaitForScript. Kill it (\`WaitForScript { action: "kill" }\`) only when it should already have finished${fusionContext ? ', is no longer needed,' : ''} or the turn must end. One that finishes on its own reports its result as a new message.
${SYSTEM_REMINDER_END}`;
}

/** The terminal sentence carrying the result, or undefined past the inline budget. */
function inlineTerminalOutcomeSentence(
  state: ReplRunState
): string | undefined {
  const result = scriptRunStateToWaitResult(state);
  const serialized = JSON.stringify(result);
  return Buffer.byteLength(serialized) <= REPL_INLINE_RESULT_MAX_BYTES
    ? `Script ${state.toolUseId} reached its terminal state with result ${serialized}.`
    : undefined;
}

function deferredTerminalOutcomeSentence(state: ReplRunState): string {
  return `Script ${state.toolUseId} ${state.status}. Use WaitForScript to read its terminal result.`;
}

/** Whether a terminal notice for this run carries its result inline. */
export function fitsInlineTerminalResult(state: ReplRunState): boolean {
  return inlineTerminalOutcomeSentence(state) !== undefined;
}

/** Build the LLM-only automatic completion event for a terminal Script run. */
export function getScriptTerminalDeliveryText(state: ReplRunState): string {
  const sentence =
    inlineTerminalOutcomeSentence(state) ??
    deferredTerminalOutcomeSentence(state);
  return `${sentence} This is a new asynchronous lifecycle event, not a repeat of the request that started the run. Do not repeat an earlier launch or status acknowledgement. Briefly report only the new terminal outcome or use it for necessary follow-up.`;
}

/**
 * Build one LLM-only summary for several runs that finished while unloaded.
 * Inline results share one byte budget so a large recovery cannot produce a
 * turn far bigger than any single terminal turn; runs past the budget point
 * at WaitForScript instead and are returned as owing their result. Runs whose
 * buffered output was left owed say so.
 */
export function getScriptTerminalBatchDeliveryText(params: {
  states: readonly ReplRunState[];
  outputOwedRunIds: ReadonlySet<string>;
}): { text: string; resultOwedRunIds: Set<string> } {
  const { states, outputOwedRunIds } = params;
  const resultOwedRunIds = new Set<string>();
  let remaining = REPL_INLINE_RESULT_MAX_BYTES;
  const lines = states.map((state) => {
    let sentence = inlineTerminalOutcomeSentence(state);
    const bytes = sentence === undefined ? 0 : Buffer.byteLength(sentence);
    if (sentence === undefined || bytes > remaining) {
      sentence = deferredTerminalOutcomeSentence(state);
      resultOwedRunIds.add(state.runId);
    } else {
      remaining -= bytes;
    }
    const outputNote = outputOwedRunIds.has(state.runId)
      ? ' Its buffered output is still owed; WaitForScript returns it.'
      : '';
    return `- ${sentence}${outputNote}`;
  });
  const text = [
    `${states.length} Script runs reached a terminal state while this session was not loaded. This is one combined asynchronous lifecycle event, not a repeat of the requests that started them. Do not repeat earlier launch or status acknowledgements. Briefly report only the outcomes that matter or use them for necessary follow-up.`,
    ...lines,
  ].join('\n');
  return { text, resultOwedRunIds };
}
