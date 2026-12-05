import { scrubSecrets } from '../secretScrubber';
import {
  AMBIENT_MESSAGE_CHAR_LIMIT,
  AMBIENT_PROACTIVE_ANSWERABLE_ID,
  AMBIENT_PROACTIVE_PROMPT,
  AMBIENT_PROACTIVE_QUESTION_ID,
  AMBIENT_PROACTIVE_REACH_LIMIT,
  AMBIENT_PROACTIVE_REACH_NAME_CHAR_LIMIT,
  AMBIENT_PROMPT,
  AMBIENT_QUESTION_ID,
  WORKSTREAM_KIND_QUESTION_ID,
  WORKSTREAM_NEWEST_EDGE_CHARS,
  WORKSTREAM_PROMPT,
  WORKSTREAM_WAKE_QUESTION_ID,
} from './constants';
import { WorkstreamMessageKind, WorkstreamSpeaker } from './enums';

import type {
  AmbientAlias,
  AmbientDecisionInput,
  AmbientMessage,
  AmbientModelRequest,
  AmbientParticipant,
  AmbientReach,
  WorkstreamAnswers,
  WorkstreamDecisionInput,
  AmbientProactiveDecisionInput,
} from './types';
import type {
  DecisionModelEvaluateResponse,
  DecisionModelId,
} from '@factory/common/api/decision-models';

/**
 * Labels each participant `kind:N` in order of first appearance; the one
 * without an id is the assistant the model decides for.
 */
function createLabeler(
  assistant: string
): (participant: { kind: string; id?: string }) => string {
  const labels = new Map<string, string>();
  const counts = new Map<string, number>();
  return (participant) => {
    if (participant.id === undefined) return assistant;
    const key = `${participant.kind}:${participant.id}`;
    const existing = labels.get(key);
    if (existing) return existing;
    const count = (counts.get(participant.kind) ?? 0) + 1;
    counts.set(participant.kind, count);
    const label = `${participant.kind}:${count}`;
    labels.set(key, label);
    return label;
  };
}

function aliasSource(text: string): string {
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Unicode word edges only where the alias starts or ends with a letter or
  // digit, so `José` skips `Joséphine` while a `<@U1>` token still matches
  // between punctuation. `\b` would treat `é` as a non-word character.
  const before = /^[\p{L}\p{N}_]/u.test(text) ? '(?<![\\p{L}\\p{N}_])' : '';
  const after = /[\p{L}\p{N}_]$/u.test(text) ? '(?![\\p{L}\\p{N}_])' : '';
  return `${before}${escaped}${after}`;
}

function createTextRenderer(
  aliases: readonly AmbientAlias[],
  label: (participant: AmbientParticipant) => string
): (text: string) => string {
  const byText = new Map<string, AmbientAlias>();
  for (const alias of aliases) {
    const key = alias.text.toLowerCase();
    if (alias.text.trim() && !byText.has(key)) byText.set(key, alias);
  }
  const pattern =
    byText.size > 0
      ? new RegExp(
          [...byText.values()]
            .map((alias) => alias.text)
            .sort((a, b) => b.length - a.length)
            .map(aliasSource)
            .join('|'),
          'giu'
        )
      : undefined;
  return (text) => {
    const scrubbed = scrubSecrets(text);
    const labelled = pattern
      ? scrubbed.replace(pattern, (match) => {
          const alias = byText.get(match.toLowerCase());
          if (!alias) return match;
          const name = label(alias.participant);
          return alias.mention ? `@${name}` : name;
        })
      : scrubbed;
    return labelled;
  };
}

const EDGE_MARKER = '\n[…]\n';

/** Both ends of a long message, since a question often comes after a long report. */
function keepEdges(text: string, edge: number): string {
  if (text.length <= edge * 2) return text;
  return `${text.slice(0, edge)}${EDGE_MARKER}${text.slice(-edge)}`;
}

function keepHead(text: string): string {
  return text.slice(0, AMBIENT_MESSAGE_CHAR_LIMIT);
}

