import { isDeepStrictEqual } from 'node:util';

import { ASK_USER_MAX_QUESTION_CONTEXT_LENGTH } from '@factory/common/askUser';
import { ToolExecutionErrorType } from '@factory/common/session';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import {
  ASK_USER_LINE_BREAK_RE,
  formatAskUserResult,
  isAskUserQuestionsInput,
  parseAskUserToolInput,
} from '@factory/utils/askUser';
import {
  isMissionV2ToolMessagingOn,
  readToolThreadIdInput,
} from '@factory/utils/session';

import {
  findQueuedAskUserSetWithQuestions,
  formatAskUserThreadLine,
  formatPendingQueuedAskUserSets,
  formatQueuedAskUserAlreadyPendingResult,
  formatQueuedAskUserResult,
  isQueuedAskUserOffered,
  isQueuedAskUserSetResolved,
  supersedeQueuedAskUserSet,
} from '@/services/askUser/queuedAskUser';
import {
  emitQueuedAskUserRequest,
  getPendingQueuedAskUserSets,
  getQueuedAskUserSetsAwaitingUser,
  requestAskUserAnswers,
} from '@/services/AskUserAnswerStore';
import { emitNotificationHook } from '@/services/hook-utils';
import { withMissionAwaitingUserInput } from '@/services/mission/missionRunnerOperations';
import { CHAT_THREAD_ID_SOURCES } from '@/services/mission-v2/constants';
import { resolveChatThreadOf } from '@/services/mission-v2/messages';
import { QueuedAskUserRefusal } from '@/telemetry/enums';
import {
  recordAskUserQuestionCount,
  recordQueuedAskUserAsked,
  recordQueuedAskUserDuplicate,
  recordQueuedAskUserRefused,
  recordQueuedAskUserSuperseded,
} from '@/telemetry/queuedAskUserMetrics';
import { readMissionIdentity } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type { AskUserToolInput } from '@factory/droid-core/tools/definitions/cli';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import type { AskUserQuestion } from '@factory/droid-sdk-core/protocol/droid';

/**
 * Why the questions' contexts cannot be asked, if they cannot: a queued set
 * needs one on every question, and each is one line within the length limit.
 * The limits measure a context without the whitespace around it, which it
 * keeps for display.
 */
function getQuestionContextError(
  questions: readonly AskUserQuestion[],
  queued: boolean
): { message: string; refusal: QueuedAskUserRefusal } | undefined {
  const retry = queued
    ? 'Nothing was queued; call AskUser again'
    : 'Nothing was asked; call AskUser again';
  const missing = questions
    .filter(({ context }) => !context)
    .map(({ index }) => index);
  if (queued && missing.length > 0) {
    return {
      refusal: QueuedAskUserRefusal.MissingContext,
      message: `Queued questions need a context on every question (missing on question ${missing.join(', ')}). ${retry} with a context on each question.`,
    };
  }
  for (const { index, context: shown } of questions) {
    const context = shown?.trim();
    if (context === undefined) continue;
    if (ASK_USER_LINE_BREAK_RE.test(context)) {
      return {
        refusal: QueuedAskUserRefusal.InvalidContext,
        message: `The context of question ${index} has a line break; a context is one paragraph on one line. ${retry} with that context on one line.`,
      };
    }
    if (context.length > ASK_USER_MAX_QUESTION_CONTEXT_LENGTH) {
      return {
        refusal: QueuedAskUserRefusal.InvalidContext,
        message: `The context of question ${index} is ${context.length} characters; keep each context to at most ${ASK_USER_MAX_QUESTION_CONTEXT_LENGTH} characters. ${retry} with a shorter context.`,
      };
    }
  }
  return undefined;
}

/**
 * Why a question whose `threadId` names no thread or message in the chat
 * cannot be asked: it has no thread to wait in, and asking it outside one
 * would leave it where the human is not reading.
 */
