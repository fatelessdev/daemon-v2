import { SessionStateEvent } from '@factory/daemon-sdk/session';
import {
  PermissionMode,
  SessionNotificationType,
  type DroidHookOutput,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  isFailedHookResult,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { AutonomyMode } from '@factory/droid-sdk-core/protocol/shared';
import { logException } from '@factory/logging';
import { deriveAutonomyMode, parseAutonomyMode } from '@factory/utils';
import { toProtocolHookCommands } from '@factory/utils/settings';
import { truncateString } from '@factory/utils/text';

import { ToolExecutionContext } from '@/agent/types';
import { describeFailedExit } from '@/components/hookDisplayUtils';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import {
  HookEventName,
  HookExecutionStatus,
  MessageRole,
  MessageType,
} from '@/hooks/enums';
import {
  HookDecision,
  HookExecutionResult,
  HookFeedback,
  HookInput,
  HookOutcome,
  NotificationInput,
  SubagentStopInput,
} from '@/hooks/types';
import { getI18n } from '@/i18n';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import type { HookSide } from '@/services/enums';
import {
  getExecRuntimeConfig,
  resolveAutonomyLevelInForce,
} from '@/services/ExecRuntimeConfigService';
import { getHookMatchTarget } from '@/services/hook-matching';
import { getHookService } from '@/services/HookService';
import {
  HookJsonOutputSchema,
  HookPrintedJsonSchema,
} from '@/services/schemas';
import type { SessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { generateUUID } from '@/utils/uuid';

import type { HookCommand } from '@factory/common/settings';
import type { SessionStateManager } from '@factory/daemon-sdk/session';
import type { FactoryTool } from '@factory/droid-core/tools/types';
import type {
  FactoryDroidMessage,
  PersistedHookResult,
} from '@factory/droid-sdk-core/protocol/sessionV2';

// Claude Code's cap, so its hooks match here and cannot flood the transcript.
// A hook error's notice line, a batch's joined stop reason and one PreCompact
// hook's summary instructions take the same cap.
const HOOK_SYSTEM_MESSAGE_MAX_CHARS = 10_000;

// The hook text one row, one batch's contexts or one reason hands on. As JSON
// it is at most 6 bytes a code unit, which keeps each under the 8 MiB a daemon
// answer is windowed to and far under the frame a relay refuses.
const HOOK_TEXT_BUDGET = 1_000_000;

// Room kept for the suffix of a cut text, whose count has at most ten digits.
const HOOK_CUT_SUFFIX_ROOM = 40;

/**
 * `text` within `max` UTF-16 code units. A longer text keeps its head, whole
 * graphemes only, and ends with the count of code units dropped, so a reader
 * can tell a cut text and its original length. Where `max` has no room for
 * that suffix the head is all it keeps: the bound comes first.
 */
function cutHookText(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max < HOOK_CUT_SUFFIX_ROOM) return truncateString(text, max);
  const head = truncateString(text, max - HOOK_CUT_SUFFIX_ROOM);
  return `${head}… [truncated ${text.length - head.length} characters]`;
}

/**
 * The cut for `texts` that share the budget. It returns each as it is while
 * they total at most the budget, whatever their number; otherwise it cuts the
 * longest to the one length at which the total fits and leaves the shorter
 * whole.
 */
function sharedHookTextCut(texts: readonly string[]): (text: string) => string {
  let left = HOOK_TEXT_BUDGET;
  let level = Infinity;
  const lengths = texts.map((text) => text.length).sort((a, b) => a - b);
  for (const [index, length] of lengths.entries()) {
    const share = Math.floor(left / (lengths.length - index));
    if (length > share) {
      level = share;
      break;
    }
    left -= length;
  }
  return (text) => cutHookText(text, level);
}

/**
 * The user-only notice for a non-blocking hook failure, in Claude Code's
 * shape: `<Event> hook error: <first line>`, with a count of the lines left
 * out. The hook's row carries the text, within the row's budget.
 */
export function formatHookError(event: HookEventName, text: string): string {
  const { t } = getI18n();
  const [first = '', ...rest] = text.trim().split(/\r?\n/);
  const more =
    rest.length === 0
      ? ''
      : ` ${t('common:hooks.errorMoreLines', { count: rest.length })}`;
  return `${t('common:hooks.errorLabel', { event })} ${cutHookText(first, HOOK_SYSTEM_MESSAGE_MAX_CHARS)}${more}`;
}

let lastHookOrder = 0;

function getNextHookOrder(now: number): number {
  lastHookOrder = Math.max(now * 1000, lastHookOrder + 1);
  return lastHookOrder;
}

type HookDisplayStore = ReturnType<SessionStateManager['getStore']>;

let findLocalHookDisplayStore: (
  sessionId: string
) => HookDisplayStore | undefined = () => undefined;

/**
 * Lets the TUI daemon adapter, which this module cannot import without a
 * cycle, expose the display store of a session it already holds. The lookup
 * runs on every hook dispatch, in processes that may have no adapter, so it
 * must never create one.
 */
export function setLocalHookDisplayStoreLookup(
  lookup: (sessionId: string) => HookDisplayStore | undefined
): void {
  findLocalHookDisplayStore = lookup;
}

function getLocalHookDisplayStore(
  sessionId: string | undefined
): HookDisplayStore | undefined {
  return sessionId ? findLocalHookDisplayStore(sessionId) : undefined;
}

function getDisplaySessionId(
  input: HookInput,
  context: ToolExecutionContext | undefined
): string {
  return context?.sessionId || input.session_id;
}

export function toPersistedHookStatus(
  status: HookExecutionStatus
): NonNullable<FactoryDroidMessage['hookStatus']> {
  switch (status) {
    case HookExecutionStatus.Error:
      return 'error';
    case HookExecutionStatus.Completed:
      return 'completed';
    case HookExecutionStatus.Executing:
    default:
      return 'executing';
  }
}

/**
 * Convert AutonomyMode to PermissionMode for hook inputs. Every hook input's
 * `permission_mode` comes through here, so hooks report the mode
 * confirmations run at: the mode's level goes through
 * `resolveAutonomyLevelInForce`. A mode read from the live session already
 * is that. One captured earlier (a program's launch context, a Task's parent
 * snapshot, a persisted background invocation) is the session's own
 * (`SessionService.getSessionAutonomyMode`).
 */
export function convertAutonomyModeToPermissionMode(
  autonomyMode: AutonomyMode
): PermissionMode {
  const { mode, level } = parseAutonomyMode(autonomyMode);
  switch (
    deriveAutonomyMode(
      mode,
      resolveAutonomyLevelInForce(level, {
        bypassesConfirmations: getExecRuntimeConfig().getSkipAllConfirmations(),
        maxAutonomyLevel: getSettingsService().getMaxAutonomyLevel(),
      })
    )
  ) {
    case AutonomyMode.Normal:
      return PermissionMode.Off;
    case AutonomyMode.Spec:
      return PermissionMode.Spec;
    case AutonomyMode.AutoLow:
      return PermissionMode.AutoLow;
    case AutonomyMode.AutoMedium:
      return PermissionMode.AutoMedium;
    case AutonomyMode.AutoHigh:
      return PermissionMode.AutoHigh;
    default:
      return PermissionMode.Off;
  }
}

type HookStdout =
  | { kind: 'text'; text: string }
  | { kind: 'json'; output: DroidHookOutput }
  | { kind: 'invalid'; message: string };

/** One JSON object per line, none of them setting an output field. */
function isJsonLinesText(text: string): boolean {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return (
    lines.length > 1 &&
    lines.every((line) => {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch (error) {
        if (!(error instanceof SyntaxError)) {
          throw error;
        }
        return false;
      }
      return HookPrintedJsonSchema.safeParse(value).success;
    })
  );
}

/**
 * Stdout is JSON output only when it is one object with nothing but
 * whitespace around it that sets an output field, or the empty object: `{}`
 * is an output that applies nothing, and reading it as text would hand it to
 * the model as context. Anything that does not both start with `{` and end
 * with `}` is plain text, as are nonempty objects and JSON lines that set no
 * output field (a hook logging `{"message": …}`); anything else is a parse
 * failure.
 */
function parseHookStdout(eventName: HookEventName, stdout: string): HookStdout {
  // trim() also drops a byte-order mark: U+FEFF is ECMAScript whitespace.
  const trimmed = stdout.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return { kind: 'text', text: trimmed };
  }
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    if (isJsonLinesText(trimmed)) {
      return { kind: 'text', text: trimmed };
    }
    return {
      kind: 'invalid',
      message: `Hook output is not valid JSON: ${error.message}`,
    };
  }
  const printed = HookPrintedJsonSchema.safeParse(value);
  if (printed.success && Object.keys(printed.data).length > 0) {
    return { kind: 'text', text: trimmed };
  }
  const parsed = HookJsonOutputSchema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    return {
      kind: 'invalid',
      message: `Hook JSON output failed validation: ${issues}`,
    };
  }
  const declaredEvent: string | undefined =
    parsed.data.hookSpecificOutput?.hookEventName;
  if (declaredEvent && declaredEvent !== eventName) {
    return {
      kind: 'invalid',
      message: `Hook JSON output failed validation: hookSpecificOutput.hookEventName: expected "${eventName}", received "${declaredEvent}"`,
    };
  }
  return { kind: 'json', output: parsed.data };
}

