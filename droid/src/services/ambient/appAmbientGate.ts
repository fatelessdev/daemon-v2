import {
  AmbientMode,
  AmbientSurface,
  MULTIPLAYER_AMBIENT_MODE,
} from '@factory/common/feature-flags';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import {
  DROID_MENTION_USER_ID,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logWarn } from '@factory/logging';
import { readDynamicConfig } from '@factory/runtime/feature-flags';
import {
  AmbientParticipantKind,
  AmbientVerdict,
  decideAmbient,
  mentionsDroid,
  parseAmbientSendMessageId,
  recordAmbientDecision,
  type AmbientAlias,
  type AmbientDecision,
  type AmbientMessage,
  type AmbientModelCall,
  type AmbientParticipant,
  type MultiplayerAmbientModeConfig,
} from '@factory/utils/ambient';
import {
  getMissionV2SessionTagMetadata,
  isAmbientModeOffForSession,
  isMissionV2ToolMessagingOn,
} from '@factory/utils/session';

import { SESSION_OWNER_ID } from '@/services/ambient/constants';
import type {
  AppAmbientGateParams,
  AppAmbientGateResult,
  AppAmbientMessageParams,
} from '@/services/ambient/types';
import {
  evaluateDecisionModel,
  isDecisionModelAllowedByOrgPolicy,
} from '@/tools/executors/client/decision-model-cli';

import type {
  FactoryDroidMessage,
  MessageAuthor,
} from '@factory/droid-sdk-core/protocol/sessionV2';

const APP_MESSAGE_SOURCES: ReadonlySet<SessionOrigin> = new Set([
  SessionOrigin.Web,
  SessionOrigin.Desktop,
]);

/**
 * Whether ambient mode may hold a message: one a person typed in the desktop
 * or web app as a new prompt. Messages from other mission sessions,
 * automations, crons, chat apps, the SDK, and the CLI, hidden or state-only
 * messages, slash commands, and Send's own request always run as before.
 */
export function isAppAmbientCandidate(
  params: AppAmbientMessageParams
): boolean {
  const text = params.text.trim();
  return Boolean(
    text &&
    !text.startsWith('/') &&
    !params.skipAgentLoop &&
    params.sender === undefined &&
    params.author?.source === undefined &&
    (params.role === undefined || params.role === MessageRole.User) &&
    (params.visibility === undefined ||
      params.visibility === MessageVisibility.Both) &&
    params.userMessageSource !== undefined &&
    APP_MESSAGE_SOURCES.has(params.userMessageSource) &&
    (params.messageId === undefined ||
      parseAmbientSendMessageId(params.messageId) === undefined)
  );
}

/** The person who typed a stored or incoming app message; undefined for anything else. */
function humanId(message: {
  role?: string;
  visibility?: MessageVisibility;
  userMessageSource?: SessionOrigin;
  sender?: unknown;
  author?: MessageAuthor;
}): string | undefined {
  if (message.role !== undefined && message.role !== MessageRole.User) {
    return undefined;
  }
  if (message.sender !== undefined) return undefined;
  if (
    message.visibility !== undefined &&
    message.visibility !== MessageVisibility.Both
  ) {
    return undefined;
  }
  if (message.author) return message.author.userId;
  // An author-less message is the account's own typing only when a client
  // submitted it. Automation deliveries (a shared session's scheduled runs)
  // and SDK messages carry no source and are not a person.
  return message.userMessageSource !== undefined &&
    (APP_MESSAGE_SOURCES.has(message.userMessageSource) ||
      message.userMessageSource === SessionOrigin.CliTui)
    ? SESSION_OWNER_ID
    : undefined;
}

export function messageText(message: FactoryDroidMessage): string {
  return message.content
    .flatMap((block) =>
      block.type === MessageContentBlockType.Text ? [block.text] : []
    )
    .join('\n')
    .trim();
}

function participantOf(
  message: FactoryDroidMessage
): AmbientParticipant | undefined {
  if (message.role === MessageRole.Assistant) {
    return { kind: AmbientParticipantKind.Droid };
  }
  if (message.role !== MessageRole.User) return undefined;
  if (message.visibility === MessageVisibility.LLMOnly) return undefined;
  if (message.visibility === MessageVisibility.UserOnly) return undefined;
  if (message.sender) {
    return {
      kind: AmbientParticipantKind.Bot,
      id:
        'sessionId' in message.sender
          ? message.sender.sessionId
          : message.sender.kind,
    };
  }
  const id = humanId(message);
  return id === undefined
    ? undefined
    : { kind: AmbientParticipantKind.Person, id };
}

/**
 * The distinct people who have typed in the conversation, the incoming
 * message's author included. Two or more make the session multiplayer.
 */
export function countAppAmbientHumans(
  history: readonly FactoryDroidMessage[],
  incoming: AppAmbientMessageParams
): number {
  const people = new Set<string>();
  for (const message of history) {
    const id = humanId(message);
    if (id !== undefined) people.add(id);
  }
  const incomingId = humanId(incoming);
  if (incomingId !== undefined) people.add(incomingId);
  return people.size;
}