function getUnknownThreadError(
  named: string,
  queued: boolean
): { message: string; refusal: QueuedAskUserRefusal } {
  return {
    refusal: QueuedAskUserRefusal.UnknownThread,
    message: `${named} is not a thread or a message in this chat. ${queued ? 'Nothing was queued' : 'Nothing was asked'}; call AskUser again with threadId set to ${CHAT_THREAD_ID_SOURCES}. Leave threadId out to ask outside any thread.`,
  };
}

export class AskUserExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  AskUserToolInput
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: AskUserToolInput
  ): AsyncGenerator<DraftToolFeedback<string>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    let parsed;
    try {
      parsed = parseAskUserToolInput(parameters);
    } catch (error) {
      let message = 'Invalid questionnaire format';
      if (error instanceof MetaError && error.metadata) {
        const { line, message: expected } = error.metadata as {
          line?: string;
          message?: string;
        };
        message =
          !line && isAskUserQuestionsInput(parameters)
            ? `Invalid AskUser input: ${expected || ''}`.trim()
            : `Invalid AskUser questionnaire format at line ${line || '?'}: ${expected || ''}`.trim();
      } else if (error instanceof Error) {
        message = error.message;
      }
      yield this.error(
        ToolExecutionErrorType.InvalidParameterLLMError,
        message,
        'Invalid AskUser parameters'
      );
      return;
    }

    const toolCallId = dependencies.toolCallId;
    const sessionId = dependencies.sessionId;
    // Only an orchestrator that reaches the human through MessageUser posts
    // in threads and is offered threadId. Any other session's is dropped, as
    // an unknown key is, so its question is asked outside any thread and the
    // log is not read.
    const named = isMissionV2ToolMessagingOn(readMissionIdentity(dependencies))
      ? readToolThreadIdInput(parameters)
      : undefined;
    // The thread the question waits in is looked up here, ahead of the
    // pending sets: nothing may wait between reading them and queueing, or
    // two calls asking the same questions at once would both queue.
    const threadId = named
      ? await resolveChatThreadOf(sessionId, named)
      : undefined;
    const isThreadKnown = !named || threadId !== undefined;
    // A Stop during the lookup: queueing publishes the request, which
    // cancelling this call's result afterwards would not take back.
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }
    const replay = dependencies.replaysPendingCall === true;
    const offered = isQueuedAskUserOffered(sessionId);
    const missingContext = parsed.questions.some(({ context }) => !context);
    const asked = { toolCallId, questions: parsed.questions };
    // A batch's results are lost with its worker, but a receipt or record
    // written while it ran is saved: a replayed call whose set one resolves
    // is not asked again, and any answer to it arrives as its record.
    const resolved =
      replay && isQueuedAskUserSetResolved(toolCallId, sessionId ?? undefined);
    const pendingSet =
      sessionId && !resolved
        ? findQueuedAskUserSetWithQuestions(
            getPendingQueuedAskUserSets(sessionId),
            parsed.questions
          )
        : undefined;
    // A new explanation replaces a pending set still waiting for the user,
    // for a new call and a replay alike, once the call is valid as a
    // non-blocking AskUser; the call is asked as the set it replaces closes.
    // The call repeats any other set with its questions: the same
    // explanation, an answer on its way, or a receipt that could not be
    // written.
    const outdated =
      offered &&
      pendingSet &&
      !pendingSet.submitted &&
      !isDeepStrictEqual(pendingSet.questions, parsed.questions) &&
      !getQuestionContextError(parsed.questions, true) &&
      isThreadKnown
        ? pendingSet
        : undefined;
    const superseded =
      sessionId &&
      outdated &&
      (await supersedeQueuedAskUserSet(sessionId, outdated, asked))
        ? outdated
        : undefined;
    const repeated = superseded ? undefined : pendingSet;
    // Results are saved once per batch, so nothing says what a replayed call
    // issued before its worker stopped, and only its own request gets back
    // the one the daemon kept. So where a new call gets a verdict that issues
    // nothing (refused for a missing context, or "Not queued again"), a
    // replay is a blocking AskUser; other invalid input was refused the first
    // time too. The cost: a replay whose first verdict was one of those, lost
    // with its batch, blocks the turn on its questions.
    const queued =
      resolved || (offered && !(replay && (repeated || missingContext)));

    const refusal =
      getQuestionContextError(parsed.questions, queued) ??
      (named && !isThreadKnown
        ? getUnknownThreadError(named, queued)
        : undefined);
    if (refusal) {
      if (queued) {
        recordQueuedAskUserRefused(sessionId, refusal.refusal);
      }
      yield this.error(
        ToolExecutionErrorType.InvalidParameterLLMError,
        refusal.message,
        'Invalid AskUser parameters'
      );
      return;
    }

    if (queued && sessionId) {
      if (repeated) {
        recordQueuedAskUserDuplicate(sessionId);
        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          value: formatQueuedAskUserAlreadyPendingResult(
            repeated,
            getQueuedAskUserSetsAwaitingUser(sessionId)
          ),
        };
        return;
      }
      if (!resolved) {
        if (superseded) recordQueuedAskUserSuperseded(sessionId);
        else emitQueuedAskUserRequest(sessionId, asked);
        recordQueuedAskUserAsked(sessionId);
        recordAskUserQuestionCount({
          sessionId,
          queued: true,
          questionCount: parsed.questions.length,
        });
      }
      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: formatQueuedAskUserResult(
          getQueuedAskUserSetsAwaitingUser(sessionId),
          superseded,
          threadId
        ),
      };
      return;
    }

    // Notify hooks that the CLI is blocked on user input before showing the
    // questionnaire, matching the permission_prompt emit in ToolExecutor.
    // No question content in the message (CMEK policy).
    await emitNotificationHook({
      message: `Factory CLI is asking the user ${parsed.questions.length} question(s)`,
      notificationType: 'elicitation_dialog',
      sessionId: dependencies.sessionId,
      abortSignal: dependencies.abortSignal,
    });

    // Request answers from UI - this will wait until user completes the
    // questionnaire. A mission orchestrator turn flips the mission to
    // AwaitingInput for the duration of the wait so clients surface that the
    // run is blocked on the user.
    let answers;
    try {
      answers = await withMissionAwaitingUserInput(() => {
        // Counted as the questions go to the user: a Stop while the hook or
        // the mission flip runs refuses the request, which never shows them.
        if (!dependencies.abortSignal?.aborted) {
          recordAskUserQuestionCount({
            sessionId,
            queued: false,
            questionCount: parsed.questions.length,
          });
        }
        return requestAskUserAnswers(
          toolCallId,
          parsed.questions,
          dependencies.abortSignal,
          dependencies.sessionId,
          dependencies.onRespondedBy
        );
      });
    } catch (error) {
      if (error instanceof ToolAbortError) {
        throw error;
      }
      yield this.error(
        ToolExecutionErrorType.EnvironmentStateError,
        error instanceof Error ? error.message : 'User cancelled AskUser',
        'AskUser cancelled'
      );
      return;
    }

    if (answers.length !== parsed.questions.length) {
      yield this.error(
        ToolExecutionErrorType.EnvironmentStateError,
        `AskUser collected ${answers.length} answers for ${parsed.questions.length} questions.`,
        'AskUser answers incomplete'
      );
      return;
    }

    // Sets answered along with this question are on their way to the model.
    const pendingQueued = sessionId
      ? formatPendingQueuedAskUserSets(
          getQueuedAskUserSetsAwaitingUser(sessionId)
        )
      : '';
    yield {
      type: DraftToolFeedbackType.Result,
      isError: false,
      // The thread's line goes first: every reader of the answers skips what
      // precedes the first question, and reads on past the last answer.
      value: [
        threadId ? formatAskUserThreadLine(threadId) : '',
        formatAskUserResult(answers),
        pendingQueued,
      ]
        .filter(Boolean)
        .join('\n\n'),
    };
  }

  private error(
    errorType: ToolExecutionErrorType,
    llmError: string,
    userError: string
  ): DraftToolFeedback<string> {
    return {
      type: DraftToolFeedbackType.Result,
      isError: true,
      errorType,
      llmError,
      userError,
    };
  }
}