/**
 * Events whose hooks can block, with the reason a block that names none gets.
 * A reason claims an outcome only where every consumer applies the block;
 * automatic compaction ignores a PreCompact block, so that one is a request.
 */
const DEFAULT_BLOCK_REASONS: Partial<Record<HookEventName, string>> = {
  [HookEventName.PreToolUse]: 'Tool execution blocked by hook',
  [HookEventName.PostToolUse]: 'PostToolUse hook reported an issue',
  [HookEventName.UserPromptSubmit]: 'User prompt submission blocked by hook',
  [HookEventName.Stop]: 'Stop hook requested continuation',
  [HookEventName.SubagentStop]: 'SubagentStop hook requested continuation',
  [HookEventName.PreCompact]: 'PreCompact hook requested to block compaction',
};

/** English whatever the display locale: a PreToolUse stop reason is model input. */
const DEFAULT_STOP_REASON = 'Hook requested to stop execution';

/** Events whose block keeps the agent going, so a stop would undo it. */
const CONTINUATION_EVENTS: ReadonlySet<HookEventName> = new Set([
  HookEventName.Stop,
  HookEventName.SubagentStop,
]);

/** Events where a successful hook's plain stdout is context for the model. */
const PLAIN_TEXT_CONTEXT_EVENTS: ReadonlySet<HookEventName> = new Set([
  HookEventName.UserPromptSubmit,
  HookEventName.SessionStart,
]);