function toAmbientHistory(history: readonly FactoryDroidMessage[]): {
  messages: AmbientMessage[];
  authors: MessageAuthor[];
} {
  const messages: AmbientMessage[] = [];
  const authors: MessageAuthor[] = [];
  for (const message of history) {
    const sender = participantOf(message);
    if (!sender) continue;
    const text = messageText(message);
    if (!text) continue;
    messages.push({ sender, text });
    if (message.author) authors.push(message.author);
  }
  return { messages, authors };
}

/** Display names, so the model sees `person:N` instead of who someone is. */
function authorAliases(authors: readonly MessageAuthor[]): AmbientAlias[] {
  const aliases: AmbientAlias[] = [];
  for (const author of authors) {
    const name = author.name?.trim();
    if (!name) continue;
    const participant: AmbientParticipant = {
      kind: AmbientParticipantKind.Person,
      id: author.userId,
    };
    aliases.push(
      { text: `@${name}`, participant, mention: true },
      { text: name, participant, mention: false }
    );
  }
  return aliases;
}

/** The org's `multiplayer_ambient_mode` config as the backend served it; undefined when missing or invalid. */
export function readAppAmbientConfig():
  | MultiplayerAmbientModeConfig
  | undefined {
  return readDynamicConfig(MULTIPLAYER_AMBIENT_MODE);
}

/**
 * Asks the decision model through the Factory decision API, which enforces
 * the model's regions and the usage allowance and bills the session's
 * account for the call.
 */
export function createAppAmbientModelCall(
  sessionId: string | undefined
): AmbientModelCall {
  return async (request, signal) => {
    // A model the org's policy excludes is unavailable, as on the server.
    if (!isDecisionModelAllowedByOrgPolicy()) {
      return { unavailable: true };
    }
    return {
      response: await evaluateDecisionModel(request, {
        ...(sessionId ? { sessionId } : {}),
        signal,
      }),
    };
  };
}

const RUN: AppAmbientGateResult = {
  hold: false,
  settled: Promise.resolve(undefined),
};

/**
 * Ambient mode for app sessions. Decides only for a candidate message in a
 * conversation at least two people have typed in, while the `app` surface
 * is not off, the session's creator has not turned ambient mode off for
 * it, and it is not an orchestrator that posts in threads. In shadow mode
 * the decision runs in the background and the message always runs; when on,
 * a `silent` verdict holds it. Never throws, and anything that stops the
 * decision runs the message.
 */
export async function evaluateAppAmbientGate(
  params: AppAmbientGateParams
): Promise<AppAmbientGateResult> {
  const { message, history, config } = params;
  const mode = config?.surfaces[AmbientSurface.App].mode ?? AmbientMode.Off;
  if (
    mode === AmbientMode.Off ||
    isAmbientModeOffForSession(params.sessionTags) ||
    // A held message's row and its Send request are made for one flat chat:
    // among threads, Send's request would start a thread of its own.
    isMissionV2ToolMessagingOn(
      getMissionV2SessionTagMetadata(params.sessionTags)
    ) ||
    !isAppAmbientCandidate(message)
  ) {
    return RUN;
  }
  const humans = countAppAmbientHumans(history, message);
  if (humans < 2) return RUN;

  const hasDroidMention =
    message.mentions?.some(({ userId }) => userId === DROID_MENTION_USER_ID) ??
    false;
  const startedAt = performance.now();
  const decide = async (): Promise<AmbientDecision | undefined> => {
    try {
      const { messages, authors } = toAmbientHistory(history);
      const decision = await decideAmbient(
        {
          surface: AmbientSurface.App,
          config,
          message: {
            sender: {
              kind: AmbientParticipantKind.Person,
              id: humanId(message) ?? SESSION_OWNER_ID,
            },
            text: message.text,
          },
          mentionsDroid: hasDroidMention || mentionsDroid(message.text),
          // The session is the conversation with Droid, so it is always in
          // it and never goes idle the way a chat thread does.
          thread: {
            droidInThread: true,
            lastActivityAt: params.now ?? Date.now(),
          },
          droidBusy: params.droidBusy,
          history: messages,
          aliases: authorAliases(
            message.author ? [...authors, message.author] : authors
          ),
          currentBehavior: AmbientVerdict.Respond,
          ...(params.now === undefined ? {} : { now: params.now }),
        },
        params.callModel
      );
      recordAmbientDecision({
        surface: AmbientSurface.App,
        config,
        decision,
        durationMs: Math.round(performance.now() - startedAt),
        metadata: {
          ...(params.sessionId ? { sessionId: params.sessionId } : {}),
          role: params.sessionKind,
          count: humans,
        },
      });
      return decision;
    } catch (error) {
      logWarn('[Ambient] App decision failed', {
        sessionId: params.sessionId,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return undefined;
    }
  };

  if (mode === AmbientMode.Shadow) {
    return { hold: false, settled: decide() };
  }
  const decision = await decide();
  return {
    hold: decision?.verdict === AmbientVerdict.Silent,
    settled: Promise.resolve(decision),
  };
}
