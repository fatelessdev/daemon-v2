import { AmbientMode, AmbientSurface } from '@factory/common/feature-flags';
import {
  MissionV2SessionKind,
  WORKSTREAM_WAKE_DEADLINE_MESSAGE_ID_PREFIX,
} from '@factory/common/session';
import {
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { TOOL_LLM_ID_SEND_MESSAGE } from '@factory/droid-sdk-core/protocol/tools';
import { logWarn } from '@factory/logging';
import {
  AmbientVerdict,
  decideWorkstreamWake,
  getWorkstreamDeferralDeadline,
  recordAmbientDecision,
  WorkstreamSpeaker,
  type WorkstreamAgentMessage,
  type WorkstreamDeferredMessage,
  type WorkstreamThreadMessage,
} from '@factory/utils/ambient';
import { withTimeout } from '@factory/utils/function/timeout';
import { matchMissionSessionIds } from '@factory/utils/mission';
import { isByokOnlyPolicy } from '@factory/utils/models/policy';
import { isAmbientModeOffForSession } from '@factory/utils/session';

import { listOwnedWork } from '@/api/missions';
import {
  createAppAmbientModelCall,
  messageText,
  readAppAmbientConfig,
} from '@/services/ambient/appAmbientGate';
import { SESSION_OWNER_ID } from '@/services/ambient/constants';
import type {
  WorkstreamAgentSentParams,
  WorkstreamWakeCandidate,
  WorkstreamWakeGateDeps,
  WorkstreamWakeMessageParams,
} from '@/services/ambient/types';
import { listMissionAgentTargets } from '@/services/mission-v2/agents';
import {
  MISSION_AGENT_TURN_FAILED_MESSAGE_ID_PREFIX,
  MISSION_AGENT_TURN_FAILED_NOTICE_LEAD,
} from '@/services/mission-v2/constants';
import { isListedMissionAgentActive } from '@/services/mission-v2/roster';
import { getPromptCacheExpiresAt } from '@/services/promptCacheLifetime';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { isTrustedReminderMessage } from '@/utils/systemReminderUtils';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * Whether the wake gate may defer a message to an orchestrator: a message
 * another agent sent with SendMessage, its turn-failure notice included.
 * The orchestrator's own work, people's messages and hidden messages always
 * run as before.
 */
export function isWorkstreamWakeCandidate<
  Params extends WorkstreamWakeMessageParams,
>(params: Params): params is Params & WorkstreamAgentSentParams {
  return Boolean(
    params.text.trim() &&
    !params.skipAgentLoop &&
    params.sender?.kind === MissionV2SessionKind.Agent &&
    (params.role === undefined || params.role === MessageRole.User) &&
    (params.visibility === undefined ||
      params.visibility === MessageVisibility.Both)
  );
}

/**
 * Whether an agent's message is its turn-failure notice. Matching the text
 * can only wake the orchestrator, so trusting it is safe.
 */
export function isAgentTurnFailedNotice({
  messageId,
  text,
}: {
  messageId: string;
  text: string;
}): boolean {
  return (
    messageId.startsWith(MISSION_AGENT_TURN_FAILED_MESSAGE_ID_PREFIX) ||
    text.startsWith(MISSION_AGENT_TURN_FAILED_NOTICE_LEAD)
  );
}

/** How long a top-level session waits to read its watch list before a held notice runs a turn instead. */
const TOP_LEVEL_WATCH_LOOKUP_TIMEOUT_MS = 5_000;

/** Pages of the watch list read before a held notice runs a turn instead. */
const TOP_LEVEL_WATCH_LOOKUP_MAX_PAGES = 10;

/**
 * Whether `sessionId` is on top-level session `topLevelSessionId`'s watch
 * list. Only a watched agent's note wakes the top-level session, so anything
 * short of finding it, a failed or slow read included, answers false.
 */
export async function isWatchedByTopLevelSession({
  topLevelSessionId,
  sessionId,
}: {
  topLevelSessionId: string;
  sessionId: string;
}): Promise<boolean> {
  const find = async () => {
    let cursor: string | undefined;
    for (let page = 0; page < TOP_LEVEL_WATCH_LOOKUP_MAX_PAGES; page++) {
      const { rows, nextCursor } = await listOwnedWork({
        cursor,
        watchedBy: topLevelSessionId,
      });
      if (rows.some((row) => row.sessionId === sessionId)) return true;
      if (!nextCursor) return false;
      cursor = nextCursor;
    }
    return false;
  };
  try {
    return await withTimeout(find(), TOP_LEVEL_WATCH_LOOKUP_TIMEOUT_MS);
  } catch (error) {
    logWarn("[Ambient] Couldn't read the top-level session's watch list", {
      cause: error,
    });
    return false;
  }
}

/**
 * Whether a message to a session of `kind` is its agent's turn-failure
 * notice that a top-level session may store without a turn, when it watches
 * that agent: the agent's watch note then wakes it when that turn ends, and
 * the turn reads the stored notice, with the failure reason the note lacks.
 */
export function isHeldTopLevelAgentNotice<
  Params extends WorkstreamWakeMessageParams & { messageId: string },
>(
  params: Params,
  kind: MissionV2SessionKind | undefined
): params is Params & WorkstreamAgentSentParams {
  return (
    kind === MissionV2SessionKind.TopLevel &&
    isWorkstreamWakeCandidate(params) &&
    isAgentTurnFailedNotice(params)
  );
}

export function getWorkstreamWakeDeadlineMessageId(
  oldestMessageId: string
): string {
  return `${WORKSTREAM_WAKE_DEADLINE_MESSAGE_ID_PREFIX}${oldestMessageId}`;
}

function isShownToBoth(message: FactoryDroidMessage): boolean {
  return (
    message.visibility === undefined ||
    message.visibility === MessageVisibility.Both
  );
}

/** Messages after the orchestrator's latest reply: no request has read them yet. */
function afterLastReply(
  history: readonly FactoryDroidMessage[]
): readonly FactoryDroidMessage[] {
  const last = history.findLastIndex(
    (message) => message.role === MessageRole.Assistant
  );
  return history.slice(last + 1);
}

export function findUnreadMessageIds(
  history: readonly FactoryDroidMessage[]
): ReadonlySet<string> {
  return new Set(afterLastReply(history).map((message) => message.id));
}

/** The orchestrator's conversation as the decision model reads it. */
export function toWorkstreamHistory(
  history: readonly FactoryDroidMessage[]
): WorkstreamThreadMessage[] {
  return history.flatMap((message): WorkstreamThreadMessage[] => {
    const text = messageText(message);
    if (!text || isTrustedReminderMessage(message)) return [];
    if (message.role === MessageRole.Assistant) {
      return [{ sender: { kind: WorkstreamSpeaker.Orchestrator }, text }];
    }
    if (message.role !== MessageRole.User || !isShownToBoth(message)) {
      return [];
    }
    if (message.sender?.kind === MissionV2SessionKind.Agent) {
      return [
        {
          sender: {
            kind: WorkstreamSpeaker.Agent,
            id: message.sender.sessionId,
          },
          text,
        },
      ];
    }
    if (message.sender) return [];
    return [
      {
        sender: {
          kind: WorkstreamSpeaker.Person,
          id: message.author?.userId ?? SESSION_OWNER_ID,
        },
        text,
      },
    ];
  });
}

/**
 * What the orchestrator last told the agent with a SendMessage call of its
 * own that succeeded. SendMessage also takes a recipient's id prefix or a
 * one-edit typo of it when that names only one session, so a call counts
 * only when it names no other agent seen in the history.
 */
export function findLastMessageToAgent(
  history: readonly FactoryDroidMessage[],
  agentSessionId: string
): string | undefined {
  const failed = new Set<string>();
  const agents = new Set([agentSessionId]);
  for (const message of history) {
    if (message.sender?.kind === MissionV2SessionKind.Agent) {
      agents.add(message.sender.sessionId);
    }
    for (const block of message.content) {
      if (block.type === MessageContentBlockType.ToolResult && block.isError) {
        failed.add(block.toolUseId);
      }
    }
  }
  const namesAgent = (requested: string) => {
    const matches = matchMissionSessionIds(requested, [...agents]);
    return matches.length === 1 && matches[0] === agentSessionId;
  };
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index];
    if (message?.role !== MessageRole.Assistant) continue;
    for (const block of [...message.content].reverse()) {
      if (
        block.type === MessageContentBlockType.ToolUse &&
        block.name === TOOL_LLM_ID_SEND_MESSAGE &&
        !failed.has(block.id) &&
        typeof block.input.sessionId === 'string' &&
        namesAgent(block.input.sessionId) &&
        typeof block.input.message === 'string'
      ) {
        return block.input.message;
      }
    }
  }
  return undefined;
}