/** Both ends of the newest message within the per-message cap. */
function keepEdgesWithinLimit(text: string): string {
  return keepEdges(
    text,
    Math.floor((AMBIENT_MESSAGE_CHAR_LIMIT - EDGE_MARKER.length) / 2)
  );
}

/**
 * The last `contextMessages` earlier messages and the newest one, with
 * participant names and ids replaced by labels and secrets masked.
 */
function renderConversation(
  input: Pick<AmbientDecisionInput, 'aliases' | 'history' | 'message'>,
  contextMessages: number,
  fitNewest: (text: string) => string = keepHead
) {
  const label = createLabeler('Droid');
  const render = createTextRenderer(input.aliases ?? [], label);
  // Label in conversation order so person:1 is the earliest participant.
  const entry = (message: AmbientMessage, fit = keepHead) => {
    const from = label(message.sender);
    return { from, text: fit(render(message.text)) };
  };
  // `slice(-0)` would keep the whole history.
  const thread =
    contextMessages > 0
      ? input.history.slice(-contextMessages).map((message) => entry(message))
      : [];
  return { thread, newest: entry(input.message, fitNewest) };
}

/** The decision-model request asking whether the newest message is for Droid. */
export function buildAmbientModelRequest({
  input,
  model,
  contextMessages,
}: {
  input: AmbientDecisionInput;
  model: DecisionModelId;
  contextMessages: number;
}): AmbientModelRequest {
  const { thread, newest } = renderConversation(input, contextMessages);
  return {
    model,
    state: {
      assistant: AMBIENT_PROMPT.assistant,
      evidence: AMBIENT_PROMPT.evidence,
      surface: input.surface,
      droidBusy: input.droidBusy,
      thread,
      newest,
    },
    questions: { [AMBIENT_QUESTION_ID]: AMBIENT_PROMPT.question },
  };
}

function readProbability(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
    ? value
    : undefined;
}

/** Distinct, single-line names, each and the list capped. */
function capReachNames(names: readonly string[]): string[] {
  const kept = new Map<string, string>();
  for (const name of names) {
    const clean = name
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, AMBIENT_PROACTIVE_REACH_NAME_CHAR_LIMIT);
    const key = clean.toLowerCase();
    if (clean && !kept.has(key)) kept.set(key, clean);
  }
  return [...kept.values()].slice(0, AMBIENT_PROACTIVE_REACH_LIMIT);
}

/** The names a proactive request lists, after the caps. */
export function capAmbientReach(reach: AmbientReach): AmbientReach {
  return {
    tools: capReachNames(reach.tools),
    repos: capReachNames(reach.repos),
  };
}

/** `droidCanReach` as the model reads it, such as `tools: Linear, Sentry; repos: factory-mono`. */
function renderAmbientReach({ tools, repos }: AmbientReach): string {
  const list = (names: readonly string[]) =>
    names.length > 0 ? names.join(', ') : 'none';
  return `tools: ${list(tools)}; repos: ${list(repos)}`;
}

/**
 * The decision-model request asking whether a top-level message is an open
 * question Droid can answer, with earlier channel messages as context. With
 * a known `reach`, the second question is judged against its names.
 */
export function buildAmbientProactiveModelRequest({
  input,
  model,
  contextMessages,
}: {
  input: AmbientProactiveDecisionInput;
  model: DecisionModelId;
  contextMessages: number;
}): AmbientModelRequest {
  const { thread, newest } = renderConversation(
    input,
    contextMessages,
    keepEdgesWithinLimit
  );
  const reach = input.reach && capAmbientReach(input.reach);
  return {
    model,
    state: {
      assistant: AMBIENT_PROACTIVE_PROMPT.assistant,
      evidence: AMBIENT_PROACTIVE_PROMPT.evidence,
      surface: input.surface,
      ...(reach ? { droidCanReach: renderAmbientReach(reach) } : {}),
      channel: thread,
      newest,
    },
    questions: reach
      ? {
          ...AMBIENT_PROACTIVE_PROMPT.questions,
          [AMBIENT_PROACTIVE_ANSWERABLE_ID]:
            AMBIENT_PROACTIVE_PROMPT.reachQuestion,
        }
      : AMBIENT_PROACTIVE_PROMPT.questions,
  };
}

