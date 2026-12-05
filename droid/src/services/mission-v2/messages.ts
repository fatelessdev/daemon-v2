import {
  convertMessageEventToFactoryDroidMessage,
  MissionV2SessionKind,
} from '@factory/common/session';
import {
  ConnectionClosedError,
  isRetryableCloseCode,
  JsonRpcRequestError,
} from '@factory/daemon-sdk';
import { SessionNotFoundError } from '@factory/daemon-sdk/session';
import {
  type MessageUserResult,
  MessageUserResultSchema,
} from '@factory/droid-core/tools/definitions';
import { AgentTurnCompletionReason } from '@factory/droid-sdk-core/protocol/droid';
import { MissionMachineTargetKind } from '@factory/droid-sdk-core/protocol/session';
import {
  type FactoryDroidMessage,
  MESSAGE_SENDER_KIND_PROTOCOL_VERSION,
  MessageContentBlockType,
  MessageRole,
  type MessageSender,
  MessageVisibility,
  withMessageSenderHeader,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { isProtocolVersionAtLeast } from '@factory/droid-sdk-core/protocol/shared';
import {
  TOOL_LLM_ID_ASK_USER,
  TOOL_LLM_ID_MESSAGE_USER,
  TOOL_LLM_ID_REQUEST_ATTENTION,
} from '@factory/droid-sdk-core/protocol/tools';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import {
  getToolResultBlocks,
  isPendingToolResultMarker,
  isToolResultError,
  toolResultText,
} from '@factory/utils/messages';
import {
  ChatThreadIndex,
  getMissionV2SessionTagMetadata,
  isChatThreadHumanMessage,
  isMissionV2LedgerOn,
  isMissionV2ToolMessagingOn,
  readAskUserQuestionThread,
  readMessageUserPostThread,
  readRequestAttentionThread,
} from '@factory/utils/session';

import { isSideChatTurn } from '@/agent/turnContext';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { isQueuedAskUserMessageId } from '@/services/askUser/queuedAskUser';
import { DelegationCore } from '@/services/delegation/DelegationCore';
import { isMissionAgentWorking } from '@/services/mission-v2/agentActions';
import {
  readDaemonMissionV2Session,
  resolveMissionAgentTarget,
} from '@/services/mission-v2/agents';
import {
  MISSION_AGENT_TURN_FAILED_MESSAGE_ID_PREFIX,
  MISSION_AGENT_TURN_FAILED_NOTICE_LEAD,
} from '@/services/mission-v2/constants';
import { MissionMessageDeliveryFailureReason } from '@/services/mission-v2/enums';
import {
  getEnforceableMissionMachineRemovals,
  getGoverningMissionMachineRemoval,
  getMissionDelegationTarget,
  isMissionMachineRemovalImmediate,
} from '@/services/mission-v2/machines';
import {
  getHackbotFailedTurnTail,
  type HackbotProfileSource,
} from '@/services/mission-v2/profile';
import { isTopLevelSessionAgent } from '@/services/mission-v2/session';
import type {
  MessageReminder,
  MissionAgentTarget,
} from '@/services/mission-v2/types';
import { getSessionService } from '@/services/SessionService';
import {
  isFailedTurnCompletionReason,
  isRetryableTurnFailure,
} from '@/utils/agentTurnCompletion';
import { HarnessReminder } from '@/utils/messages/enums';
import { wrapInSystemReminder } from '@/utils/systemReminderUtils';
import { generateUUID } from '@/utils/uuid';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';
import type { ProfileInstructionsMessage } from '@factory/utils/session';

export const LEDGER_MESSAGE_REMINDER = wrapInSystemReminder(
  'REMINDER: Before ending your turn, ensure that ledger/progress.json is up to date. progressEstimate and current should change most turns; history should change only for important developments. Skip this until the user has said what they want.'
);

/**
 * Follows each message delivered to an orchestrator with workstream tasks on.
 * {@link ORCHESTRATOR_TASKS_REMINDER} says how to create tasks once per
 * summary; this one asks for the update a message usually brings.
 */
export const WORKSTREAM_TASKS_MESSAGE_REMINDER = wrapInSystemReminder(
  'REMINDER: Before ending your turn, make sure the workstream tasks are up to date, including statuses, links, docs, etc. Skip this if there is no clear task or request.'
);

/** Task ids in backticks show in the app's chat as links to the task. */
const TASK_ID_MENTION_LINE =
  'In your replies in this chat, write the id of a workstream task as inline code, such as `TASK-8`, so the chat shows it as a link to the task.';

function orchestratorTasksReminder(taskIdLine: string): string {
  return wrapInSystemReminder(
    [
      'Before you hand work the human asked for to an agent, create a workstream task for it with CreateTask.',
      'Create one task for each deliverable the human will see, regardless of how the work is delegated.',
      'A check the human asks for, such as running the tests, belongs to the task for the work it checks, not a task of its own.',
      taskIdLine,
      'Tasks should include brief notes about the work to be done and the goal/deliverable.',
      'List requirements, steps or open questions in task notes as short bullets.',
      'Task titles should name the outcome in a short imperative phrase. They should not have identifiers like PR numbers, file names, or ticket names - track related objects in links instead.',
      TASK_ID_MENTION_LINE,
    ].join('\n')
  );
}

const ORCHESTRATOR_TASKS_REMINDER = orchestratorTasksReminder(
  "taskId should be passed in SpawnAgent or SendMessage to inject a task into the agent's context"
);

/** While SpawnAgent requires a task, which it does not for an unattended listener agent. */
const ORCHESTRATOR_TASKS_REQUIRED_REMINDER = orchestratorTasksReminder(
  "taskId is required in SpawnAgent unless you are starting an unattended listener agent (unattended: true), since watching a source is not a task. Pass it in SendMessage too, to inject a task into the agent's context"
);

/**
 * A top-level session hands work to its own agents with SpawnAgent and to the
 * user's sessions and workstreams, which keep tasks of their own.
 */
const TOP_LEVEL_TASKS_REMINDER = wrapInSystemReminder(
  [
    'Before you hand work the user asked for to an agent of your own with SpawnAgent, create a task for it with CreateTask.',
    'Create one task for each deliverable the user will see. Work you start with StartSession or StartWorkstream needs no task here.',
    "taskId should be passed in SpawnAgent to inject a task into the agent's context",
    'Tasks should include brief notes about the work to be done and the goal/deliverable.',
    'List requirements, steps or open questions in task notes as short bullets.',
    'Task titles should name the outcome in a short imperative phrase. They should not have identifiers like PR numbers, file names, or ticket names - track related objects in links instead.',
    TASK_ID_MENTION_LINE,
  ].join('\n')
);

/**
 * The task reminder a lead (a workstream orchestrator or a top-level session)
 * gets before its first request, or null. Side chats carry the lead's tags but
 * don't hand out work. `workstreamTasks` is read only for a lead and
 * `spawnTaskRequired` only for an orchestrator, since this runs before every
 * request of every session.
 */
export function getWorkstreamTasksReminder(
  tags: readonly SessionTag[] | undefined,
  {
    workstreamTasks,
    spawnTaskRequired = () => false,
  }: { workstreamTasks: () => boolean; spawnTaskRequired?: () => boolean }
): string | null {
  if (isSideChatTurn(tags)) return null;
  const kind = getMissionV2SessionTagMetadata(tags)?.kind;
  if (
    kind !== MissionV2SessionKind.Orchestrator &&
    kind !== MissionV2SessionKind.TopLevel
  ) {
    return null;
  }
  if (!workstreamTasks()) return null;
  if (kind === MissionV2SessionKind.TopLevel) return TOP_LEVEL_TASKS_REMINDER;
  return spawnTaskRequired()
    ? ORCHESTRATOR_TASKS_REQUIRED_REMINDER
    : ORCHESTRATOR_TASKS_REMINDER;
}

const SHARED_FOLDER_DOCS_LINE =
  '- When asked for a plan, spec, design doc, proposal, or similar, write it as a Markdown doc in the shared folder.';

const DOCUMENT_LINKS_LINE =
  "- When you mention a doc in the shared folder, link it as [path/to/file.md](document://path/to/file.md) so the human can open it. When you point at a part of a doc, link its heading: [file.md › Heading](document://path/to/file.md#heading), where #heading is the heading's slug.";

const DOC_COMMENTS_LINE =
  '- When using the droid space comment CLI, be thoughtful whether to address and resolve a comment (requests) vs. when to reply directly (questions). Some questions may be interpreted as "change the doc so it answers the question" vs. "reply in the thread".';

const REQUEST_ATTENTION_LINE =
  '- When you want human review after writing or making changes, call RequestAttention with a one-line note and the target, such as document://specs/checkout-plan.md.';

/**
 * How a workstream session works with docs in its shared folder, or null.
 * Orchestrators and agents both get it; side chats, the top-level droid, and
 * sessions outside a workstream don't, nor does a session with no shared
 * folder or one that is off or detached, where the folder notice says to use
 * SendMessage instead.
 * The comment line goes only to a session with Missions 2.0 shared context,
 * and the RequestAttention line only under doc collab M2, which adds that
 * tool. The task id line goes only to an agent with workstream tasks on; an
 * orchestrator has it in its task reminder. Each wording change re-sends the
 * reminder once to running sessions.
 */
export function getWorkstreamDocsReminder(
  tags: readonly SessionTag[] | undefined,
  {
    sharedContext,
    docCollab,
    sharedFolderUnavailable,
    workstreamTasks,
  }: {
    sharedContext: () => boolean;
    docCollab: () => boolean;
    sharedFolderUnavailable: () => boolean;
    workstreamTasks: () => boolean;
  }
): string | null {
  if (isSideChatTurn(tags)) return null;
  const kind = getMissionV2SessionTagMetadata(tags)?.kind;

  if (
    kind !== MissionV2SessionKind.Orchestrator &&
    kind !== MissionV2SessionKind.Agent
  ) {
    return null;
  }

  if (sharedFolderUnavailable()) return null;
  const lines = [SHARED_FOLDER_DOCS_LINE, DOCUMENT_LINKS_LINE];

  if (sharedContext()) lines.push(DOC_COMMENTS_LINE);
  if (docCollab()) lines.push(REQUEST_ATTENTION_LINE);
  if (kind === MissionV2SessionKind.Agent && workstreamTasks()) {
    lines.push(`- ${TASK_ID_MENTION_LINE}`);
  }

  return wrapInSystemReminder(`\n${lines.join('\n')}\n`);
}

/**
 * Earlier wordings of {@link LEDGER_MESSAGE_REMINDER} that released CLIs saved.
 * A session saved by one keeps its reminder after an upgrade, and a retry of
 * its prompt still owes the turn the progress update.
 */
const PREVIOUS_LEDGER_MESSAGE_REMINDERS: ReadonlySet<string> = new Set([
  wrapInSystemReminder(
    'REMINDER: Before ending your turn, ensure that ledger/progress.json is up to date. progressEstimate and current should change most turns; history should change only for important developments.'
  ),
]);

function isLlmOnlyReminderRow(
  message: FactoryDroidMessage,
  matches: (text: string) => boolean
): boolean {
  const [block, ...rest] = message.content;
  return (
    message.role === MessageRole.User &&
    message.visibility === MessageVisibility.LLMOnly &&
    rest.length === 0 &&
    block?.type === MessageContentBlockType.Text &&
    matches(block.text)
  );
}

export function isWorkstreamTasksMessageReminder(
  message: FactoryDroidMessage
): boolean {
  return isLlmOnlyReminderRow(
    message,
    (text) => text === WORKSTREAM_TASKS_MESSAGE_REMINDER
  );
}

export function isLedgerMessageReminder(message: FactoryDroidMessage): boolean {
  return isLlmOnlyReminderRow(
    message,
    (text) =>
      text === LEDGER_MESSAGE_REMINDER ||
      PREVIOUS_LEDGER_MESSAGE_REMINDERS.has(text)
  );
}

/**
 * Whether `message` is input sent to this session, not something the CLI
 * wrote itself: LLM-only input, user-only notices, tool results, and queued
 * AskUser answers.
 */
function isDeliveredUserMessage(
  message: Pick<FactoryDroidMessage, 'id' | 'role' | 'visibility' | 'content'>
): boolean {
  return (
    message.role === MessageRole.User &&
    (message.visibility === undefined ||
      message.visibility === MessageVisibility.Both) &&
    !isQueuedAskUserMessageId(message.id) &&
    !message.content.some(
      (block) => block.type === MessageContentBlockType.ToolResult
    )
  );
}

const LEDGER_PROGRESS: MessageReminder = {
  text: LEDGER_MESSAGE_REMINDER,
  harnessReminder: HarnessReminder.LedgerProgress,
};

const WORKSTREAM_TASKS_PROGRESS: MessageReminder = {
  text: WORKSTREAM_TASKS_MESSAGE_REMINDER,
  harnessReminder: HarnessReminder.WorkstreamTasksProgress,
};

/**
 * The reminders to file directly after `message`, in order, when the human,
 * an automation or an agent sent it to an orchestrator. The Ledger reminder
 * comes first so a retried prompt finds it in the next row. A side chat gets
 * none: it carries the orchestrator's tags but not its progress report or
 * tasks. Nor does a message the CLI wrote itself. `workstreamTasks` is called
 * only when the message gets reminders.
 */
export function getMessageReminders(
  tags: readonly SessionTag[] | undefined,
  message: Pick<FactoryDroidMessage, 'id' | 'role' | 'visibility' | 'content'>,
  { workstreamTasks }: { workstreamTasks: () => boolean }
): MessageReminder[] {
  if (!isDeliveredUserMessage(message) || isSideChatTurn(tags)) return [];

  const identity = getMissionV2SessionTagMetadata(tags);
  if (identity?.kind !== MissionV2SessionKind.Orchestrator) return [];

  const reminders: MessageReminder[] = [];
  if (isMissionV2LedgerOn(identity)) reminders.push(LEDGER_PROGRESS);
  if (workstreamTasks()) reminders.push(WORKSTREAM_TASKS_PROGRESS);
  return reminders;
}

interface MissionMessageRecipientContext {
  readonly identity: MissionV2SessionTagMetadata;
  readonly recipient: Readonly<MissionAgentTarget>;
}

/** The context with the placement its hosting daemon reported, if any. */
function withListedPlacement(
  context: MissionMessageRecipientContext,
  listed: Pick<MissionAgentTarget, 'templateId' | 'machineLabel'> | undefined
): MissionMessageRecipientContext {
  const templateId = listed?.templateId;
  const { recipient } = context;
  if (
    templateId === undefined ||
    (templateId === recipient.templateId &&
      (recipient.machineLabel !== undefined ||
        listed?.machineLabel === undefined))
  ) {
    return context;
  }
  return {
    ...context,
    recipient: { ...recipient, templateId, machineLabel: listed?.machineLabel },
  };
}
function readMissionMessageIdentity(
  identity: MissionV2SessionTagMetadata
): MissionV2SessionTagMetadata {
  // A Script can outlive the host's active session; saved mission tags stay authoritative.
  const current = getMissionV2SessionTagMetadata(
    getSessionService().getSessionTags(identity.missionId)
  );
  return current?.kind === MissionV2SessionKind.Orchestrator &&
    current.missionId === identity.missionId
    ? current
    : identity;
}

/** SendMessage alone may restore an agent, and must not revive removed placement. */
function assertMissionMessageRecipientAllowed(
  context: MissionMessageRecipientContext | undefined,
  {
    archived = context?.recipient.archived !== undefined,
    idle = false,
  }: { archived?: boolean; idle?: boolean } = {}
): ReturnType<typeof getGoverningMissionMachineRemoval> {
  if (!context) return undefined;
  const removal = getGoverningMissionMachineRemoval(
    readMissionMessageIdentity(context.identity),
    context.recipient
  );
  if (
    removal &&
    (archived || idle || isMissionMachineRemovalImmediate(removal))
  ) {
    throw new MetaError(
      "This agent's machine was removed from the workstream; add the machine back or start a new agent.",
      { reason: MissionMessageDeliveryFailureReason.AgentMachineRemoved }
    );
  }
  return removal;
}

/**
 * Checks removals and live work before loading or sending. Returns the
 * context with any template placement the hosting daemon reported.
 */
async function checkMissionMessageDelivery(
  core: DelegationCore,
  context: MissionMessageRecipientContext | undefined
): Promise<MissionMessageRecipientContext | undefined> {
  if (!context) return undefined;
  const identity = readMissionMessageIdentity(context.identity);
  let checked = context;
  if (
    context.recipient.sessionId !== identity.missionId &&
    // A pointer-only backend record can keep the template but not the label
    // that tells two sizes of one environment apart.
    (!context.recipient.templateId ||
      context.recipient.machineLabel === undefined) &&
    getEnforceableMissionMachineRemovals(identity).some(
      (removal) => removal.target.kind === MissionMachineTargetKind.Template
    )
  ) {
    // Sync-off registration omits placement even when the hosting daemon is unarchived.
    const listed = await readDaemonMissionV2Session(
      core,
      context.recipient.sessionId
    );
    checked = withListedPlacement(context, listed?.entry);
  }
  const removal = assertMissionMessageRecipientAllowed(checked);
  if (!removal) return checked;
  // Before its deadline, wind-down permits handoffs only to existing work.
  const opened = await core.withController((controller) =>
    controller.listOpenedSessions({ includeArchived: true })
  );
  assertMissionMessageRecipientAllowed(checked, {
    idle: !isMissionAgentWorking(opened, checked.recipient.sessionId),
  });
  return checked;
}

/**
 * A recorded MessageUser result, read without the output schema's strictness
 * so a result a later CLI wrote with more fields still counts as posted.
 */
const PostedMessageUserResultSchema = MessageUserResultSchema.strip();

/**
 * What the successful MessageUser calls answered in `message` posted.
 * `messageUserCalls` collects the calls' ids as the caller walks the
 * transcript in order, so a result is read only for a MessageUser call.
 */
function readMessageUserPosts(
  message: FactoryDroidMessage,
  messageUserCalls: Set<string>
): MessageUserResult[] {
  for (const block of message.content) {
    if (
      block.type === MessageContentBlockType.ToolUse &&
      block.name === TOOL_LLM_ID_MESSAGE_USER
    ) {
      messageUserCalls.add(block.id);
    }
  }
  return getToolResultBlocks(message).flatMap((result) => {
    if (
      !messageUserCalls.has(result.toolUseId) ||
      isPendingToolResultMarker(result) ||
      isToolResultError(result)
    ) {
      return [];
    }
    try {
      const posted = PostedMessageUserResultSchema.safeParse(
        JSON.parse(toolResultText(result.content))
      );
      return posted.success ? [posted.data] : [];
    } catch (error) {
      logWarn('[Tool] Skipped an unreadable MessageUser result', {
        toolUseId: result.toolUseId,
        cause: error,
      });
      return [];
    }
  });
}

/**
 * The chat's threads, from its human messages, MessageUser posts, and the
 * AskUser questions and RequestAttention requests that name a thread.
 * `threads` holds what an earlier call placed; a message keeps its first
 * placement.
 */
export function resolveChatThreads(
  messages: readonly FactoryDroidMessage[],
  threads = new ChatThreadIndex()
): ChatThreadIndex {
  const results = new Map(
    messages.flatMap((message) =>
      getToolResultBlocks(message).map(
        (result) => [result.toolUseId, result] as const
      )
    )
  );
  for (const message of messages) {
    if (isChatThreadHumanMessage(message)) {
      threads.place(message.id, message.replyTo ?? []);
      continue;
    }
    for (const block of message.content) {
      if (block.type !== MessageContentBlockType.ToolUse) continue;
      const result = results.get(block.id);
      if (block.name === TOOL_LLM_ID_ASK_USER) {
        const question = readAskUserQuestionThread({
          input: block.input,
          result,
        });
        if (question?.quotedId) threads.place(block.id, [question.quotedId]);
        continue;
      }
      if (block.name === TOOL_LLM_ID_REQUEST_ATTENTION) {
        const request = readRequestAttentionThread({
          input: block.input,
          result,
        });
        if (request?.quotedId) threads.place(block.id, [request.quotedId]);
        continue;
      }
      if (block.name !== TOOL_LLM_ID_MESSAGE_USER) continue;
      // A call without a result, as one an interruption cut off, may have
      // posted nothing, so neither side can reply to it.
      if (!result) continue;
      const post = readMessageUserPostThread({ input: block.input, result });
      if (post) threads.place(block.id, post.threadId ? [post.threadId] : []);
    }
  }
  return threads;
}

/**
 * The thread the message `id` is in, or undefined when the session's chat
 * has no such message. Read from the full log rather than the in-memory
 * history, so a thread started before a compaction still resolves.
 */
export async function resolveChatThreadOf(
  sessionId: string | undefined,
  id: string
): Promise<string | undefined> {
  return resolveChatThreads(
    (await getSessionService().getAllMessageEvents(sessionId)).map(
      convertMessageEventToFactoryDroidMessage
    )
  ).threadOf(id);
}

type HeldChatThreads = {
  held?: { sessionId: string; threads: ChatThreadIndex };
};
const createHeldChatThreads = (): HeldChatThreads => ({});
const heldChatThreadsDescriptor = createAgentServiceDescriptor({
  name: 'MissionHeldChatThreads',
  lifecycle: 'agent',
  create: createHeldChatThreads,
});
const processHeldChatThreads = createHeldChatThreads();

/**
 * The chat threads the agent running here holds between requests, for the
 * session it is serving. An agent that shares its process with others holds
 * its own, so two orchestrators taking turns do not each make the other read
 * its log again.
 */
function getHeldChatThreads(): HeldChatThreads {
  return (
    getAgentScopedService(heldChatThreadsDescriptor) ?? processHeldChatThreads
  );
}

/**
 * The chat's threads for a request assembled from `history`, so each
 * message can be headed with its thread. A session's first request reads
 * the full log, so a thread started before a compaction, or before this
 * process, is known; every later request only places what `history` has
 * gained, with no read. A message keeps its first placement, so the thread
 * its header shows never changes and the cached prefix holds.
 */
export async function getRequestChatThreads(
  sessionId: string | undefined,
  history: readonly FactoryDroidMessage[]
): Promise<ChatThreadIndex> {
  if (!sessionId) return resolveChatThreads(history);
  const holder = getHeldChatThreads();
  if (holder.held?.sessionId !== sessionId) {
    let logged: FactoryDroidMessage[];
    try {
      logged = (await getSessionService().getAllMessageEvents(sessionId)).map(
        convertMessageEventToFactoryDroidMessage
      );
    } catch (error) {
      // Not held, so the next request reads the log again.
      logWarn('[Mission] Chat threads read from the request history alone', {
        sessionId,
        cause: error,
      });
      return resolveChatThreads(history);
    }
    holder.held = { sessionId, threads: resolveChatThreads(logged) };
  }
  return resolveChatThreads(history, holder.held.threads);
}

export const MESSAGE_USER_REMINDER = wrapInSystemReminder(
  'Your last reply was not shown to the human. Send it with MessageUser only if it reports a change they need to know about; otherwise end your turn.'
);

/**
 * The messages delivered to the lead from `openerIndex` back to where it
 * last answered: a reply that ended a turn, with no tool call, or a
 * MessageUser post, even one made beside other tool calls. A steered or
 * batched delivery can put a person's message before an agent's, and both
 * are still unanswered.
 */
function deliveredSinceLastAnswer(
  history: readonly FactoryDroidMessage[],
  openerIndex: number
): FactoryDroidMessage[] {
  // Walking back reads a post's result before its call.
  const messageUserCalls = new Set(
    history
      .slice(0, openerIndex + 1)
      .flatMap((message) =>
        message.content.flatMap((block) =>
          block.type === MessageContentBlockType.ToolUse &&
          block.name === TOOL_LLM_ID_MESSAGE_USER
            ? [block.id]
            : []
        )
      )
  );
  const delivered: FactoryDroidMessage[] = [];
  for (let index = openerIndex; index >= 0; index--) {
    const message = history[index];
    if (
      (message.role === MessageRole.Assistant &&
        !message.content.some(
          (block) =>
            block.type === MessageContentBlockType.ToolUse &&
            block.name !== TOOL_LLM_ID_MESSAGE_USER
        )) ||
      readMessageUserPosts(message, messageUserCalls).length > 0
    ) {
      break;
    }
    if (isDeliveredUserMessage(message)) delivered.push(message);
  }
  return delivered;
}

/**
 * Whether a tool-messaging orchestrator's turn, about to end, owes
 * {@link MESSAGE_USER_REMINDER}: its final reply has text, which the human
 * does not see, and the turn posted nothing with MessageUser. The turn is
 * what followed the latest message sent to the session, so a turn already
 * reminded once is left to end. Not for a turn only agents' messages and
 * automations' events opened, whose reply no human is waiting on, and not
 * in a side chat, whose replies are shown.
 */
export function owesMessageUserReminder(
  tags: readonly SessionTag[] | undefined,
  readHistory: () => readonly FactoryDroidMessage[]
): boolean {
  if (
    isSideChatTurn(tags) ||
    !isMissionV2ToolMessagingOn(getMissionV2SessionTagMetadata(tags))
  ) {
    return false;
  }
  const history = readHistory();
  const openerIndex = history.findLastIndex((message) =>
    isDeliveredUserMessage(message)
  );
  if (
    openerIndex >= 0 &&
    deliveredSinceLastAnswer(history, openerIndex).every(
      (message) => message.sender !== undefined || message.literalText === true
    )
  ) {
    return false;
  }
  const turn = history.slice(openerIndex + 1);
  const reply = turn.findLast(
    (message) => message.role === MessageRole.Assistant
  );
  const messageUserCalls = new Set<string>();
  return (
    reply !== undefined &&
    reply.content.some(
      (block) =>
        block.type === MessageContentBlockType.Text && block.text.trim() !== ''
    ) &&
    !turn.some(
      (message) =>
        message.role === MessageRole.User &&
        message.content.some(
          (block) =>
            block.type === MessageContentBlockType.Text &&
            block.text === MESSAGE_USER_REMINDER
        )
    ) &&
    !turn.some(
      (message) => readMessageUserPosts(message, messageUserCalls).length > 0
    )
  );
}

/** An agent signs its messages with its own session title, as the user sees it. */
function getAgentSenderTitle(sessionId: string): string {
  return (
    getSessionService().getSessionTitle(sessionId)?.trim() ||
    `Agent ${sessionId.slice(0, 8)}`
  );
}

/** Who a mission session's messages are from, as the recipient's transcript shows it. */
export function getMissionMessageSender(
  identity: MissionV2SessionTagMetadata,
  sessionId: string
): MessageSender {
  return identity.kind === MissionV2SessionKind.Orchestrator
    ? { kind: MissionV2SessionKind.Orchestrator, sessionId }
    : {
        kind: MissionV2SessionKind.Agent,
        title: getAgentSenderTitle(sessionId),
        sessionId,
      };
}

/** Dials to a recipient's machine before the message itself is given up on. */
const MAX_DELIVERY_DIALS = 3;

/**
 * Pause before the second and third dial. The relay needs a moment to notice
 * a dropped machine, and a little jitter keeps agents that lost the same
 * machine from redialing in lockstep.
 */
const REDIAL_BACKOFF_MS: readonly number[] = [250, 1_000];
const REDIAL_JITTER_RATIO = 0.25;

function redialDelayMs(failedAttempt: number): number {
  const base =
    REDIAL_BACKOFF_MS[Math.min(failedAttempt, REDIAL_BACKOFF_MS.length) - 1];
  return Math.round(base * (1 + Math.random() * REDIAL_JITTER_RATIO));
}

/** Resolves after `ms`, or as soon as the signal aborts. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Unarchives a session the daemon refused a message for because it is archived,
 * through that daemon's own unarchive, which mirrors it to the backend where
 * Cloud Sync is on.
 * False when the session isn't archived there; throws when it is but can't
 * be restored.
 */
async function restoreArchivedMissionSession(
  core: DelegationCore,
  sessionId: string,
  context: MissionMessageRecipientContext | undefined
): Promise<{ restored: boolean; context: typeof context }> {
  const listed = await readDaemonMissionV2Session(core, sessionId);
  if (!listed || listed.archivedAt === null)
    return { restored: false, context };
  // Sync-off backend registration omits placement; the hosting daemon has the agent's tag.
  const checked = context && withListedPlacement(context, listed.entry);
  assertMissionMessageRecipientAllowed(checked, { archived: true });
  try {
    await core.withController((controller) => {
      assertMissionMessageRecipientAllowed(checked, { archived: true });
      return controller.unarchiveSession(sessionId);
    });
  } catch (error) {
    if (
      error instanceof MetaError &&
      error.metadata?.reason ===
        MissionMessageDeliveryFailureReason.AgentMachineRemoved
    ) {
      throw error;
    }
    throw new MetaError(
      `Agent ${sessionId} is archived and couldn't be restored: ${error instanceof Error ? error.message : String(error)}`,
      { sessionId, reason: 'archived_agent_not_restored', cause: error }
    );
  }
  return { restored: true, context: checked };
}

/**
 * Queues a message on another mission session through the daemon of the
 * machine that hosts it; it steers a running recipient or starts its next turn.
 *
 * The message is the only request. The daemon starts the recipient's worker
 * when none is running, and a session load sent first would rerun the
 * recipient's whole load for every message, which on a busy orchestrator
 * takes tens of seconds and stalls the user's own messages to it.
 *
 * The connection to a recipient's machine sits idle between messages, and
 * the relay or the machine can drop it without this process noticing until
 * the first write, which then fails with a closed connection; the machine
 * can also fall off the relay while a request is pending. Either way the
 * message is sent again after a short backoff (a fresh core makes the
 * connection manager dial again instead of handing back the dead
 * connection). Every attempt carries the same request id: the daemon joins a
 * resend to the attempt still in flight, and the recipient's worker drops a
 * message id it already took, so a message that did arrive starts no second
 * turn. A stopped turn ends the delivery before anything is sent, whether
 * the stop lands in a pause or while a dial is under way: a dial can take
 * long and may wake a machine, and a message sent after the user stopped
 * would start or steer another agent's turn behind their back.
 */
export async function deliverMissionMessage({
  recipient,
  text,
  sender,
  signal,
  messageId,
  visibility,
  profileInstructions,
  restoreArchived = false,
  enforcementIdentity,
}: {
  recipient: MissionAgentTarget;
  text: string;
  sender: MessageSender;
  signal?: AbortSignal;
  /**
   * The agent profile's instructions the recipient is still owed, stored
   * ahead of the message so the turn it starts reads them.
   */
  profileInstructions?: ProfileInstructionsMessage;
  /** A stable id the recipient deduplicates a redelivery by. */
  messageId?: string;
  visibility?: MessageVisibility;
  /** Unarchive an archived recipient, which the daemon refuses messages for. */
  restoreArchived?: boolean;
  /** Only SendMessage opts into placement enforcement; automatic reports do not. */
  enforcementIdentity?: MissionV2SessionTagMetadata;
}): Promise<{ restored: boolean }> {
  const minProtocolVersion = MESSAGE_SENDER_KIND_PROTOCOL_VERSION[sender.kind];
  let recipientContext: MissionMessageRecipientContext | undefined =
    enforcementIdentity
      ? { identity: enforcementIdentity, recipient }
      : undefined;
  const target = await getMissionDelegationTarget(recipient.computerId);
  const requestId = generateUUID();
  const profileInstructionsRequestId = generateUUID();
  let restored = false;
  for (let attempt = 1; ; attempt++) {
    const core = new DelegationCore(target);
    try {
      recipientContext = await checkMissionMessageDelivery(
        core,
        recipientContext
      );
      if (signal?.aborted) throw new ToolAbortError();
      const checkedContext = recipientContext;
      const useHeader =
        minProtocolVersion !== undefined &&
        !isProtocolVersionAtLeast(
          await core.withController(async (controller) =>
            Promise.resolve(controller.peerProtocolVersion)
          ),
          minProtocolVersion
        );
      // Connection setup and authentication can hold a send; a stop or a
      // removal that applies by then still refuses it.
      const beforeDispatch = () => {
        if (checkedContext) {
          assertMissionMessageRecipientAllowed(checkedContext);
        }
        return !signal?.aborted;
      };
      if (profileInstructions) {
        await core.addUserMessage({
          sessionId: recipient.sessionId,
          ...profileInstructions,
          requestId: profileInstructionsRequestId,
          beforeDispatch,
        });
      }
      await core.addUserMessage({
        sessionId: recipient.sessionId,
        ...(useHeader
          ? { text: withMessageSenderHeader(sender, text) }
          : { text, sender }),
        requestId,
        ...(messageId !== undefined ? { messageId } : {}),
        ...(visibility ? { visibility } : {}),
        beforeDispatch,
      });
      return { restored };
    } catch (error) {
      if (signal?.aborted) throw new ToolAbortError();
      if (
        restoreArchived &&
        !restored &&
        (error instanceof SessionNotFoundError ||
          (error instanceof JsonRpcRequestError && error.isSessionNotFound))
      ) {
        const restore = await restoreArchivedMissionSession(
          core,
          recipient.sessionId,
          recipientContext
        );
        if (restore.restored) {
          recipientContext = restore.context;
          restored = true;
          continue;
        }
      }
      if (
        !(error instanceof ConnectionClosedError) ||
        !isRetryableCloseCode(error.closeCode) ||
        attempt >= MAX_DELIVERY_DIALS
      ) {
        throw error;
      }
      const delayMs = redialDelayMs(attempt);
      logWarn(
        '[MissionV2] Connection to the recipient machine closed before the message was answered; redialing',
        {
          sessionId: recipient.sessionId,
          computerId: recipient.computerId ?? undefined,
          attempt,
          delay: delayMs,
          code: error.closeCode,
          reason: error.closeReason,
        }
      );
      await pause(delayMs, signal);
      if (signal?.aborted) throw new ToolAbortError();
    }
  }
}

/** Why a failed turn ended, as the notice names it. */
const FAILED_TURN_CAUSES: Partial<Record<AgentTurnCompletionReason, string>> = {
  [AgentTurnCompletionReason.ModelProviderUnavailable]:
    'the model provider was unavailable or timed out',
  [AgentTurnCompletionReason.ModelProviderUnreachable]:
    'the model provider could not be reached',
  [AgentTurnCompletionReason.ModelRateLimited]:
    'the model provider rate limited my requests',
  [AgentTurnCompletionReason.ModelAuthenticationFailed]:
    'the model provider refused my credentials or model access',
  [AgentTurnCompletionReason.ModelUsageExhausted]:
    'model usage limits were reached',
  [AgentTurnCompletionReason.ModelRequestRejected]:
    'the model provider rejected my request',
  [AgentTurnCompletionReason.NoApproverAvailable]:
    'a tool call or question needed an answer and nobody was connected to give it',
  [AgentTurnCompletionReason.HostResourcesExhausted]:
    'my computer ran out of disk space, memory or another host resource',
  [AgentTurnCompletionReason.PromptRejected]:
    'the message I was sent was refused before I started, for being too large for my model or blocked by a hook',
};

const GENERIC_FAILED_TURN_CAUSE = 'of an error';

/**
 * Failed turns in a row per agent session, cleared by any turn that didn't
 * fail. In memory only: a restarted agent process counts from one again.
 */
const failedTurnsInARow = new Map<string, number>();

export function getFailedTurnNotice(
  reason: AgentTurnCompletionReason,
  failedTurns: number,
  { modelRefusal, toTopLevel }: { modelRefusal?: string; toTopLevel: boolean },
  profile: HackbotProfileSource = getSessionService()
): string {
  const cause = FAILED_TURN_CAUSES[reason] ?? GENERIC_FAILED_TURN_CAUSE;
  const retryable = isRetryableTurnFailure(reason);
  return [
    modelRefusal === undefined
      ? `${MISSION_AGENT_TURN_FAILED_NOTICE_LEAD}${cause} (${reason}).`
      : `${MISSION_AGENT_TURN_FAILED_NOTICE_LEAD}my model was refused (${reason}): "${modelRefusal}"`,
    ...(failedTurns > 1
      ? [`That's ${failedTurns} failed turns in a row.`]
      : []),
    "I'm idle until I get a message.",
    retryable === undefined
      ? (getHackbotFailedTurnTail(profile) ??
        'The same message may be refused again, so tell the user.')
      : retryable
        ? toTopLevel
          ? 'This is often temporary: message me with MessageSession to retry.'
          : 'This is often temporary: message me to retry.'
        : (getHackbotFailedTurnTail(profile) ??
          "Retrying won't help until this is fixed, so tell the user."),
  ].join(' ');
}

/**
 * Tells the agent's lead when this agent's turn failed. A workstream agent
 * reports only by calling SendMessage, which a turn whose model calls failed
 * never reaches, so otherwise a failed agent looks just like one that
 * finished. A top-level session's watch note says the turn ended but not why.
 * Takes every turn outcome: only a failure sends, once per turn, and any
 * other outcome ends the run of failures. Delivery is best effort and never
 * fails the turn.
 */
export async function reportMissionAgentTurnOutcome({
  sessionId,
  reason,
  modelRefusal,
}: {
  sessionId: string;
  reason: AgentTurnCompletionReason;
  /** The sentence the agent's own chat shows when the proxy refused its model. */
  modelRefusal?: string;
}): Promise<void> {
  const failed = isFailedTurnCompletionReason(reason);
  if (!failed && !failedTurnsInARow.has(sessionId)) return;
  const sessionService = getSessionService();
  if (sessionService.getCurrentSessionId() !== sessionId) return;
  const identity = sessionService.getMissionV2Identity();
  if (identity?.kind !== MissionV2SessionKind.Agent) return;
  if (!failed) {
    failedTurnsInARow.delete(sessionId);
    return;
  }
  const failedTurns = (failedTurnsInARow.get(sessionId) ?? 0) + 1;
  failedTurnsInARow.set(sessionId, failedTurns);
  const toTopLevel = isTopLevelSessionAgent(
    identity,
    sessionService.getCurrentSessionTags()
  );
  try {
    const target = await resolveMissionAgentTarget({
      identity,
      sessionId: identity.missionId,
    });
    await deliverMissionMessage({
      recipient: target,
      text: getFailedTurnNotice(reason, failedTurns, {
        modelRefusal,
        toTopLevel,
      }),
      sender: getMissionMessageSender(identity, sessionId),
      messageId: `${MISSION_AGENT_TURN_FAILED_MESSAGE_ID_PREFIX}${generateUUID()}`,
    });
    logInfo('[MissionV2] Told the lead that an agent turn failed', {
      missionId: identity.missionId,
      sessionId,
      reason,
    });
  } catch (error) {
    logWarn('[MissionV2] Failed to tell the lead that an agent turn failed', {
      missionId: identity.missionId,
      sessionId,
      reason,
      cause: error,
    });
  }
}
