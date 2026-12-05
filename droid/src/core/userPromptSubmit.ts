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
export function skipsPromptSubmitHooks(): boolean {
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

type PromptSubmitParams = Readonly<{
  sessionId: string;
  messageId: string;
  prompt: string;
  hasImages: boolean;
  abortSignal?: AbortSignal;
}>;

const updateAction: NonNullable<ToolExecutionContext['updateAction']> = (
  action
) => getConversationStateManager().updateAction(action);

function hookRunContext({
  sessionId,
  abortSignal,
}: PromptSubmitParams): ToolExecutionContext {
  return { sessionId, abortSignal, updateAction };
}

/**
 * A refusal's notice is shown whether or not its row was saved: one the
 * transcript did not take is shown unstored, while the prompt's session is
 * still current.
 */
function refusePrompt(
  sessionId: string,
  reason: string,
  noticeAppended: boolean
): PromptSubmitDecision {
  if (
    !noticeAppended &&
    sessionId === getSessionService().getCurrentSessionId()
  ) {
    showUnstoredSystemNotice(updateAction, blockedSubmissionNotice(reason));
  }
  return { kind: 'blocked', reason, noticeAppended };
}

/**
 * The UserPromptSubmit hooks' decision on a prompt, whether it starts a turn
 * or joins one. A prompt no hook sees ({@link skipsPromptSubmitHooks}) is
 * admitted with nothing run, whatever its stop says. Otherwise
 * `abortSignal` is the turn's stop, and a prompt is stopped only through it:
 * one the stop reached first, which runs no hook, or one whose hooks the
 * stop reached before any blocked, since a veto outranks the stop. A stopped
 * prompt carries nothing its hooks said. A block refuses the prompt with the
 * batch's reason, which the hook runner has already saved as the user's
 * notice, or shown unstored when it could not; otherwise the hooks' contexts
 * join. `prompt` is the text as submitted, before slash-command or skill
 * expansion. The hook rows and notices join the live conversation history.
 */
export async function decideUserPromptSubmit(
  params: PromptSubmitParams
): Promise<PromptSubmitDecision> {
  if (skipsPromptSubmitHooks()) {
    return { kind: 'admitted', hookContext: undefined };
  }
  const stopped = (): boolean => params.abortSignal?.aborted === true;
  if (stopped()) return { kind: 'stopped' };
  const sessionService = getSessionService();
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
    hookRunContext(params)
  );
  if (outcome.kind === 'block' || outcome.kind === 'stop') {
    return refusePrompt(
      params.sessionId,
      outcome.reason,
      outcome.noticeAppended
    );
  }
  return stopped()
    ? { kind: 'stopped' }
    : {
        kind: 'admitted',
        hookContext: outcome.contexts.join('\n\n') || undefined,
      };
}

/**
 * Admits a prompt that starts a turn, as that turn's prompt-submit step, the
 * hook wait every turn owner records before its turn starts. A user request
 * first waits for the SessionStart runs its session's entry still has in
 * flight, so it finds the context and the stop they file. A stop the
 * session's own SessionStart hooks asked for (`continue: false`) refuses the
 * next of the session's user requests to reach this step as a block does,
 * once and before any hook runs, whether or not a UserPromptSubmit hook
 * would see that request; its notice is saved as it refuses. A prompt
 * already stopped is stopped with nothing read, and so is one the stop
 * reaches while it waits for those SessionStart runs, which leaves the runs
 * going. A prompt whose session a load has replaced, or is replacing, when
 * that wait ends is stopped too, and runs no hook. A turn that is not the
 * user's own request ({@link isUserRequest}) is admitted without running
 * anything. Callers skip a queued AskUser record, which answers a tool call.
 * Otherwise the hooks decide ({@link decideUserPromptSubmit}). What becomes
 * of a stopped prompt is its caller's: a session worker settles it as
 * {@link stoppedPromptDisposition} says, and a one-shot run opens the turn
 * for the stop it holds to end. A stopped wait records as cancelled. The
 * sample names the session current when the hooks settle: a load_session
 * can land while they run.
 */
export function runUserPromptSubmitHooks(
  params: PromptSubmitParams &
    Readonly<{
      role?: MessageRole;
      visibility?: MessageVisibility;
      userMessageSource?: SessionOrigin;
    }>
): Promise<PromptSubmitDecision> {
  return recordPreTurnStep({
    step: PreTurnStep.PromptSubmitHooks,
    run: async (): Promise<PromptSubmitDecision> => {
      if (params.abortSignal?.aborted) return { kind: 'stopped' };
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
          params.abortSignal?.aborted ||
          sessionService.isSessionGone({
            sessionId: params.sessionId,
            generation,
          })
        ) {
          return { kind: 'stopped' };
        }
      }
      const startStop = sessionService.consumePendingSessionStartStop();
      if (startStop === undefined) return await decideUserPromptSubmit(params);
      return refusePrompt(
        params.sessionId,
        startStop,
        await persistBlockedSubmissionNotice(
          sessionService,
          params.sessionId,
          hookRunContext(params),
          startStop
        )
      );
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
 * UserPromptSubmit hooks decide.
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