/**
 * A hook's context: its JSON `additionalContext`, or its plain stdout at exit
 * 0 where the event takes that. A PreCompact hook's context is instructions
 * for the compaction summarizer, which Claude Code reads from plain stdout
 * alone, cut at its cap per hook.
 */
function readHookContext(
  eventName: HookEventName,
  stdout: HookStdout,
  result: HookExecutionResult
): string | undefined {
  const text = stdout.kind === 'text' && result.exitCode === 0 && stdout.text;
  if (eventName === HookEventName.PreCompact) {
    return text ? cutHookText(text, HOOK_SYSTEM_MESSAGE_MAX_CHARS) : undefined;
  }
  if (stdout.kind === 'json') {
    return stdout.output.hookSpecificOutput?.additionalContext || undefined;
  }
  return (PLAIN_TEXT_CONTEXT_EVENTS.has(eventName) && text) || undefined;
}

const PROMPT_REWRITE_UNSUPPORTED_REASON =
  'UserPromptSubmit hooks cannot rewrite the prompt; return decision: "block" instead';

const DEPRECATED_PRE_TOOL_USE_DECISIONS = {
  approve: 'allow',
  block: 'deny',
} as const;

const PROCEED: HookDecision = { kind: 'proceed' };

/**
 * One hook's verdict. A PreToolUse `ask` is no decision of its own: normal
 * permissions decide, so a batch it tops reports `proceed`. It outranks
 * `allow`, which keeps an allow beside it from bypassing them.
 */
type HookVerdict =
  | HookDecision
  | (Omit<Extract<HookDecision, { kind: 'proceed' | 'allow' }>, 'kind'> & {
      kind: 'ask';
    });

const VERDICT_PRECEDENCE: Record<HookVerdict['kind'], number> = {
  proceed: 0,
  allow: 1,
  ask: 2,
  block: 3,
  stop: 4,
};

/** One hook command's classified result. */
interface HookRun {
  result: HookExecutionResult;
  verdict: HookVerdict;
  context: string | undefined;
  systemMessage: string | undefined;
  /**
   * Why the hook's row reports an error: its failure, which is a non-blocking
   * error unless the hook's `onFailure: "block"` made it its block, or why
   * its exit 2 blocked.
   */
  error: string | undefined;
  suppressOutput: boolean | undefined;
}

