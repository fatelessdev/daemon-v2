import {
  QueuePlacement,
  type AddUserMessageParams,
} from '@factory/droid-sdk-core/protocol/droid';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import { hasTaskSubagentSessionTag } from '@factory/utils/session';

import type { ToolExecutionContext } from '@/agent/types';
import { StoppedPromptDisposition } from '@/core/enums';
import type { PromptSubmitDecision } from '@/core/types';
import { isUserRequest } from '@/core/userMessageInjection';
import { HookEventName } from '@/hooks/enums';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { isAskUserAnswerRecord } from '@/services/askUser/queuedAskUser';
import { getConversationStateManager } from '@/services/ConversationStateManager';
import {
  blockedSubmissionNotice,
  convertAutonomyModeToPermissionMode,
  executeHooksWithDisplay,
  persistBlockedSubmissionNotice,
} from '@/services/hook-utils';
import { getHookService } from '@/services/HookService';
import { getSessionService } from '@/services/SessionService';
import { recordPreTurnStep } from '@/telemetry/agent/AgentTelemetry';
import { PreTurnStep, PreTurnStepOutcome } from '@/telemetry/agent/enums';
import { showUnstoredSystemNotice } from '@/utils/messages/persistSystem';

import type {
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * Whether no UserPromptSubmit hook can see a user's request: a Task child's
 * prompt (which its parent agent wrote), or a session with no such hook
 * configured.
 */
function skipsPromptSubmitHooks(): boolean {
  return (
    hasTaskSubagentSessionTag(
      getSessionService().getCurrentSessionTags?.() ?? []
    ) ||
    !getHookService().hasMatchingHooks({
      hook_event_name: HookEventName.UserPromptSubmit,
    })
  );
}

/**
 * Whether admission could refuse the current session's next user request:
 * a pending SessionStart stop, or a UserPromptSubmit hook that sees it.
 */
export function mayRefusePrompt(): boolean {
  return (
    getSessionService().hasPendingSessionStartStop() ||
    !skipsPromptSubmitHooks()
  );
}

/**
 * Admits a prompt that starts a turn through its UserPromptSubmit hooks, as
 * that turn's prompt-submit step, the hook wait every turn owner records
 * before its turn starts. A block or stop refuses the prompt with the batch's
 * reason, which the hook runner has already saved as the user's notice;
 * otherwise the hooks' contexts join for the turn. A user request first waits
 * for the SessionStart runs its session's entry still has in flight, so it
 * finds the context and the stop they file. A stop the session's own
 * SessionStart hooks asked for (`continue: false`) refuses the next of the
 * session's user requests to reach this gate the same way, once and before
 * any hook runs, whether or not a UserPromptSubmit hook would see that
 * request; its notice is saved as it refuses. Either refusal's notice is
 * shown even when its row could not be saved. `prompt` is the text as
 * submitted, before slash-command or skill expansion. A turn that is not the
 * user's own request ({@link isUserRequest}) is admitted without running
 * anything, and so is one no hook sees ({@link skipsPromptSubmitHooks}).
 * Callers skip a queued AskUser record, which answers a tool call.
 * `abortSignal` is the turn's stop, and a prompt is stopped through it: one
 * the stop reached first, or while it waited for those SessionStart runs,
 * which runs no hook and leaves the runs going; or one whose hooks the stop
 * reached before any blocked, since a veto outranks the stop. A prompt whose
 * session a load has replaced, or is replacing, when that wait ends is
 * stopped too, and runs no hook. A stopped prompt carries nothing its hooks
 * said, and its wait records as cancelled.
 * What becomes of it is its caller's: a session worker settles it as
 * {@link stoppedPromptDisposition} says, and a one-shot run opens the turn
 * for the stop it holds to end. The sample names the session current when
 * the hooks settle: a load_session can land while they run. The hook rows
 * and notices join the live conversation history.
 */
export function runUserPromptSubmitHooks(
  params: Readonly<{
    sessionId: string;
    messageId: string;
    prompt: string;
    hasImages: boolean;
    role?: MessageRole;
    visibility?: MessageVisibility;
    userMessageSource?: SessionOrigin;
    abortSignal?: AbortSignal;
  }>
): Promise<PromptSubmitDecision> {
  const stopped = (): boolean => params.abortSignal?.aborted === true;
  return recordPreTurnStep({
    step: PreTurnStep.PromptSubmitHooks,
    run: async (): Promise<PromptSubmitDecision> => {
      if (stopped()) return { kind: 'stopped' };
      if (!isUserRequest(params)) {
        return { kind: 'admitted', hookContext: undefined };
      }
      const sessionService = getSessionService();
      const joining = sessionService.joinEntrySessionStartRuns(
        params.sessionId,
        params.abortSignal
      );
      if (joining) {
        const generation = sessionService.getCurrentSessionGeneration();
        await joining;
        // Hooks run in the current session's project, so after a load they
        // would be the loaded session's.
        if (
          stopped() ||
          sessionService.isSessionGone({
            sessionId: params.sessionId,
            generation,
          })
        ) {
          return { kind: 'stopped' };
        }
      }
      const updateAction: NonNullable<ToolExecutionContext['updateAction']> = (
        action
      ) => getConversationStateManager().updateAction(action);
      const context: ToolExecutionContext = {
        sessionId: params.sessionId,
        abortSignal: params.abortSignal,
        updateAction,
      };
      // A refusal's notice is shown whether or not its row was saved: one
      // the transcript did not take is shown unstored, while the prompt's
      // session is still current.
      const refuse = (
        reason: string,
        noticeAppended: boolean
      ): PromptSubmitDecision => {
        if (
          !noticeAppended &&
          params.sessionId === sessionService.getCurrentSessionId()
        ) {
          showUnstoredSystemNotice(
            updateAction,
            blockedSubmissionNotice(reason)
          );
        }
        return { kind: 'blocked', reason, noticeAppended };
      };
      const startStop = sessionService.consumePendingSessionStartStop();
      if (startStop !== undefined) {
        return refuse(
          startStop,
          await persistBlockedSubmissionNotice(
            sessionService,
            params.sessionId,
            context,
            startStop
          )
        );
      }
      if (skipsPromptSubmitHooks()) {
        return { kind: 'admitted', hookContext: undefined };
      }
      const sessionTitle = sessionService.isSessionTitleManuallySet()
        ? sessionService.getSessionTitle()
        : null;
      const outcome = await executeHooksWithDisplay(
        HookEventName.UserPromptSubmit,
        {
          session_id: params.sessionId,
          transcript_path: sessionService.getSessionTranscriptPath() || '',
          cwd: getAgentWorkingDirectory(),
          permission_mode: convertAutonomyModeToPermissionMode(
            sessionService.getCurrentAutonomyMode()
          ),
          hook_event_name: HookEventName.UserPromptSubmit,
          message_id: params.messageId,
          prompt: params.prompt,
          has_images: params.hasImages,
          ...(sessionTitle ? { session_title: sessionTitle } : {}),
        },
        context
      );
      if (outcome.kind === 'block' || outcome.kind === 'stop') {
        return refuse(outcome.reason, outcome.noticeAppended);
      }
      return stopped()
        ? { kind: 'stopped' }
        : {
            kind: 'admitted',
            hookContext: outcome.contexts.join('\n\n') || undefined,
          };
    },
    labelsOf: (decision) => ({
      sessionId: getSessionService().getCurrentSessionId() ?? undefined,
      turnId: params.messageId,
      outcome:
        decision.kind === 'stopped' ? PreTurnStepOutcome.Cancelled : undefined,
    }),
  });
}

/**
 * What a stop does with a prompt it takes before the prompt reaches a turn,
 * whether Stop drains it from the queue or reaches it while its
 * UserPromptSubmit hooks decide. A prompt reaches its hooks without its
 * queue placement, so only the drain sees an end-of-loop one.
 */
export function stoppedPromptDisposition({
  messageId,
  sender,
  userMessageSource,
  queuePlacement,
}: Readonly<
  Pick<
    AddUserMessageParams,
    'messageId' | 'sender' | 'userMessageSource' | 'queuePlacement'
  >
>): StoppedPromptDisposition {
  if (sender !== undefined || isAskUserAnswerRecord({ messageId })) {
    return StoppedPromptDisposition.Persist;
  }
  return queuePlacement === QueuePlacement.EndOfLoop ||
    userMessageSource === SessionOrigin.Automation
    ? StoppedPromptDisposition.Drop
    : StoppedPromptDisposition.HandBack;
}
