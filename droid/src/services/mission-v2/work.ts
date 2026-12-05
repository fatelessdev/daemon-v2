import { z } from 'zod';

import { MissionV2SessionKind } from '@factory/common/session';
import { parseRiskLevel } from '@factory/droid-core/tools/utils';
import {
  type AskUserCollectedAnswer,
  ToolConfirmationOutcome,
  ToolConfirmationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { SessionArtifactKind } from '@factory/droid-sdk-core/protocol/session';
import {
  formatUserMessageAttributionHeader,
  MessageContentBlockType,
  MessageRole,
  type FactoryDroidMessage,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { RiskLevel } from '@factory/droid-sdk-core/protocol/tools';
import { logWarn } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { autoRunOutcomeToAutonomyMode } from '@factory/utils';
import { stripSystemReminders } from '@factory/utils/messages';

import {
  answerSessionElicitation,
  getMissionApiErrorMessage,
  listSessionElicitations,
  readOwnedWork,
  setSessionWatch,
} from '@/api/missions';
import { readBackendSessionMessagePage } from '@/api/sessions';
import type { OwnedWorkRow, PendingSessionPrompt } from '@/api/types';
import { getPullRequestArtifacts } from '@/services/droids-view/droidState';
import { PromptAnswerRefusedError } from '@/services/mission-v2/errors';
import { deliverMissionMessage } from '@/services/mission-v2/messages';

import type { SetSessionWatchRequest } from '@factory/common/api/v0/sessions';
import type {
  AnswerPromptInput,
  AnswerPromptResult,
  ListSessionsResult,
  ViewSessionResult,
  MessageSessionResult,
  WatchResult,
} from '@factory/droid-core/tools/definitions';

type WorkItem = ListSessionsResult['items'][number];
type WorkTranscript = Pick<
  ViewSessionResult,
  'messages' | 'olderMessagesCursor' | 'transcriptNote'
>;

/** Transcript messages ViewSession returns when the model does not say. */
const VIEW_SESSION_DEFAULT_MESSAGE_LIMIT = 10;
/** Longest message text ViewSession returns before cutting it short. */
const WORK_MESSAGE_TEXT_MAX_LENGTH = 2_000;
/**
 * Marks an olderMessagesCursor that pages the transcript read from the
 * session's computer, whose cursors mean nothing to Cloud Sync's copy.
 */
const COMPUTER_CURSOR_PREFIX = 'computer:';

/**
 * A listed row as ListSessions and ViewSession report it. A row without attention
 * comes from storage that could not say, so it waits on something unknown,
 * as does one waiting on a kind this client does not know.
 */
export function toWorkItem(row: OwnedWorkRow): WorkItem {
  const pullRequests = [
    ...new Set(
      getPullRequestArtifacts(row.artifacts).map((artifact) => artifact.url)
    ),
  ];
  return {
    sessionId: row.sessionId,
    title: row.title || null,
    status: row.status,
    kind: row.kind,
    workstreamId: row.workstreamId,
    waitingOn:
      row.attention === null ? null : (row.attention?.kind ?? 'unknown'),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(pullRequests.length > 0 && { pullRequests }),
  };
}

/** The records a session worked on other than its pull requests. */
export function toWorkArtifacts(
  row: OwnedWorkRow
): ViewSessionResult['artifacts'] {
  const seen = new Set<string>();
  return (row.artifacts ?? []).flatMap((artifact) => {
    if (
      artifact.kind === SessionArtifactKind.PullRequest ||
      seen.has(artifact.url)
    ) {
      return [];
    }
    seen.add(artifact.url);
    return [
      {
        kind: artifact.kind,
        url: artifact.url,
        ...(artifact.title && { title: artifact.title }),
      },
    ];
  });
}

/**
 * A transcript message as ViewSession returns it, or null for one that says
 * nothing a reader needs: system messages and bare tool results.
 */
function toWorkMessage(
  message: FactoryDroidMessage
): ViewSessionResult['messages'][number] | null {
  if (message.role === MessageRole.System) return null;
  const text = message.content
    .flatMap((block) =>
      block.type === MessageContentBlockType.Text
        ? [stripSystemReminders(block.text)]
        : []
    )
    .filter((part) => part.length > 0)
    .join('\n');
  const toolCalls = message.content.flatMap((block) =>
    block.type === MessageContentBlockType.ToolUse ? [block.name] : []
  );
  if (!text && toolCalls.length === 0) return null;
  const truncated = text.length > WORK_MESSAGE_TEXT_MAX_LENGTH;
  // A peer's report or a shared-session member's message is stored as a
  // user message with its sender apart, so without this it reads as the
  // user's own.
  const from =
    message.role === MessageRole.User
      ? formatUserMessageAttributionHeader(message)
      : undefined;
  return {
    role: message.role,
    ...(from && { from }),
    text: truncated ? `${text.slice(0, WORK_MESSAGE_TEXT_MAX_LENGTH)}…` : text,
    ...(toolCalls.length > 0 && { toolCalls }),
    ...(truncated && { truncated: true as const }),
    createdAt: message.createdAt,
  };
}

function toTranscript(
  page: { messages: FactoryDroidMessage[]; nextCursor: string | null },
  cursorPrefix = ''
): WorkTranscript {
  return {
    messages: page.messages
      .flatMap((message) => toWorkMessage(message) ?? [])
      .reverse(),
    olderMessagesCursor: page.nextCursor
      ? `${cursorPrefix}${page.nextCursor}`
      : null,
  };
}

async function readFromComputer(
  row: OwnedWorkRow,
  computerId: string,
  limit: number,
  cursor: string | undefined,
  signal: AbortSignal | undefined
): Promise<WorkTranscript> {
  // The read connects to the computer, so a stopped read must not start it.
  if (signal?.aborted) throw new ToolAbortError();
  try {
    const page = await readBackendSessionMessagePage({
      sessionId: row.sessionId,
      limit,
      cursor,
      computerId,
      signal,
    });
    return toTranscript(page, COMPUTER_CURSOR_PREFIX);
  } catch (error) {
    if (signal?.aborted) throw new ToolAbortError();
    logWarn("[Tool] ViewSession couldn't read a transcript from its computer", {
      cause: error,
    });
    return {
      messages: [],
      olderMessagesCursor: null,
      transcriptNote: `No transcript of this session is synced, and its computer couldn't be read: ${getMissionApiErrorMessage(error)}`,
    };
  }
}

/**
 * A session's latest transcript messages, oldest first: Cloud Sync's copy,
 * or, when that has none, the copy on the session's own computer.
 */
export async function viewSessionTranscript(
  row: OwnedWorkRow,
  {
    messageLimit = VIEW_SESSION_DEFAULT_MESSAGE_LIMIT,
    cursor,
    signal,
  }: { messageLimit?: number; cursor?: string; signal?: AbortSignal }
): Promise<WorkTranscript> {
  if (cursor?.startsWith(COMPUTER_CURSOR_PREFIX)) {
    if (!row.computerId) {
      return {
        messages: [],
        olderMessagesCursor: null,
        transcriptNote:
          "That cursor reads from the session's computer, and the session no longer has one.",
      };
    }
    return readFromComputer(
      row,
      row.computerId,
      messageLimit,
      cursor.slice(COMPUTER_CURSOR_PREFIX.length),
      signal
    );
  }
  let page: Awaited<ReturnType<typeof readBackendSessionMessagePage>>;
  try {
    page = await readBackendSessionMessagePage({
      sessionId: row.sessionId,
      limit: messageLimit,
      cursor,
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw new ToolAbortError();
    logWarn("[Tool] ViewSession couldn't read a synced transcript", {
      cause: error,
    });
    return {
      messages: [],
      olderMessagesCursor: null,
      transcriptNote: `The transcript couldn't be read: ${getMissionApiErrorMessage(error)}`,
    };
  }
  // Unreadable messages are dropped from a page that still has a cursor, so
  // only a page with neither means nothing is synced.
  if (page.messages.length > 0 || page.nextCursor !== null) {
    return toTranscript(page);
  }
  // A Cloud Sync cursor means nothing on the computer, so only a first page
  // falls back to it.
  if (row.computerId && !cursor) {
    return readFromComputer(
      row,
      row.computerId,
      messageLimit,
      undefined,
      signal
    );
  }
  return {
    messages: [],
    olderMessagesCursor: null,
    ...(!cursor && {
      transcriptNote:
        'No transcript of this session is synced, and no computer is known for it.',
    }),
  };
}

/** Longest tool input JSON a pending permission prompt shows. */
const PENDING_PROMPT_INPUT_MAX_LENGTH = 1_000;

type PendingPrompt = NonNullable<ViewSessionResult['pendingPrompts']>[number];
type PendingToolUse = Extract<
  PendingSessionPrompt,
  { type: 'permission' }
>['toolUses'][number];

/** A tool call's input as JSON, cut short past what a prompt shows. */
function toShownInput(input: unknown): string {
  const json = JSON.stringify(input) ?? '';
  return json.length > PENDING_PROMPT_INPUT_MAX_LENGTH
    ? `${json.slice(0, PENDING_PROMPT_INPUT_MAX_LENGTH)}…`
    : json;
}

/**
 * Answers that set the session's autonomy for the rest of its run: each
 * auto-run tier, and the untiered auto-run answer older prompts offer.
 */
const AUTONOMY_CHANGING_OUTCOMES: ReadonlySet<string> = new Set(
  Object.values(ToolConfirmationOutcome).filter(
    (outcome) =>
      outcome === ToolConfirmationOutcome.ProceedAutoRun ||
      autoRunOutcomeToAutonomyMode(outcome) !== undefined
  )
);

function changesAutonomy(option: string | undefined): boolean {
  return option !== undefined && AUTONOMY_CHANGING_OUTCOMES.has(option);
}

function toPendingPrompt(prompt: PendingSessionPrompt): PendingPrompt {
  if (prompt.type === 'ask-user') {
    return {
      type: 'ask-user',
      requestId: prompt.requestId,
      questions: prompt.questions.map(
        ({
          index,
          question,
          context,
          options,
          optionDescriptions,
          multiSelect,
        }) => ({
          index,
          question,
          ...(context !== undefined && { context }),
          options,
          ...(optionDescriptions !== undefined && { optionDescriptions }),
          ...(multiSelect !== undefined && { multiSelect }),
        })
      ),
    };
  }
  return {
    type: 'permission',
    requestId: prompt.requestId,
    toolCalls: prompt.toolUses.map(({ toolUse }) => ({
      toolName: toolUse.name,
      input: toShownInput(toolUse.input),
    })),
    // AnswerPrompt refuses an answer that changes the session's autonomy.
    options: prompt.options
      .filter(({ value }) => !changesAutonomy(value))
      .map(({ value, label }) => ({ value, label })),
  };
}

/** The confirmation details of a prompt's tool call, read loosely. */
const PromptToolDetailsSchema = z.object({
  type: z.string(),
  fullCommand: z.unknown(),
  impactLevel: z.unknown(),
  calls: z.unknown(),
});
const ScriptCallsSchema = z.array(z.object({ confirmation: z.unknown() }));
const KNOWN_CONFIRMATION_TYPES: ReadonlySet<string> = new Set(
  Object.values(ToolConfirmationType)
);

/**
 * Whether only a person may approve a tool call that asked with these
 * confirmation details: any high-impact call, which covers every shell
 * command a policy asks about at every autonomy level (a deny-list entry, a
 * built-in safeguard or an ask rule) and high-impact Factory and connector
 * tools, a Droid Shield or sandbox override, or details this client can't
 * read.
 */
function needsPersonToApprove(details: unknown): boolean {
  const parsed = PromptToolDetailsSchema.safeParse(details);
  if (!parsed.success) return true;
  const { type, impactLevel, calls } = parsed.data;
  switch (type) {
    // Factory tools such as StartWorkstream or DeleteAutomation ask with
    // Execute details, and connector and MCP tools with McpTool details.
    case ToolConfirmationType.Execute:
    case ToolConfirmationType.McpTool:
      return parseRiskLevel(impactLevel) === RiskLevel.HIGH;
    case ToolConfirmationType.DroidShieldViolation:
    case ToolConfirmationType.SandboxViolation:
      return true;
    case ToolConfirmationType.Script: {
      const scriptCalls = ScriptCallsSchema.safeParse(calls);
      return (
        !scriptCalls.success ||
        scriptCalls.data.some((call) => needsPersonToApprove(call.confirmation))
      );
    }
    default:
      return !KNOWN_CONFIRMATION_TYPES.has(type);
  }
}

function promptNeedsPerson(prompt: PendingSessionPrompt): boolean {
  return (
    prompt.type === 'permission' &&
    prompt.toolUses.some(({ details }) => needsPersonToApprove(details))
  );
}

type PendingQuestion = Extract<
  PendingSessionPrompt,
  { type: 'ask-user' }
>['questions'][number];

/** The question as asked, with its context and what the chosen option means. */
function describeAnsweredQuestion(
  question: PendingQuestion | undefined,
  index: number,
  answer: string
): string {
  if (!question) return `Question ${index}\nAnswer: ${answer}`;
  const optionIndex = question.options.indexOf(answer);
  const meaning =
    optionIndex >= 0 ? question.optionDescriptions?.[optionIndex] : undefined;
  return [
    question.question,
    ...(question.context ? [question.context] : []),
    `Answer: ${answer}${meaning ? ` (${meaning})` : ''}`,
  ].join('\n');
}

/** Whether an answer approves the tool calls a permission prompt asks about. */
function approves(selectedOption: ToolConfirmationOutcome | undefined) {
  return (
    selectedOption !== undefined &&
    selectedOption !== ToolConfirmationOutcome.Cancel
  );
}

/** A permission prompt's tool call as the user approving an answer sees it. */
function describeToolCall({ toolUse, details }: PendingToolUse): string {
  const parsed = PromptToolDetailsSchema.safeParse(details);
  const command =
    parsed.success &&
    parsed.data.type === ToolConfirmationType.Execute &&
    typeof parsed.data.fullCommand === 'string'
      ? parsed.data.fullCommand
      : undefined;
  return `${toolUse.name}: ${command ?? toShownInput(toolUse.input)}`;
}

/**
 * Why acting on a session needs the user to ask for it: they drive it
 * directly, or its driver couldn't be read. Steering their session on their
 * behalf without asking would talk over them. Null when the call may act.
 */
function drivenDirectlyRefusal(
  row: OwnedWorkRow,
  userRequested: boolean | undefined
): MetaError | null {
  if (userRequested === true) return null;
  if (row.drivenDirectly === true) {
    return new MetaError(
      `The user is driving session ${row.sessionId} directly, so it was left alone. Only relay what it says. If the user asked for this exact action, call again with userRequested: true.`,
      { sessionId: row.sessionId, reason: 'work_driven_directly' }
    );
  }
  if (row.drivenDirectly === null) {
    return new MetaError(
      `Couldn't read whether the user is driving session ${row.sessionId} directly, so it was left alone. If the user asked for this exact action, call again with userRequested: true.`,
      { sessionId: row.sessionId, reason: 'work_driven_directly_unknown' }
    );
  }
  return null;
}

/**
 * What the user approves for an AnswerPrompt call: the session's title, or
 * null when it is untitled or unreadable, and below it the prompt as the
 * session's computer lists it, with the tool calls a permission prompt asks
 * about or the questions, and the answer. Null for an answer the call refuses
 * whatever is confirmed here: an approval only a person in that session may
 * give, or one on a session the user drives without asking for it.
 */
export async function describeAnswerPrompt({
  sessionId,
  requestId,
  selectedOption,
  answers,
  userRequested,
}: AnswerPromptInput): Promise<{
  sessionTitle: string | null;
  lines: string[];
} | null> {
  if (changesAutonomy(selectedOption)) return null;
  const lines: string[] = [];
  const [row, listed] = await Promise.allSettled([
    readOwnedWork(sessionId),
    listSessionElicitations(sessionId),
  ]);
  if (
    row.status === 'fulfilled' &&
    drivenDirectlyRefusal(row.value, userRequested)
  ) {
    return null;
  }
  const sessionTitle =
    row.status === 'fulfilled' ? row.value.title || null : null;
  let prompt: PendingSessionPrompt | undefined;
  if (listed.status === 'fulfilled') {
    prompt = listed.value.find(
      (candidate) => candidate.requestId === requestId
    );
    if (!prompt) lines.push('The session has no readable prompt by that id.');
  } else {
    lines.push(
      `The prompt couldn't be read: ${getMissionApiErrorMessage(listed.reason)}`
    );
  }
  if (selectedOption !== undefined) {
    if (prompt?.type === 'permission') {
      if (approves(selectedOption) && promptNeedsPerson(prompt)) return null;
      lines.push(prompt.toolUses.map(describeToolCall).join('\n'));
    }
    const label =
      prompt?.type === 'permission'
        ? prompt.options.find(({ value }) => value === selectedOption)?.label
        : undefined;
    lines.push(
      `Answer: ${label ? `${label} (${selectedOption})` : selectedOption}`
    );
    return { sessionTitle, lines };
  }
  const questions = prompt?.type === 'ask-user' ? prompt.questions : [];
  if (answers === undefined) {
    lines.push(
      ...questions.map(({ question }) => question),
      'Answer: dismiss the questions'
    );
    return { sessionTitle, lines };
  }
  for (const { index, answer } of answers) {
    lines.push(
      describeAnsweredQuestion(
        questions.find((candidate) => candidate.index === index),
        index,
        answer
      )
    );
  }
  return { sessionTitle, lines };
}

/**
 * The prompts a session waits on, read from its computer. Only a session
 * listed as waiting is read: the read loads the session on its computer,
 * which would otherwise wake idle work for nothing.
 */
export async function readPendingPrompts(
  row: OwnedWorkRow
): Promise<Pick<ViewSessionResult, 'pendingPrompts' | 'pendingPromptsNote'>> {
  if (!row.attention) return {};
  try {
    const prompts = await listSessionElicitations(row.sessionId);
    return { pendingPrompts: prompts.map(toPendingPrompt) };
  } catch (error) {
    logWarn("[Tool] ViewSession couldn't read a session's pending prompts", {
      cause: error,
    });
    return {
      pendingPromptsNote: `The session's pending prompts couldn't be read from its computer: ${getMissionApiErrorMessage(error)}`,
    };
  }
}

function assertMayActOn(row: OwnedWorkRow, userRequested: boolean | undefined) {
  const refusal = drivenDirectlyRefusal(row, userRequested);
  if (refusal) throw refusal;
}

/** The computer an owned session runs on, which acting on it goes through. */
function requireWorkComputer(row: OwnedWorkRow): string {
  if (!row.computerId) {
    throw new MetaError(
      `Session ${row.sessionId} has no known computer, so it can't be reached.`,
      { sessionId: row.sessionId, reason: 'work_computer_unknown' }
    );
  }
  return row.computerId;
}

/**
 * Reads one of the user's sessions, the ownership check every action on it
 * makes first, ending as a stopped turn when the read is cut off by one.
 */
async function readOwnedWorkUnlessAborted(
  sessionId: string,
  signal: AbortSignal | undefined
): Promise<OwnedWorkRow> {
  try {
    return await readOwnedWork(sessionId, { signal });
  } catch (error) {
    if (signal?.aborted) throw new ToolAbortError();
    throw error;
  }
}

/**
 * Queues a message on one of the user's sessions, signed by their top-level
 * session. Reading the session first is the ownership check and names the
 * computer the message goes to.
 */
export async function messageSession({
  topLevelSessionId,
  sessionId,
  message,
  userRequested,
  signal,
}: {
  topLevelSessionId: string;
  sessionId: string;
  message: string;
  userRequested?: boolean;
  signal: AbortSignal | undefined;
}): Promise<MessageSessionResult> {
  const row = await readOwnedWorkUnlessAborted(sessionId, signal);
  assertMayActOn(row, userRequested);
  await deliverMissionMessage({
    recipient: {
      sessionId: row.sessionId,
      computerId: requireWorkComputer(row),
    },
    text: message,
    sender: {
      kind: MissionV2SessionKind.TopLevel,
      sessionId: topLevelSessionId,
    },
    signal,
  });
  return {
    sessionId: row.sessionId,
    message:
      'Message queued; it steers the session if it is running or starts its next turn.',
  };
}

/**
 * Answers a prompt one of the user's sessions waits on. The backend checks
 * the answer against the prompt and reaches the session's computer.
 */
export async function answerWorkPrompt({
  sessionId,
  requestId,
  selectedOption,
  answers,
  signal,
  userRequested,
}: AnswerPromptInput & {
  signal: AbortSignal | undefined;
}): Promise<AnswerPromptResult> {
  const row = await readOwnedWorkUnlessAborted(sessionId, signal);
  // A stopped turn must not approve another session's tool call.
  if (signal?.aborted) throw new ToolAbortError();
  assertMayActOn(row, userRequested);
  if (changesAutonomy(selectedOption)) {
    throw PromptAnswerRefusedError.changesAutonomy(row);
  }
  let answered: AskUserCollectedAnswer[] = [];
  if (approves(selectedOption) || answers !== undefined) {
    // Read again rather than trusted from ViewSession, which may be stale.
    const prompt = (await listSessionElicitations(row.sessionId)).find(
      (candidate) => candidate.requestId === requestId
    );
    if (!prompt) throw PromptAnswerRefusedError.unreadable(row.sessionId);
    if (approves(selectedOption) && promptNeedsPerson(prompt)) {
      throw PromptAnswerRefusedError.needsPerson(row);
    }
    if (answers !== undefined) {
      // The session reads each answer under the question sent with it, so
      // that is the question as asked, which the user saw when approving.
      const asked = new Map(
        (prompt.type === 'ask-user' ? prompt.questions : []).map(
          ({ index, question }) => [index, question]
        )
      );
      const unknown = answers.filter(({ index }) => !asked.has(index));
      if (unknown.length > 0) {
        throw PromptAnswerRefusedError.unknownQuestions(
          row.sessionId,
          unknown.map(({ index }) => index)
        );
      }
      answered = answers.flatMap(({ index, answer }) => {
        const question = asked.get(index);
        return question === undefined ? [] : [{ index, question, answer }];
      });
    }
    if (signal?.aborted) throw new ToolAbortError();
  }
  await answerSessionElicitation(
    row.sessionId,
    requestId,
    selectedOption !== undefined
      ? { selectedOption }
      : answers !== undefined
        ? { answers: answered }
        : { cancelled: true as const }
  );
  return {
    sessionId: row.sessionId,
    requestId,
    message:
      selectedOption !== undefined
        ? `Answered the permission prompt with ${selectedOption}.`
        : answers !== undefined
          ? 'Answered the questions.'
          : 'Dismissed the questions.',
  };
}

/**
 * Adds one of the user's sessions to, or removes it from, the top-level
 * session's watch list. Prem's watch route decides whose sessions may be
 * watched; reading the session first only turns a mistyped id into not
 * found and gives the id as the server holds it. Removing a watch reads
 * nothing, so a session that is gone can still be dropped.
 */
export async function setWorkWatch({
  topLevelSessionId,
  sessionId,
  watching,
  signal,
}: SetSessionWatchRequest & {
  signal: AbortSignal | undefined;
}): Promise<WatchResult> {
  const id = watching
    ? (await readOwnedWorkUnlessAborted(sessionId, signal)).sessionId
    : // Prem holds only lowercase UUID session ids, so this is the stored form.
      sessionId.toLowerCase();
  // A stopped turn must not change the watch list.
  if (signal?.aborted) throw new ToolAbortError();
  let changed: boolean;
  try {
    changed = await setSessionWatch(
      { topLevelSessionId, sessionId: id, watching },
      { signal }
    );
  } catch (error) {
    if (signal?.aborted) throw new ToolAbortError();
    throw error;
  }
  return {
    sessionId: id,
    changed,
    message: watching
      ? changed
        ? 'Watching it: you get a note when it finishes a turn or waits on a prompt.'
        : 'Already watching it.'
      : changed
        ? 'Stopped watching it.'
        : 'It was not being watched.',
  };
}