function readJsonVerdict(
  eventName: HookEventName,
  output: DroidHookOutput,
  preserveRiskLevel: boolean,
  blockReason: string | undefined,
  exitedTwo: boolean
): HookVerdict {
  // JSON on exit 2 cannot undo the block, and on a continuation event a stop
  // would, so there the block stands with any reason the JSON names.
  if (
    output.continue === false &&
    !(exitedTwo && CONTINUATION_EVENTS.has(eventName))
  ) {
    return {
      kind: 'stop',
      reason: output.stopReason || DEFAULT_STOP_REASON,
    };
  }
  if (eventName !== HookEventName.PreToolUse) {
    if (output.decision === 'block' && blockReason) {
      return { kind: 'block', reason: output.reason || blockReason };
    }
    // Ignoring the rewrite would send the very prompt the hook meant to
    // withhold, so a rewrite blocks instead.
    if (
      eventName === HookEventName.UserPromptSubmit &&
      output.hookSpecificOutput?.updatedInput
    ) {
      return { kind: 'block', reason: PROMPT_REWRITE_UNSUPPORTED_REASON };
    }
    return PROCEED;
  }
  const specific = output.hookSpecificOutput;
  const decision =
    specific?.permissionDecision ??
    (output.decision && DEPRECATED_PRE_TOOL_USE_DECISIONS[output.decision]);
  const reason = specific?.permissionDecisionReason || output.reason;
  if (decision === 'deny') {
    return blockReason
      ? { kind: 'block', reason: reason || blockReason }
      : PROCEED;
  }
  const updatedInput = specific?.updatedInput ?? undefined;
  return {
    kind: decision ?? 'proceed',
    updatedInput: updatedInput && { input: updatedInput, preserveRiskLevel },
  };
}

/**
 * English whatever the display locale, like DEFAULT_BLOCK_REASONS: a
 * PreToolUse or PostToolUse block reason is model input. A timeout's failure
 * already says it timed out, so its block says it once.
 */
function describeFailureBlock(
  eventName: HookEventName,
  { timedOutAfterSeconds }: HookExecutionResult,
  failure: string
): string {
  return timedOutAfterSeconds === undefined
    ? `${eventName} hook failed (onFailure: "block"): ${failure}`
    : `${eventName} hook timed out after ${timedOutAfterSeconds}s (onFailure: "block")`;
}

export function classifyHookRun(
  eventName: HookEventName,
  result: HookExecutionResult
): HookRun {
  // A hook the run's abort ended reported nothing of its own, and did not
  // fail: its row marks it cancelled.
  if (result.cancelled) {
    return {
      result,
      verdict: PROCEED,
      context: undefined,
      systemMessage: undefined,
      error: undefined,
      suppressOutput: undefined,
    };
  }
  const stdout = parseHookStdout(eventName, result.stdout);
  const stderr = result.stderr.trim();
  const exitedTwo = result.exitCode === 2;
  const defaultBlockReason = DEFAULT_BLOCK_REASONS[eventName];
  // Not on a continuation event: its block sends the agent back to work,
  // and the agent cannot repair a hook that failed.
  const blocksOnFailure =
    result.onFailure === 'block' &&
    defaultBlockReason !== undefined &&
    !CONTINUATION_EVENTS.has(eventName);
  const failure = (error: string): HookRun => ({
    result,
    verdict: blocksOnFailure
      ? {
          kind: 'block',
          reason: describeFailureBlock(eventName, result, error),
        }
      : PROCEED,
    context: undefined,
    systemMessage: undefined,
    error,
    suppressOutput: undefined,
  });
  if (!exitedTwo && stdout.kind === 'invalid') {
    return failure(stdout.message);
  }
  // Valid JSON on another nonzero exit still decides, except where the
  // hook's failure blocks: there the exit alone fails it, as in Claude Code.
  if (
    !exitedTwo &&
    result.exitCode !== 0 &&
    (stdout.kind === 'text' || blocksOnFailure)
  ) {
    return failure(
      describeFailedExit(result, stdout.kind === 'text' ? stdout.text : '')
    );
  }

  // On exit 2 stderr is the block reason, but a JSON block reason wins.
  const blockReason =
    defaultBlockReason && ((exitedTwo && stderr) || defaultBlockReason);
  const output = stdout.kind === 'json' ? stdout.output : undefined;
  const run: HookRun = {
    result,
    verdict: output
      ? readJsonVerdict(
          eventName,
          output,
          result.preserveRiskLevel === true,
          blockReason,
          exitedTwo
        )
      : PROCEED,
    context: readHookContext(eventName, stdout, result),
    systemMessage: output?.systemMessage || undefined,
    error: undefined,
    suppressOutput: output?.suppressOutput ?? undefined,
  };
  if (!exitedTwo) {
    return run;
  }
  const exitError = describeFailedExit(
    result,
    stdout.kind === 'text' ? stdout.text : ''
  );
  // Where the event cannot block, exit 2 is a failure whatever the JSON
  // decided, and a failed run's output is not feedback.
  if (!blockReason) {
    return failure(exitError);
  }
  // JSON on exit 2 cannot undo the block: its block names the reason, and its
  // stop stands only where stopping still withholds the blocked action.
  return {
    ...run,
    verdict:
      run.verdict.kind === 'stop' || run.verdict.kind === 'block'
        ? run.verdict
        : { kind: 'block', reason: blockReason },
    error: exitError,
  };
}

