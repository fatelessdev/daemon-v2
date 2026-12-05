import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo, logWarn, Metric, Metrics } from '@factory/logging';

import {
  LATE_TOOL_CATALOG_SOURCES,
  TOOL_CATALOG_SETTLED_REMINDER,
} from '@/core/constants';
import { LateToolCatalogFollowUpOutcome } from '@/core/enums';
import type {
  LateToolCatalogSettlement,
  LateToolCatalogSource,
  LateToolCatalogToolNames,
  LateToolCatalogWake,
  LateToolCatalogWakeTurn,
} from '@/core/types';
import { MessageRole } from '@/hooks/enums';
import {
  hasLocalSessionTurnHost,
  queueSessionTurn,
} from '@/services/daemon/sessionTurnDelivery';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { offeredToolNamesNow } from '@/services/llmStreamingClient';
import { getMcpServiceIfCreated } from '@/services/mcp/McpService';
import { getSessionService } from '@/services/SessionService';
import {
  getConnectedConnectorTools,
  whenConnectorCatalogSettles,
} from '@/tools/executors/client/connectors/connector-tools-selection';
import { wrapInSystemReminder } from '@/utils/systemReminderUtils';

import type { ConnectorTool } from '@factory/common/api/connectors';

// Keyed by session so a stop or a newer turn can withdraw the one armed wake
// without a handle on the loop that armed it; exec and daemon hosts dispose
// the loop after every turn, so the arm must outlive it.
const armedWakes = new Map<string, LateToolCatalogWake>();

/**
 * Arm the session's one wake; false when no host could deliver and stop it.
 * The wake rides a process-local field, so without an in-process host a
 * settlement could only queue it over the wire, where it would run as an
 * ordinary user turn in whichever worker loads the session next. Hosts take
 * the arm as they unregister, so a loop that goes idle after its host has
 * gone (a turn drained through shutdown) arms nothing. An ACP-hosted session
 * arms nothing either: ACP's cancel interrupts only the turn its prompt is
 * tracking, and that tracking ends when the prompt returns, so the client
 * could not stop a continuation that starts after it.
 */
export function armLateToolCatalogWake(wake: LateToolCatalogWake): boolean {
  const refusal = !hasLocalSessionTurnHost(wake.sessionId)
    ? 'no_in_process_host'
    : getSessionService().isAcpSession()
      ? 'acp_host'
      : null;
  if (refusal !== null) {
    logInfo('[Agent] Not arming a tool-catalog wake', {
      sessionId: wake.sessionId,
      reason: refusal,
    });
    return false;
  }
  armedWakes.set(wake.sessionId, wake);
  return true;
}

export function armedLateToolCatalogWake(
  sessionId: string
): LateToolCatalogWake | null {
  return armedWakes.get(sessionId) ?? null;
}

/** Withdraw and return the session's armed wake, if any. */
export function takeLateToolCatalogWake(
  sessionId: string
): LateToolCatalogWake | null {
  const wake = armedWakes.get(sessionId) ?? null;
  armedWakes.delete(sessionId);
  return wake;
}

/**
 * Message id of the wake turn that continues `turnId` for a settled `source`.
 * Stable so a redelivery dedups on the turn's durable outcome; it carries no
 * meaning of its own, the wake identity rides {@link LateToolCatalogWakeTurn}.
 */
export function lateToolCatalogWakeMessageId(
  turnId: string,
  source: LateToolCatalogSource
): string {
  return `tool-catalog-wake:${source}:${turnId}`;
}

/**
 * The turn whose connector resolution a turn builds its catalog under: the
 * turn a wake continues, otherwise the turn's own id. A wake keyed by its own
 * id would start a fresh resolution and, past the cold-turn bound, leave its
 * one follow-up request without the tools it was woken for.
 */
export function lateToolCatalogTurnId(
  turnId: string,
  wake: LateToolCatalogWakeTurn | undefined
): string {
  return wake?.turnId ?? turnId;
}

