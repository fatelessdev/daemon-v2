import { createHash } from 'node:crypto';
import path from 'node:path';

import {
  SCRIPT_OBSERVATION_WINDOW_MS,
  stillRunningScriptGuidance,
} from '@factory/droid-core/tools/definitions/cli/script';
import {
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  type FactoryDroidMessage,
  MessageContentBlockType,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  TOOL_LLM_ID_EXECUTE,
  TOOL_LLM_ID_GREP,
} from '@factory/droid-sdk-core/protocol/tools';
import { parsePersistedScriptRunResultContent } from '@factory/utils/messages';

import {
  REPL_ECHOED_RESULT_MIN_BYTES,
  RUNNING_SCRIPTS_REMINDER_HEADER,
  SCRIPT_DELIVERY_ID_PREFIX,
} from '@/repl/constants';
import { REPL_INLINE_RESULT_MAX_BYTES } from '@/repl/protocol/constants';
import { ScriptRunStatus } from '@/repl/protocol/enums';
import type {
  ActiveScriptRunState,
  ReplOutputContent,
  ReplOutputEntry,
  ReplRunState,
  ScriptRunActivity,
  ScriptRunObservation,
  ScriptRunWaitResult,
  ScriptStatusLineEntry,
} from '@/repl/protocol/types';
import type {
  ObservationWindow,
  RetainedCall,
  RunningScriptRun,
  ScriptLogReference,
} from '@/repl/types';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';

// The worker's bootstrap.js keeps its own copy; fixtures.json pins both.
const SCRIPT_IMAGE_DATA_PLACEHOLDER =
  '[image data omitted; pass this image block to image() to show it]';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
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

/** Persist the monotonic cancellation policy before any cleanup side effect. */
export function fenceScriptRunState(
  state: ActiveScriptRunState,
  cancellation: 'interrupt' | 'kill'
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
  return { ...scriptRunStateBase(state), status };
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
  return toolName === TOOL_LLM_ID_EXECUTE
    ? (field('summary') ?? field('command')?.slice(0, 40) ?? '')
    : toolName === TOOL_LLM_ID_GREP
      ? (field('pattern') ?? '')
      : filePath === undefined
        ? ''
        : path.basename(filePath);
}

/** `<tool> <label>`, or the tool alone: how a call is named in the closing line and the log. */
export function retainedResultName(
  call: Pick<RetainedCall, 'toolName' | 'label'>
): string {
  return call.label === '' ? call.toolName : `${call.toolName} ${call.label}`;
}