/**
 * Folds a batch: `continue: false` beats any block (deny), which beats ask,
 * which beats allow. A block's or stop's reason comes only from the hooks
 * that reached it; their distinct reasons are joined, and the joined reason
 * is cut: a stop's at the `systemMessage` cap, a block's at the text budget.
 * The batch's contexts share that budget, and each `systemMessage` keeps its
 * own cap. Unless the batch blocks or stops, every hook's `updatedInput`
 * applies in config order, so an allow cannot skip a sanitizing rewrite; the
 * risk level is kept only when every rewriting hook asks for it.
 */
export function resolveHookRuns(
  runs: readonly HookRun[]
): HookFeedback & HookDecision {
  const contexts = runs.flatMap((run) => run.context ?? []);
  const feedback: HookFeedback = {
    contexts: contexts.map(sharedHookTextCut(contexts)),
    systemMessages: runs.flatMap(({ systemMessage }) =>
      systemMessage === undefined
        ? []
        : [cutHookText(systemMessage, HOOK_SYSTEM_MESSAGE_MAX_CHARS)]
    ),
    // A failure that blocked reaches the user as its block reason instead.
    errors: runs.flatMap(({ verdict, error }) =>
      error !== undefined && verdict.kind === 'proceed' ? [error] : []
    ),
    envFiles: runs.flatMap(({ result }) =>
      result.exitCode === 0 && result.envFile ? [result.envFile] : []
    ),
  };
  const kind = runs.reduce<HookVerdict['kind']>(
    (top, { verdict }) =>
      VERDICT_PRECEDENCE[verdict.kind] > VERDICT_PRECEDENCE[top]
        ? verdict.kind
        : top,
    'proceed'
  );
  if (kind === 'block' || kind === 'stop') {
    const reasons = runs.flatMap(({ verdict }) =>
      verdict.kind === kind && verdict.reason ? [verdict.reason] : []
    );
    return {
      ...feedback,
      kind,
      reason: cutHookText(
        [...new Set(reasons)].join('\n'),
        kind === 'stop' ? HOOK_SYSTEM_MESSAGE_MAX_CHARS : HOOK_TEXT_BUDGET
      ),
    };
  }
  const updates = runs.flatMap(({ verdict }) =>
    'updatedInput' in verdict && verdict.updatedInput
      ? [verdict.updatedInput]
      : []
  );
  return {
    ...feedback,
    kind: kind === 'ask' ? 'proceed' : kind,
    ...(updates.length > 0 && {
      updatedInput: {
        input: Object.assign({}, ...updates.map((update) => update.input)),
        preserveRiskLevel: updates.every((update) => update.preserveRiskLevel),
      },
    }),
  };
}

function didHookPreventAction(
  eventName: HookEventName,
  outcome: HookDecision
): boolean {
  return (
    eventName === HookEventName.UserPromptSubmit &&
    (outcome.kind === 'block' || outcome.kind === 'stop')
  );
}

/**
 * Verdicts whose reason the event's consumer delivers itself: a PreToolUse
 * deny is the tool result, a PostToolUse block is feedback to the model, and
 * a Stop block is the continuation prompt. Every other block or stop reason
 * reaches the user only through the batch's notices.
 */
const CONSUMER_DELIVERED_REASONS: Partial<
  Record<HookEventName, ReadonlySet<HookOutcome['kind']>>
> = {
  [HookEventName.PreToolUse]: new Set(['block']),
  [HookEventName.PostToolUse]: new Set(['block']),
  [HookEventName.Stop]: new Set(['block']),
};

/** The user's notice for a prompt refused with `reason`. */
export function blockedSubmissionNotice(reason: string): string {
  return getI18n().t('common:appMessages.hookBlockedSubmission', { reason });
}

/**
 * What a batch tells the user, whatever its consumer does with the verdict:
 * each `systemMessage` as a warning, each non-blocking error, which repeats
 * what the batch's hook row shows, and as its reason, the reason of a block
 * or stop that no consumer delivers. A rejected prompt is the only outcome a
 * batch establishes; any other consumer may ignore the verdict (automatic
 * compaction, SubagentStop, SessionStart), so its notice is the hook's reason.
 */
function hookUserNotices(
  eventName: HookEventName,
  outcome: HookFeedback & HookDecision
): { warnings: string[]; errors: string[]; reason: string | undefined } {
  const i18n = getI18n();
  const warn = (message: string) =>
    `${i18n.t('common:hooks.warningPrefix')} ${message}`;
  return {
    warnings: outcome.systemMessages.map(warn),
    errors: outcome.errors.map((error) => formatHookError(eventName, error)),
    reason:
      (outcome.kind === 'block' || outcome.kind === 'stop') &&
      !CONSUMER_DELIVERED_REASONS[eventName]?.has(outcome.kind)
        ? didHookPreventAction(eventName, outcome)
          ? blockedSubmissionNotice(outcome.reason)
          : warn(outcome.reason)
        : undefined,
  };
}