/**
 * Which of a Workstreams orchestrator's incoming agent messages start its
 * turn, and the messages deferred since its last reply. A deferred message
 * is already in the orchestrator's history; this only tracks when one has
 * waited long enough that a turn must read it. Any request reads every
 * stored message, so a message counts as deferred only until a reply
 * follows it, however that reply's turn started.
 */
export class WorkstreamWakeGate {
  private readonly deps: WorkstreamWakeGateDeps;

  private deferred: WorkstreamDeferredMessage[] = [];

  private cancelDeadline: (() => void) | undefined;

  private pending: Promise<unknown> = Promise.resolve();

  private disposed = false;

  constructor(deps: WorkstreamWakeGateDeps) {
    this.deps = deps;
  }

  /** Off while the config is missing, invalid or off. */
  get mode(): AmbientMode {
    return this.deps.config()?.mode ?? AmbientMode.Off;
  }

  /**
   * Whether the message should start the orchestrator's turn. Decisions run
   * one at a time so each reads the deferrals before it; otherwise two
   * messages arriving together could both pass the deferral cap. Never
   * rejects: anything that stops the decision wakes the orchestrator.
   */
  admit(candidate: WorkstreamWakeCandidate): Promise<AmbientVerdict> {
    const verdict = this.pending
      .then(async () => await this.decide(candidate))
      .catch(() => AmbientVerdict.Respond);
    this.pending = verdict;
    return verdict;
  }