export function formatBytes(bytes: number): string {
  return bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KiB`
      : `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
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
 * is blocked on, and whether the observation itself came back long after its
 * window. The reader decides what that means; the host passes no verdict.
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
  if (
    state.evaluationStartedAt === undefined &&
    activity === undefined &&
    overrun === undefined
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
  }
  if (overrun) parts.push(overrun);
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

const FILE_READ_RECORD_PATTERN =
  /^Read .+: (?:lines \d+-\d+ \((\d+) lines?, |last (\d+) lines? \()[^()]+\); the file holds the bytes$/;

/**
 * The one line the host keeps for a text file a program's Read received: the
 * range it covered and what it weighed. The file holds the bytes, so the
 * transcript, the Script log and the echo policy record the Read by
 * reference instead of keeping a second copy of the text.
 */
export function fileReadRecord(
  input: Readonly<Record<string, unknown>>,
  content: string
): string {
  const lineCount = content === '' ? 0 : content.split('\n').length;
  const offset = typeof input.offset === 'number' ? input.offset : 1;
  const lines = counted(lineCount, 'line');
  const size = formatBytes(Buffer.byteLength(content));
  // A negative offset counts from the end of a file whose length the content
  // alone does not tell, so the record names the tail rather than a range.
  const first = Math.max(offset, 1);
  const range =
    offset < 0
      ? `last ${lines} (${size})`
      : `lines ${first}-${first + lineCount - 1} (${lines}, ${size})`;
  return `Read ${String(input.file_path)}: ${range}; the file holds the bytes`;
}

/** The line count a `fileReadRecord` line names; undefined for any other text. */
export function fileReadRecordLineCount(text: string): number | undefined {
  const match = FILE_READ_RECORD_PATTERN.exec(text);
  if (!match) return undefined;
  return Number(match[1] ?? match[2]);
}

const NESTED_REMINDERS_LEAD =
  'Nested results this Script received carried guidance for you, not the program:';

/**
 * What the host says when a Script closes: the closing line's counts (how
 * many nested calls settled, the last of them, how much of their results the
 * program passed through unfiltered) and the reminders its nested results
 * carried for the model.
 */
export class ScriptRunTally {
  private calls = 0;

  private echoedBytes = 0;

  private lastCall: Pick<RetainedCall, 'toolName' | 'label'> | undefined;

  /** Each distinct reminder body, with the calls that carried it, in order of first arrival. */
  private readonly reminders = new Map<string, string[]>();

  /** Count one nested call whose result settled, an error or a detached Task included. */
  settled(call: {
    toolName: string;
    input: Readonly<Record<string, unknown>>;
  }): void {
    this.calls += 1;
    this.lastCall = {
      toolName: call.toolName,
      label: retainedResultLabel(call.toolName, call.input),
    };
  }

  /** Count the bytes of one text() output that were retained results passed through verbatim. */
  emitted(echoedBytes: number): void {
    this.echoedBytes += echoedBytes;
  }

  /**
   * Keep a settled call's model-only reminders for `remindersEntry`, named
   * by its retained handle, or by the call alone when nothing was retained
   * (a detached Task).
   */
  reminded(
    call:
      | Pick<RetainedCall, 'handle' | 'toolName' | 'label'>
      | { toolName: string; input: Readonly<Record<string, unknown>> },
    reminders: readonly string[]
  ): void {
    const name =
      'handle' in call
        ? `${call.handle} ${retainedResultName(call)}`
        : retainedResultName({
            toolName: call.toolName,
            label: retainedResultLabel(call.toolName, call.input),
          });
    for (const body of reminders) {
      const calls = this.reminders.get(body);
      if (calls) calls.push(name);
      else this.reminders.set(body, [name]);
    }
  }

  /**
   * The reminders nested tools attached to results this Script received, as
   * the one host entry the closing line follows: each distinct body once,
   * named by the calls that carried it, escaped so no body closes the block.
   * The program read each result as data, so this is where the model reads
   * what a direct call would have read beside it. Pure: an admission that
   * fails to persist the entry can ask for it again.
   */
  remindersEntry(): Extract<ReplOutputContent, { type: 'text' }> | undefined {
    if (this.reminders.size === 0) return undefined;
    const lines = [...this.reminders].map(
      ([body, calls]) =>
        `${calls.join(', ')}: ${escapeUserMessageSystemTags(body)}`
    );
    return {
      type: 'text',
      text: [
        SYSTEM_REMINDER_START,
        NESTED_REMINDERS_LEAD,
        ...lines,
        SYSTEM_REMINDER_END,
      ].join('\n'),
    };
  }

  /**
   * Forget the reminders once their entry is in the run's output: a
   * cancellation that follows the closing line then admits nothing twice.
   */
  remindersAdmitted(): void {
    this.reminders.clear();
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
    /** The program threw: the line names the last call that settled (the error itself travels in the snapshot). */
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
        : `${log.truncated ? ' · log truncated' : ''} · log: ${log.path}`;
    const background = !params.backgroundExecutesRunning
      ? ''
      : ` · ${params.backgroundExecutesRunning} background execute${params.backgroundExecutesRunning === 1 ? '' : 's'} running`;
    const afterCap =
      params.textAfterCap === 0
        ? ''
        : ` · ${params.textAfterCap} text() after the cap${log && !log.truncated ? ' in the log' : ''}`;
    if (params.failed) {
      const at = this.lastCall
        ? `after call ${this.calls} (${retainedResultName(this.lastCall)})`
        : 'before any call';
      return scriptStatusLineEntry(
        ['Script failed'],
        `${at}${background}${afterCap}${logged}`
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

/** The Task sentence of a stop notice, only where Script can launch Tasks. */
function detachedTasksSentence(
  allowSubagentsInScripts: boolean,
  plural: boolean
): string {
  return allowSubagentsInScripts
    ? ` Any background Task ${plural ? 'they' : 'it'} launched keeps running and reports on completion.`
    : '';
}

/** Build the LLM-only notice naming the Script runs a user interrupt terminated. */
export function getScriptInterruptNoticeText(
  states: readonly Pick<ReplRunState, 'runId'>[],
  allowSubagentsInScripts: boolean
): string {
  const runIds = [...new Set(states.map((state) => state.runId))].sort();
  const plural = runIds.length !== 1;
  const list = runIds.map((runId) => `\`${runId}\``).join(', ');
  return `The user interrupted the agent on purpose. Script ${plural ? 'runs' : 'run'} ${list} ${plural ? 'were' : 'was'} terminated: ${plural ? 'their' : 'its'} nested tool calls were cancelled and may have partially executed, and any deferred output stays readable through WaitForScript.${detachedTasksSentence(allowSubagentsInScripts, plural)} Do not repeat the interrupted work unless the user asks.`;
}

/**
 * Build the LLM-only notice naming the Script runs stopped because the active
 * model switched to direct tools, where WaitForScript is unavailable.
 */
export function getScriptStoppedForDirectToolsNoticeText(
  states: readonly Pick<ReplRunState, 'runId'>[],
  allowSubagentsInScripts: boolean
): string {
  const runIds = [...new Set(states.map((state) => state.runId))].sort();
  const plural = runIds.length !== 1;
  const list = runIds.map((runId) => `\`${runId}\``).join(', ');
  return `The active model does not use Script, so Script ${plural ? 'runs' : 'run'} ${list} that ${plural ? 'were' : 'was'} still running ${plural ? 'were' : 'was'} stopped: ${plural ? 'their' : 'its'} nested tool calls were cancelled and may have partially executed.${detachedTasksSentence(allowSubagentsInScripts, plural)} If the stopped work is still needed, redo it with direct tool calls.`;
}

const COLLECT_RUNNING_SCRIPT_GUIDANCE = `call WaitForScript with its toolCallId until it reports a terminal status, or stop it with \`WaitForScript({ toolCallId, action: "kill" })\` if it is no longer needed.`;

const SCRIPT_NOT_AWAITED_AT_TURN_END =
  'This session does not wait for a running Script to finish';

/**
 * The Script contract of a session its host closes after the turn. The
 * turn-end reminder is that one reminder, so it words its own consequence.
 */
export function scriptClosingSessionGuidance(): string {
  return `${SCRIPT_NOT_AWAITED_AT_TURN_END}: if you end your turn while one runs, you get one reminder, and ending your turn again stops it and discards its result. Before you finish, ${COLLECT_RUNNING_SCRIPT_GUIDANCE}`;
}

/**
 * The Script contract of a session that stays open across input messages and
 * exits when its input stream closes (multi-message `droid exec
 * --input-format stream-json`), which nothing waits on.
 */
export function scriptInputClosingSessionGuidance(): string {
  return `This session stays open across input messages, so a running Script's completion arrives in a later turn, but the session exits when its input stream closes, which stops any Script still running and discards its result. If your answer depends on a running Script, ${COLLECT_RUNNING_SCRIPT_GUIDANCE}`;
}

/** Build the LLM-only notice naming the Script runs stopped because their session closed. */
export function getScriptRunsStoppedAtSessionCloseNoticeText(
  states: readonly Pick<ReplRunState, 'toolUseId'>[]
): string {
  const ids = [...new Set(states.map((state) => state.toolUseId))].sort();
  const plural = ids.length !== 1;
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
  return `Script ${plural ? 'runs' : 'run'} ${list} ${plural ? 'are' : 'is'} still running. ${SCRIPT_NOT_AWAITED_AT_TURN_END}. Before you finish, ${COLLECT_RUNNING_SCRIPT_GUIDANCE} This is the only reminder: ending your turn again while ${plural ? 'they run' : 'it runs'} stops ${plural ? 'them and discards their results' : 'it and discards its result'}.`;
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
  now: number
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

This is not live status. ${stillRunningScriptGuidance('A Script on this list')} When the answer depends on its result now, wait with WaitForScript. Kill it (\`WaitForScript { action: "kill" }\`) only when it should already have finished or the turn must end. One that finishes on its own reports its result as a new message.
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