/**
 * Persists one user-only notice in the hook row's session and says whether
 * its row was written; a missing, frozen or refused transcript saves none.
 * A written row is announced as HookNoticeAppended, and joins live history
 * while the originating session remains current: a batch that outlives a
 * session switch still targets its originating transcript and does not
 * update the new session's live history. A notice that repeats an error its
 * hook row shows names that row as `hookRowId`.
 */
async function persistHookNotice(
  sessionService: Pick<
    SessionService,
    'appendUserOnlySystemMessage' | 'getCurrentSessionId'
  >,
  sessionId: string,
  context: Pick<ToolExecutionContext, 'updateAction' | 'onHookRow'> | undefined,
  text: string,
  hookRowId?: string
): Promise<boolean> {
  let appended = false;
  try {
    const result = await sessionService.appendUserOnlySystemMessage(text, {
      sessionId,
      onAppended: context?.onHookRow,
      hookRowId,
    });
    appended = result.appended;
    if (result.appended) {
      agentEventBus.emit(AgentEvent.HookNoticeAppended, {
        message: result.committedMessage,
      });
      if (sessionId === sessionService.getCurrentSessionId()) {
        context?.updateAction?.({
          type: 'ADD_MESSAGE',
          id: result.committedMessage.id,
          role: MessageRole.System,
          content: text,
          options: {
            messageType: MessageType.Text,
            visibility: MessageVisibility.UserOnly,
            hookRowId,
          },
        });
      }
    }
  } catch (error) {
    logException(error, '[Agent] Failed to persist hook notice');
  }
  return appended;
}

/**
 * Saves the user's notice for a prompt refused with no hook run of its own:
 * a stop its session's SessionStart hooks asked for. It reads as a blocking
 * UserPromptSubmit hook's notice does, and the result says whether its row
 * was written.
 */
export function persistBlockedSubmissionNotice(
  sessionService: Parameters<typeof persistHookNotice>[0],
  sessionId: string,
  context: Parameters<typeof persistHookNotice>[2],
  reason: string
): Promise<boolean> {
  return persistHookNotice(
    sessionService,
    sessionId,
    context,
    blockedSubmissionNotice(reason)
  );
}

/**
 * Applies a live display update to a hook row. Display is best effort: a
 * failure is logged, and the hooks still run, save their row and deliver
 * their verdict.
 */
function showHookRow(update: () => void): void {
  try {
    update();
  } catch (error) {
    logException(error, '[Agent] Failed to display a hook row');
  }
}

/**
 * The results one hook row carries, everywhere the row is shown, saved or
 * sent. Their output and errors share the budget; classification has already
 * read each capture whole.
 */
function toHookResultPayload(runs: readonly HookRun[]): PersistedHookResult[] {
  const cut = sharedHookTextCut(
    runs.flatMap(({ result, error }) => [
      result.stdout,
      result.stderr,
      ...(error === undefined ? [] : [error]),
    ])
  );
  return runs.map(({ result, suppressOutput, error }) => ({
    exitCode: result.exitCode,
    stdout: cut(result.stdout),
    stderr: cut(result.stderr),
    ...(suppressOutput !== undefined && { suppressOutput }),
    ...(result.cancelled && { cancelled: true }),
    ...(error !== undefined && { error: cut(error) }),
  }));
}