function connectorToolNames(
  tools: readonly ConnectorTool[] | null
): ReadonlySet<string> | null {
  return tools === null ? null : new Set(tools.map((tool) => tool.name));
}

/**
 * How each late source reports to the loop: the resolution this agent is
 * still waiting on (null once settled) and the tool names it offers right
 * now (null while unknown, which no listing equals, so a snapshot taken
 * while a source was unknown is rebuilt once it is known even with the same
 * names). Connector tools reach the registry only when a catalog is built,
 * so their current read is the agent's selection; MCP tools register as
 * servers settle, so theirs is the service's registration.
 */
interface LateToolCatalogFeed {
  settling(): Promise<ReadonlySet<string> | null> | null;
  toolNames(): ReadonlySet<string> | null;
}

const feeds: Readonly<Record<LateToolCatalogSource, LateToolCatalogFeed>> = {
  connector: {
    settling: () =>
      whenConnectorCatalogSettles()?.then(connectorToolNames) ?? null,
    toolNames: () => connectorToolNames(getConnectedConnectorTools()),
  },
  mcp: {
    settling: () => getMcpServiceIfCreated()?.whenStartupSettles() ?? null,
    // Unknown until startup has settled, by the same test the turn's
    // catalog build uses for `catalogCompleteness.mcp`. The registry lists
    // only the servers that have answered so far, and a reload empties it
    // first, so the names read mid-settlement are a partial listing; read
    // as a set, a reload that settles with nothing in a removed tool's
    // place would compare equal to the snapshot taken while it ran, and the
    // removal that snapshot withheld would never be rebuilt for.
    toolNames: () => {
      const service = getMcpServiceIfCreated();
      return service?.isStartupSettled()
        ? service.getRegisteredToolLlmNames()
        : null;
    },
  },
};

/** The resolution `source` is still waiting on for this agent, or null once settled. */
export function lateToolCatalogSettlement(
  source: LateToolCatalogSource
): LateToolCatalogSettlement | null {
  const settled = feeds[source].settling();
  return settled === null ? null : { source, settled };
}

/**
 * The tool names every late source publishes for this agent right now (null
 * while a source is unknown): a source's raw listing, before selection.
 */
export function lateToolCatalogToolNamesNow(): LateToolCatalogToolNames {
  return {
    connector: feeds.connector.toolNames(),
    mcp: feeds.mcp.toolNames(),
  };
}

/** Whether `current` names a tool `announced` did not. */
export function addsToolNames(
  current: ReadonlySet<string> | null,
  announced: ReadonlySet<string> | null
): boolean {
  return current !== null && [...current].some((name) => !announced?.has(name));
}

export function sameToolNames(
  left: ReadonlySet<string> | null,
  right: ReadonlySet<string> | null
): boolean {
  if (left === null || right === null) return left === right;
  return left.size === right.size && [...left].every((name) => right.has(name));
}

/** The names `current` offers, from any source, that `before` did not. */
export function addedToolNames(
  current: LateToolCatalogToolNames,
  before: LateToolCatalogToolNames
): ReadonlySet<string> {
  const added = new Set<string>();
  for (const source of LATE_TOOL_CATALOG_SOURCES) {
    for (const name of current[source] ?? []) {
      if (!before[source]?.has(name)) added.add(name);
    }
  }
  return added;
}

/**
 * How the one request a settled late catalog added ended, read from its
 * response: the tools it called, the deferred tools loaded before and after
 * those calls ran, and whether it said anything.
 */
export function lateToolCatalogFollowUpOutcome(params: {
  added: ReadonlySet<string>;
  called: readonly string[];
  loadedBefore: ReadonlySet<string>;
  loaded: ReadonlySet<string>;
  hasText: boolean;
}): LateToolCatalogFollowUpOutcome {
  const { added, called, loadedBefore, loaded, hasText } = params;
  if (called.length === 0) {
    return hasText
      ? LateToolCatalogFollowUpOutcome.Text
      : LateToolCatalogFollowUpOutcome.Silent;
  }
  const usedAdded =
    called.some((name) => added.has(name)) ||
    [...added].some((name) => loaded.has(name) && !loadedBefore.has(name));
  return usedAdded
    ? LateToolCatalogFollowUpOutcome.ToolUsed
    : LateToolCatalogFollowUpOutcome.OtherTool;
}