  /**
   * Tracks a message the orchestrator's history now holds without a turn.
   * Called once it is stored, so a deadline check never mistakes it for one
   * a reply has followed.
   */
  recordDeferred(message: WorkstreamAgentMessage): void {
    if (this.disposed) return;
    this.deferred.push({ ...message, deferredAt: this.deps.now() });
    this.armDeadline();
  }

  /** A turn is starting, and its requests read every message stored so far. */
  turnStarted(): void {
    if (this.deferred.length === 0) return;
    this.deferred = [];
    this.armDeadline();
  }

  /** Stops the deadline timer, for a session this worker no longer hosts. */
  dispose(): void {
    this.disposed = true;
    this.cancelDeadline?.();
    this.cancelDeadline = undefined;
    this.deferred = [];
  }

  /**
   * Wakes the orchestrator for deferred messages still unread at their
   * deadline. Runs when the deadline timer fires, and again when the caller
   * had to wait for a running turn first.
   */
  checkDeadline(): void {
    if (this.disposed) return;
    try {
      this.prune();
      const [oldest] = this.deferred;
      if (!oldest) return;
      if (this.deps.now() < this.deadlineFor(oldest)) {
        this.armDeadline();
        return;
      }
      this.cancelDeadline?.();
      this.cancelDeadline = undefined;
      this.deps.onDeadline(oldest.messageId);
    } catch (error) {
      logWarn('[Ambient] Workstream wake deadline check failed', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
  }

  private async decide({
    agentTurnFailed,
    ...message
  }: WorkstreamWakeCandidate): Promise<AmbientVerdict> {
    try {
      this.prune();
      return await this.deps.decide({
        message,
        agentTurnFailed,
        // A failure notice always wakes, so it needs no agent list.
        otherAgentsWorking: agentTurnFailed
          ? undefined
          : await this.readOtherAgentsWorking(message.senderSessionId),
        deferred: [...this.deferred],
        cacheExpiresAt: this.deps.cacheExpiresAt(),
      });
    } catch (error) {
      logWarn('[Ambient] Workstream wake decision failed', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return AmbientVerdict.Respond;
    }
  }

  /** Drops deferred messages a reply has followed since. */
  private prune(): void {
    if (this.deferred.length === 0) return;
    const unread = this.deps.unreadMessageIds();
    const kept = this.deferred.filter((message) =>
      unread.has(message.messageId)
    );
    if (kept.length === this.deferred.length) return;
    this.deferred = kept;
    this.armDeadline();
  }

  private async readOtherAgentsWorking(
    senderSessionId: string
  ): Promise<number | undefined> {
    try {
      return await this.deps.countOtherAgentsWorking(senderSessionId);
    } catch (error) {
      logWarn('[Ambient] Workstream agent list unavailable', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return undefined;
    }
  }

  /** A config that went missing or off wakes at once, as any other failure does. */
  private deadlineFor(oldest: WorkstreamDeferredMessage): number {
    const config = this.deps.config();
    return config
      ? getWorkstreamDeferralDeadline({
          oldestDeferredAt: oldest.deferredAt,
          cacheExpiresAt: this.deps.cacheExpiresAt(),
          maxDeferralMs: config.maxDeferralMs,
        })
      : oldest.deferredAt;
  }

  private armDeadline(): void {
    this.cancelDeadline?.();
    this.cancelDeadline = undefined;
    const [oldest] = this.deferred;
    if (!oldest || this.disposed) return;
    this.cancelDeadline = this.deps.schedule(
      () => {
        this.cancelDeadline = undefined;
        this.checkDeadline();
      },
      Math.max(0, this.deadlineFor(oldest) - this.deps.now())
    );
  }
}

/** Orchestrator sessions whose deferred messages' wake deadline is armed. */
const armedDeadlines = new Map<string, object>();

/**
 * Whether a Workstreams orchestrator's deferred agent messages have a wake
 * deadline armed. The session then reads as awaiting background work, so
 * its computer stays awake to deliver the wake.
 */
export function isWorkstreamWakeDeadlineArmed(sessionId: string): boolean {
  return armedDeadlines.has(sessionId);
}

/**
 * The wake gate for an orchestrator session, deciding with its live agent
 * list, prompt cache and conversation. It starts with nothing deferred: the
 * history cannot tell a deferral from a message Stop kept or a turnless
 * command passed, so the next turn reads those messages whatever starts it.
 * Off for a BYOK-only organization, whose decision model would be
 * Factory-managed inference the decision route does not refuse, and for an
 * orchestrator whose Workstreams ambient switch was turned off.
 */
export function createWorkstreamWakeGate({
  sessionId,
  identity,
  readHistory,
  onDeadline,
}: {
  sessionId: string;
  identity: MissionV2SessionTagMetadata;
  readHistory: () => readonly FactoryDroidMessage[];
  onDeadline: (oldestMessageId: string) => void;
}): WorkstreamWakeGate {
  const callModel = createAppAmbientModelCall(sessionId);
  const surfaceConfig = () => {
    if (
      isByokOnlyPolicy(getSettingsService().getModelPolicy()) ||
      isAmbientModeOffForSession(getSessionService().getCurrentSessionTags())
    ) {
      return undefined;
    }
    const config = readAppAmbientConfig()?.surfaces[AmbientSurface.Workstream];
    return config?.mode === AmbientMode.Off ? undefined : config;
  };
  return new WorkstreamWakeGate({
    config: surfaceConfig,
    decide: async (state) => {
      const startedAt = performance.now();
      const config = readAppAmbientConfig();
      // A shadow decision runs beside the message's turn, which may have
      // stored it and more since: the model reads only what came before.
      const stored = readHistory();
      const at = stored.findIndex(
        (message) => message.id === state.message.messageId
      );
      const history = at === -1 ? stored : stored.slice(0, at);
      const decision = await decideWorkstreamWake(
        {
          config,
          state,
          history: toWorkstreamHistory(history),
          lastToSender: findLastMessageToAgent(
            history,
            state.message.senderSessionId
          ),
        },
        callModel
      );
      recordAmbientDecision({
        surface: AmbientSurface.Workstream,
        config,
        decision,
        durationMs: Math.round(performance.now() - startedAt),
        metadata: {
          sessionId,
          missionId: identity.missionId,
          messageId: state.message.messageId,
          workerSessionId: state.message.senderSessionId,
          ...(state.otherAgentsWorking === undefined
            ? {}
            : { count: state.otherAgentsWorking }),
          pendingCount: state.deferred.length,
        },
      });
      return decision.verdict;
    },
    countOtherAgentsWorking: async (senderSessionId) => {
      const agents = await withTimeout(
        listMissionAgentTargets(identity, { requireCompleteRoster: true }),
        surfaceConfig()?.timeoutMs ?? 0
      );
      return agents.filter(
        (agent) =>
          agent.sessionId !== senderSessionId &&
          isListedMissionAgentActive(agent)
      ).length;
    },
    unreadMessageIds: () => findUnreadMessageIds(readHistory()),
    cacheExpiresAt: () => getPromptCacheExpiresAt(sessionId),
    now: Date.now,
    schedule: (fire, ms) => {
      const token = {};
      armedDeadlines.set(sessionId, token);
      const disarm = () => {
        if (armedDeadlines.get(sessionId) === token) {
          armedDeadlines.delete(sessionId);
        }
      };
      const timer = setTimeout(() => {
        disarm();
        fire();
      }, ms);
      timer.unref?.();
      return () => {
        disarm();
        clearTimeout(timer);
      };
    },
    onDeadline,
  });
}
