import { UsageTurnIdSchema } from '@factory/common/api/llm-proxy';
import { PR_AUTOFIX_MESSAGE_ID_PREFIX } from '@factory/common/api/pr-autofix';
import { TurnTrigger } from '@factory/common/llm';
import {
  MissionV2SessionKind,
  SESSION_TAG_SUBAGENT,
} from '@factory/common/session';
import { ClientType } from '@factory/common/shared';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import { ExecOutputFormat } from '@factory/droid-sdk-core/protocol/shared';
import { isBackgroundCompletionTurnMessageId } from '@factory/utils/session';

import type { UsageTurnAttribution } from '@/agent/types';
import { isAskUserAnswerRecord } from '@/services/askUser/queuedAskUser';

import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';
import type { MessageSender } from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * The trigger each surface a message can name stands for. Every surface is
 * listed, so adding one means deciding its trigger here. The public API and
 * the readiness and wiki jobs have no trigger of their own and read as
 * unknown, as does a name that is not a surface.
 */
const TRIGGER_BY_SURFACE: ReadonlyMap<string, TurnTrigger | undefined> =
  new Map(
    Object.entries({
      [SessionOrigin.Web]: TurnTrigger.UserApp,
      [SessionOrigin.Desktop]: TurnTrigger.UserApp,
      [SessionOrigin.CliTui]: TurnTrigger.UserApp,
      [SessionOrigin.CliAcp]: TurnTrigger.UserApp,
      [SessionOrigin.Ios]: TurnTrigger.UserApp,
      [SessionOrigin.Slack]: TurnTrigger.UserExternal,
      [SessionOrigin.Jira]: TurnTrigger.UserExternal,
      [SessionOrigin.Linear]: TurnTrigger.UserExternal,
      [SessionOrigin.MicrosoftTeams]: TurnTrigger.UserExternal,
      [SessionOrigin.GoogleChat]: TurnTrigger.UserExternal,
      [SessionOrigin.IMessage]: TurnTrigger.UserExternal,
      [SessionOrigin.Automation]: TurnTrigger.Automation,
      [SessionOrigin.SessionsApi]: TurnTrigger.SessionsApi,
      [SessionOrigin.Sdk]: TurnTrigger.Sdk,
      [SessionOrigin.CliExec]: TurnTrigger.Exec,
      [SessionOrigin.Api]: undefined,
      [SessionOrigin.ReadinessRemediation]: undefined,
      [SessionOrigin.ReadinessEvaluation]: undefined,
      [SessionOrigin.WikiGeneration]: undefined,
      [SessionOrigin.WikiCiSetup]: undefined,
    } satisfies Record<SessionOrigin, TurnTrigger | undefined>)
  );

/**
 * The trigger each kind of session that signs a message stands for. Every
 * kind is listed, so adding one means deciding its trigger here. A kind that
 * is not in the list reads as unknown.
 */
const TRIGGER_BY_SENDER_KIND: ReadonlyMap<string, TurnTrigger | undefined> =
  new Map(
    Object.entries({
      [MissionV2SessionKind.Orchestrator]: TurnTrigger.OrchestratorMessage,
      [MissionV2SessionKind.Agent]: TurnTrigger.AgentMessage,
      [MissionV2SessionKind.TopLevel]: TurnTrigger.TopLevelMessage,
    } satisfies Record<MissionV2SessionKind, TurnTrigger | undefined>)
  );

/**
 * The trigger a message id names by itself, for the namespaces reserved for
 * what the CLI or the backend delivers: a queued AskUser answer record, a
 * background completion delivery, and a forwarded PR auto-fix event. A daemon
 * replaces a PR auto-fix id that a caller other than the backend sends; a
 * worker reached without a daemon accepts one as sent.
 */