function readNoul(
  response: DecisionModelEvaluateResponse,
  questionId: string
): number | undefined {
  const answer = response.answers[questionId];
  return answer?.type === 'noul' ? readProbability(answer.noul) : undefined;
}

/** The model's confidence that the message is for Droid, or undefined when the answer is malformed. */
export function readAmbientConfidence(
  response: DecisionModelEvaluateResponse
): number | undefined {
  return readNoul(response, AMBIENT_QUESTION_ID);
}

const WORKSTREAM_MESSAGE_KINDS: ReadonlySet<string> = new Set(
  Object.values(WorkstreamMessageKind)
);

function isWorkstreamMessageKind(
  value: string
): value is WorkstreamMessageKind {
  return WORKSTREAM_MESSAGE_KINDS.has(value);
}

/**
 * The decision-model request asking whether an agent's message needs the
 * orchestrator now, and what it reports. Only the last `contextMessages`
 * earlier messages are sent; sessions are replaced with labels and secrets
 * are masked.
 */
export function buildWorkstreamModelRequest({
  input,
  model,
  contextMessages,
}: {
  input: WorkstreamDecisionInput;
  model: DecisionModelId;
  contextMessages: number;
}): AmbientModelRequest {
  const label = createLabeler('Orchestrator');
  const { state } = input;
  const thread = input.history.slice(-contextMessages).map((message) => ({
    from: label(message.sender),
    text: scrubSecrets(message.text).slice(0, AMBIENT_MESSAGE_CHAR_LIMIT),
  }));
  const newest = {
    from: label({
      kind: WorkstreamSpeaker.Agent,
      id: state.message.senderSessionId,
    }),
    text: keepEdges(
      scrubSecrets(state.message.text),
      WORKSTREAM_NEWEST_EDGE_CHARS
    ),
  };
  return {
    model,
    state: {
      assistant: WORKSTREAM_PROMPT.assistant,
      evidence: WORKSTREAM_PROMPT.evidence,
      thread,
      newest,
      ...(input.lastToSender === undefined
        ? {}
        : {
            lastToSender: scrubSecrets(input.lastToSender).slice(
              0,
              AMBIENT_MESSAGE_CHAR_LIMIT
            ),
          }),
      agentsWorking: state.otherAgentsWorking ?? 0,
      deferredSoFar: state.deferred.length,
    },
    questions: WORKSTREAM_PROMPT.questions,
  };
}

/**
 * The model's answers, or undefined when either is missing or malformed:
 * without the kind, a finished result could be deferred.
 */
export function readWorkstreamAnswers(
  response: DecisionModelEvaluateResponse
): WorkstreamAnswers | undefined {
  const wake = readNoul(response, WORKSTREAM_WAKE_QUESTION_ID);
  const answer = response.answers[WORKSTREAM_KIND_QUESTION_ID];
  if (wake === undefined || answer?.type !== 'choice') return undefined;
  return {
    wake,
    kind: isWorkstreamMessageKind(answer.choice) ? answer.choice : undefined,
    done: readProbability(answer.probabilities[WorkstreamMessageKind.Done]),
  };
}

/**
 * The model's confidence that the message is an open question and that Droid
 * can answer it, or undefined when either answer is malformed.
 */
export function readAmbientProactiveConfidence(
  response: DecisionModelEvaluateResponse
): { question: number; answer: number } | undefined {
  const question = readNoul(response, AMBIENT_PROACTIVE_QUESTION_ID);
  const answer = readNoul(response, AMBIENT_PROACTIVE_ANSWERABLE_ID);
  return question === undefined || answer === undefined
    ? undefined
    : { question, answer };
}