async function executeHookCommandsWithDisplay(params: {
  eventName: HookEventName;
  input: HookInput;
  context: ToolExecutionContext | undefined;
  commands: HookCommand[];
  sessionEnvStages?: Record<HookSide, string>;
}): Promise<HookOutcome> {
  const { eventName, input, context, commands } = params;
  const matcher = getHookMatchTarget(input);
  const hookId = generateUUID();
  const hookCommands = toProtocolHookCommands(commands);
  const startTime = Date.now();
  const hookOrder = getNextHookOrder(startTime);
  const displaySessionId = getDisplaySessionId(input, context);
  const hookAssociation = {
    hookToolCallId: context?.toolCallId,
    ...(input.message_id && { hookParentId: input.message_id }),
  };
  showHookRow(() => {
    if (context?.updateAction) {
      context.updateAction({
        type: 'START_HOOK_EXECUTION',
        id: hookId,
        hookEventName: eventName,
        hookMatcher: matcher,
        hookCommands,
        ...hookAssociation,
        hookOrder,
        startTime,
      });
    } else {
      const store = getLocalHookDisplayStore(displaySessionId);
      store?.addHookExecution(
        hookId,
        {
          hookId,
          hookEventName: eventName,
          hookMatcher: matcher,
          hookCommands,
          ...hookAssociation,
          hookOrder,
          hookStatus: 'executing',
        },
        { notify: false }
      );
      store?.flushNotify(SessionStateEvent.MessageThreadUpdated);
    }
  });

  agentEventBus.emit(AgentEvent.ProjectNotification, {
    notification: {
      type: SessionNotificationType.HOOK_EXECUTION_STARTED,
      hookId,
      hookEventName: eventName,
      hookMatcher: matcher,
      hookCommands,
      ...hookAssociation,
      hookOrder,
    },
  });
  const hookService = getHookService();
  const hookExecutionParams = {
    eventName,
    input,
    ...(context?.abortSignal && { abortSignal: context.abortSignal }),
    ...(context?.toolCallId && { toolCallId: context.toolCallId }),
    matchedCommands: commands,
    sessionEnvStages: params.sessionEnvStages,
  };

  // Once STARTED is on the bus, COMPLETED must always follow, whatever throws
  // after it: an orphaned STARTED leaves a permanently-executing hook row in
  // every connected client (CLI-1124). executeHooks itself never throws.
  let hookResultPayload: PersistedHookResult[] | undefined;
  // A row whose hooks were never classified settles failed.
  let hasErrors = true;
  let outcome: (HookFeedback & HookDecision) | undefined;
  try {
    context?.onHookStarted?.();
    const results = await hookService.executeHooks(hookExecutionParams);
    const runs = results.map((result) => classifyHookRun(eventName, result));
    hookResultPayload = toHookResultPayload(runs);
    hasErrors = hookResultPayload.some(isFailedHookResult);
    outcome = resolveHookRuns(runs);

    const hookPreventedAction = didHookPreventAction(eventName, outcome);

    showHookRow(() => {
      if (context?.updateAction) {
        context.updateAction({
          type: 'UPDATE_HOOK_EXECUTION',
          id: hookId,
          hookStatus: hasErrors
            ? HookExecutionStatus.Error
            : HookExecutionStatus.Completed,
          hookResults: hookResultPayload,
          ...(hookPreventedAction && { hookPreventedAction }),
        });
      } else {
        const store = getLocalHookDisplayStore(displaySessionId);
        const didUpdate = store?.updateHookExecution(
          hookId,
          {
            hookStatus: hasErrors ? 'error' : 'completed',
            hookResults: hookResultPayload,
            ...(hookPreventedAction && { hookPreventedAction }),
          },
          { notify: false }
        );
        if (didUpdate) {
          store?.flushNotify(SessionStateEvent.MessageThreadUpdated);
        }
      }
    });

    const { getSessionService } = await import('./SessionService');
    const sessionService = getSessionService();
    const hookRow = sessionService.appendHookExecution({
      id: hookId,
      sessionId: displaySessionId,
      hookEventName: eventName,
      hookMatcher: matcher,
      hookCommands,
      hookStatus: hasErrors
        ? HookExecutionStatus.Error
        : HookExecutionStatus.Completed,
      hookResults: hookResultPayload,
      ...hookAssociation,
      hookOrder,
      ...(hookPreventedAction && { hookPreventedAction }),
      startTime,
      endTime: Date.now(),
    });
    if (hookRow) context?.onHookRow?.(hookRow);
    // Durable before any consumer reads the verdict: a consumer that throws
    // or returns on it cannot lose what the hook told the user.
    const notices = hookUserNotices(eventName, outcome);
    const persist = (text: string, hookRowId?: string) =>
      persistHookNotice(
        sessionService,
        displaySessionId,
        context,
        text,
        hookRowId
      );
    for (const text of notices.warnings) await persist(text);
    for (const text of notices.errors) await persist(text, hookRow?.id);
    return outcome.kind === 'block' || outcome.kind === 'stop'
      ? {
          ...outcome,
          noticeAppended:
            notices.reason !== undefined && (await persist(notices.reason)),
        }
      : outcome;
  } finally {
    agentEventBus.emit(AgentEvent.ProjectNotification, {
      notification: {
        type: SessionNotificationType.HOOK_EXECUTION_COMPLETED,
        hookId,
        hookEventName: eventName,
        hookMatcher: matcher,
        ...hookAssociation,
        hookOrder,
        ...(outcome &&
          didHookPreventAction(eventName, outcome) && {
            hookPreventedAction: true,
          }),
        hookStatus: hasErrors ? 'error' : 'completed',
        hookResults: (hookResultPayload ?? []).map((result, index) => ({
          ...hookCommands[index],
          ...result,
        })),
      },
    });
  }
}