/**
 * Count the one inference request a settled late catalog added to a user
 * turn, once its response has landed: under the source that earned it or
 * `multi` when several did, and by how the model used the tools it added.
 */
export function recordLateToolCatalogFollowUp(
  earnedBy: readonly LateToolCatalogSource[],
  outcome: LateToolCatalogFollowUpOutcome
): void {
  Metrics.addToCounter(Metric.LATE_TOOL_CATALOG_FOLLOW_UP_COUNT, 1, {
    source: earnedBy.length === 1 ? earnedBy[0] : 'multi',
    outcome,
  });
}

/**
 * Deliver one armed wake once a resolution it waits on settles and the
 * session's filtered catalog then offers a tool from that source the waiting
 * turn was not offered. The settlement's own listing only says a source
 * published; what a request would offer is the catalog selection builds from
 * it, so eligibility is read through the same owner a turn start uses.
 * Module-level on purpose: the loop that armed it may already be disposed,
 * so only the owner-held arm decides whether it still applies. The wake is a
 * stable turn through the canonical delivery path, admitted only while the
 * arm is still held and taken again by the turn it starts. The first
 * settlement that adds tools wins; the arm is withdrawn once every
 * settlement has answered without one.
 */
export async function wakeForSettledToolCatalog(
  wake: LateToolCatalogWake,
  settlements: readonly LateToolCatalogSettlement[]
): Promise<void> {
  const stillArmed = (): boolean =>
    armedLateToolCatalogWake(wake.sessionId) === wake;
  const isCurrentSession = (): boolean =>
    getSessionService().getCurrentSessionId() === wake.sessionId;
  let unanswered = settlements.length;
  let woken = false;
  const outcomes = await Promise.allSettled(
    settlements.map(async ({ source, settled }) => {
      try {
        const published = await settled;
        const offeredNow =
          published !== null && !woken && stillArmed() && isCurrentSession()
            ? await offeredToolNamesNow(wake.sessionId)
            : null;
        if (
          woken ||
          !stillArmed() ||
          offeredNow === null ||
          !isCurrentSession() ||
          !addsToolNames(offeredNow[source], wake.offered[source])
        ) {
          return;
        }
        woken = true;
        logInfo(
          '[Agent] Tool catalog settled after the turn went idle, queuing one continuation',
          { sessionId: wake.sessionId, source }
        );
        try {
          await queueSessionTurn({
            requestAttribution: wake.requestAttribution,
            client: getTuiDaemonAdapter(),
            sessionId: wake.sessionId,
            messageId: lateToolCatalogWakeMessageId(wake.turnId, source),
            lateToolCatalogWake: { turnId: wake.turnId, source },
            text: wrapInSystemReminder(TOOL_CATALOG_SETTLED_REMINDER),
            role: MessageRole.User,
            visibility: MessageVisibility.LLMOnly,
            admit: stillArmed,
          });
        } catch (error) {
          // No handler is left to deliver this arm; registered, it would only
          // be taken for nothing by the next user turn's start.
          if (stillArmed()) takeLateToolCatalogWake(wake.sessionId);
          throw error;
        }
      } finally {
        // A source has answered only once its catalog read has finished,
        // success or failure: earlier, a sibling that adds nothing could
        // withdraw the arm from under the read; later, a failed read would
        // leave the arm registered with no handler left to deliver it.
        unanswered -= 1;
        if (unanswered === 0 && !woken && stillArmed()) {
          takeLateToolCatalogWake(wake.sessionId);
        }
      }
    })
  );
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') {
      logWarn('[Agent] Failed to wake the agent for a settled tool catalog', {
        sessionId: wake.sessionId,
        cause: outcome.reason,
      });
    }
  }
}