function turnTriggerOfMessageId(messageId: string): TurnTrigger | undefined {
  if (isAskUserAnswerRecord({ messageId })) return TurnTrigger.QueuedAnswer;
  if (isBackgroundCompletionTurnMessageId(messageId)) {
    return TurnTrigger.BackgroundCompletion;
  }
  if (messageId.startsWith(PR_AUTOFIX_MESSAGE_ID_PREFIX)) {
    return TurnTrigger.PrAutofix;
  }
  return undefined;
}

/** What a turn's opening message says about itself, as its structured fields carry it. */
interface TurnOpener {
  /**
   * The opening message's id, which names the turn. An id in a namespace
   * reserved for what the CLI or the backend delivers names the trigger too.
   * Like every other marker here it is a hint: a caller that reaches a worker
   * without passing a daemon can write such an id itself.
   */
  turnId: string;
  sender: MessageSender | undefined;
  /** The surface the message itself names. */
  source: SessionOrigin | undefined;
  /** The surface the message's relayed author wrote from, if it has one. */
  authorSource: SessionOrigin | undefined;
  /** Whether the message is a prompt shown in the conversation, not a hidden one. */
  isVisiblePrompt: boolean;
  /**
   * What the caller that submitted the message names about itself, for a
   * prompt that names no surface; undefined where the caller names none or
   * the message was not just submitted.
   */
  callerSurface: string | undefined;
  callerClient: ClientType | undefined;
  callerExecOutputFormat: ExecOutputFormat | undefined;
  tags: readonly SessionTag[] | undefined;
}

/**
 * The origin usage records are told for the turn `opener` starts. The first
 * marker that applies decides the trigger: a reserved id, the sender, the
 * surface the message itself names, the sub-agent session a visible prompt
 * was sent to, the surface its relayed author wrote from, then, for a visible
 * prompt, its caller. Anything else is unknown. An id that is not made of id
 * characters is not reported.
 */
export function resolveUsageTurnAttribution({
  turnId,
  sender,
  source,
  authorSource,
  isVisiblePrompt,
  callerSurface,
  callerClient,
  callerExecOutputFormat,
  tags,
}: TurnOpener): UsageTurnAttribution {
  const subagentTag = tags?.find((tag) => tag.name === SESSION_TAG_SUBAGENT);
  const surfaceOfCaller = (): string | undefined => {
    // An ACP agent is an exec caller whose output format is ACP; the prompts
    // it submits come from the ACP client it serves, an editor or any other.
    if (
      callerSurface === SessionOrigin.CliExec &&
      (callerExecOutputFormat === ExecOutputFormat.Acp ||
        callerExecOutputFormat === ExecOutputFormat.AcpDaemon)
    ) {
      return SessionOrigin.CliAcp;
    }
    // The iOS app names its client and no surface.
    return (
      callerSurface ??
      (callerClient === ClientType.Ios ? SessionOrigin.Ios : undefined)
    );
  };
  const classify = (): TurnTrigger | undefined => {
    const idTrigger = turnTriggerOfMessageId(turnId);
    if (idTrigger) return idTrigger;
    // A sender decides alone: when its kind has no trigger, the steps below
    // are not tried.
    if (sender) return TRIGGER_BY_SENDER_KIND.get(sender.kind);
    if (source) return TRIGGER_BY_SURFACE.get(source);
    // A Task prompt carries the author of its parent's turn, whose surface
    // says who asked the parent, not what sent this prompt.
    if (isVisiblePrompt && subagentTag) return TurnTrigger.SubagentTask;
    if (authorSource) return TRIGGER_BY_SURFACE.get(authorSource);
    if (!isVisiblePrompt) return undefined;
    const surface = surfaceOfCaller();
    return surface ? TRIGGER_BY_SURFACE.get(surface) : undefined;
  };
  const reportable = (id: string | undefined) =>
    UsageTurnIdSchema.safeParse(id).success ? id : undefined;
  return {
    turnId: reportable(turnId),
    turnTrigger: classify(),
    rootTurnId: reportable(subagentTag?.metadata?.rootTurnId),
  };
}