/**
 * Runs the hooks whose groups match `input` with UI display. `mcpIdentity` is
 * the MCP registration a tool event dispatched to. When `resolveInput` is
 * provided, it builds the full hook payload only after at least one hook
 * matches `input`, and the hooks that run are the ones matching that payload.
 */
export async function executeHooksWithDisplay(
  eventName: HookEventName,
  input: HookInput,
  context: ToolExecutionContext | undefined,
  mcpIdentity?: FactoryTool['mcpIdentity'],
  sessionEnvStages?: Record<HookSide, string>,
  resolveInput?: () => Promise<HookInput>
): Promise<HookOutcome> {
  const hookService = getHookService();
  let commands = hookService.getMatchingHookCommands(input, mcpIdentity);
  let payload = input;
  if (commands.length > 0 && resolveInput) {
    payload = await resolveInput();
    // Hooks saved while the payload was built replace the ones matched
    // before it, so a removed handler never runs on it.
    commands = hookService.getMatchingHookCommands(payload, mcpIdentity);
  }
  if (commands.length === 0) {
    context?.onHookStarted?.();
    return {
      kind: 'proceed',
      contexts: [],
      systemMessages: [],
      errors: [],
      envFiles: [],
    };
  }

  return executeHookCommandsWithDisplay({
    eventName,
    input: payload,
    context,
    commands,
    sessionEnvStages,
  });
}

function serializeSubagentStopResult(result: unknown): string | undefined {
  if (typeof result === 'string') {
    return result;
  }
  if (result === undefined) {
    return undefined;
  }
  return JSON.stringify(result);
}

/**
 * Emits the parent-owned lifecycle event after a Task child reaches a
 * terminal outcome. Hook failures are informational and never replace the
 * Task result.
 */
export async function emitSubagentStopHook(options: {
  sessionId: string;
  transcriptPath: string;
  cwd: string;
  autonomyMode: AutonomyMode;
  toolCallId: string;
  taskName: string;
  taskResult?: unknown;
  taskError?: string;
}): Promise<void> {
  try {
    const input: SubagentStopInput = {
      session_id: options.sessionId,
      transcript_path: options.transcriptPath,
      cwd: options.cwd,
      permission_mode: convertAutonomyModeToPermissionMode(
        options.autonomyMode
      ),
      hook_event_name: HookEventName.SubagentStop,
      task_name: options.taskName,
      task_result: serializeSubagentStopResult(options.taskResult),
      task_error: options.taskError,
      stop_hook_active: false,
    };
    await executeHooksWithDisplay(HookEventName.SubagentStop, input, {
      sessionId: options.sessionId,
      toolCallId: options.toolCallId,
    });
  } catch (error) {
    logException(error, '[Agent] SubagentStop hook execution failed');
  }
}

/**
 * Executes Notification hooks with the standard envelope (session, transcript,
 * cwd, permission mode). Notification hook results are informational only, so
 * errors are logged and swallowed; callers that must not block on hook
 * execution can fire-and-forget the returned promise. `abortSignal` is the
 * signal of the run blocked on what the hook announces, so Stop ends the hook
 * with it; it is `undefined` only when no run waits.
 */
export async function emitNotificationHook(options: {
  message: string;
  notificationType: NotificationInput['notification_type'];
  sessionId: string;
  messageId?: string;
  updateAction?: ToolExecutionContext['updateAction'];
  abortSignal: AbortSignal | undefined;
  onStarted?: () => void;
}): Promise<void> {
  let hasStarted = false;
  const notifyStarted = (): void => {
    if (!hasStarted) {
      hasStarted = true;
      options.onStarted?.();
    }
  };
  try {
    const { getSessionService } = await import('./SessionService');
    const sessionService = getSessionService();
    await executeHooksWithDisplay(
      HookEventName.Notification,
      {
        session_id: options.sessionId,
        transcript_path: sessionService.getSessionTranscriptPath() || '',
        cwd: getAgentWorkingDirectory(),
        permission_mode: convertAutonomyModeToPermissionMode(
          sessionService.getCurrentAutonomyMode()
        ),
        hook_event_name: HookEventName.Notification,
        message_id: options.messageId,
        message: options.message,
        notification_type: options.notificationType,
      },
      {
        updateAction: options.updateAction,
        sessionId: options.sessionId,
        abortSignal: options.abortSignal,
        onHookStarted: notifyStarted,
      }
    );
  } catch (error) {
    logException(error, '[Agent] Notification hook execution failed');
  } finally {
    notifyStarted();
  }
}
