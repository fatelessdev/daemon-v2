import { AgentWaitKind } from '@/telemetry/agent/enums';
import type { AgentTurnLatencySnapshot } from '@/telemetry/agent/types';

interface PauseWindow {
  startMs: number;
  endMs: number;
}

interface ElicitationKindState {
  closedPauses: PauseWindow[];
  depth: number;
  startedAtMs: number;
}

interface AgentTurnLatencyState {
  /** Overall wait state, unioning overlapping waits of different kinds. */
  elicitation: ElicitationKindState;
  elicitationByKind: Record<AgentWaitKind, ElicitationKindState>;
}

const stateBySession = new Map<string, AgentTurnLatencyState>();

function getOrCreateState(sessionId: string): AgentTurnLatencyState {
  let state = stateBySession.get(sessionId);
  if (!state) {
    state = {
      elicitation: { closedPauses: [], depth: 0, startedAtMs: 0 },
      elicitationByKind: {
        [AgentWaitKind.Permission]: {
          closedPauses: [],
          depth: 0,
          startedAtMs: 0,
        },
        [AgentWaitKind.AskUser]: {
          closedPauses: [],
          depth: 0,
          startedAtMs: 0,
        },
      },
    };
    stateBySession.set(sessionId, state);
  }
  return state;
}

function beginPause(state: ElicitationKindState): () => void {
  state.depth += 1;
  if (state.depth === 1) state.startedAtMs = Date.now();
  return () => {
    state.depth -= 1;
    if (state.depth === 0) {
      state.closedPauses.push({
        startMs: state.startedAtMs,
        endMs: Date.now(),
      });
    }
  };
}

/** Begin a user wait for one known session. */
export function beginAgentTurnElicitation(
  sessionId: string | undefined,
  kind: AgentWaitKind = AgentWaitKind.Permission
): () => void {
  if (!sessionId) return () => undefined;
  const state = getOrCreateState(sessionId);
  const endOverall = beginPause(state.elicitation);
  const endKind = beginPause(state.elicitationByKind[kind]);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    endOverall();
    endKind();
  };
}

/** Run a user wait and guarantee that its latency pause closes. */
export async function withAgentTurnElicitation<T>(
  sessionId: string | undefined,
  run: () => Promise<T>,
  kind: AgentWaitKind = AgentWaitKind.Permission
): Promise<T> {
  const end = beginAgentTurnElicitation(sessionId, kind);
  try {
    return await run();
  } finally {
    end();
  }
}

function overlapMs(
  window: PauseWindow,
  startMs: number,
  endMs: number
): number {
  return Math.max(
    0,
    Math.min(window.endMs, endMs) - Math.max(window.startMs, startMs)
  );
}

function sumOverlappingPauses(
  pauses: readonly PauseWindow[],
  openPause: PauseWindow | undefined,
  startMs: number,
  endMs: number
): number {
  let total = 0;
  for (const pause of pauses) total += overlapMs(pause, startMs, endMs);
  if (openPause) total += overlapMs(openPause, startMs, endMs);
  return total;
}

/** Read one turn's latency without consuming its pause history. */
export function getAgentTurnLatencySnapshot(
  sessionId: string,
  turnStartedAtMs: number,
  endTimeMs: number
): AgentTurnLatencySnapshot {
  const state = stateBySession.get(sessionId);
  const windowStartMs = Math.min(turnStartedAtMs, endTimeMs);
  const wallMs = endTimeMs - windowStartMs;
  if (!state) {
    return {
      wallMs,
      activeMs: wallMs,
      humanWaitMs: 0,
      permissionWaitMs: 0,
      askUserWaitMs: 0,
    };
  }
  const openPause =
    state.elicitation.depth > 0
      ? { startMs: state.elicitation.startedAtMs, endMs: endTimeMs }
      : undefined;
  const humanWaitMs = sumOverlappingPauses(
    state.elicitation.closedPauses,
    openPause,
    windowStartMs,
    endTimeMs
  );
  const waitForKind = (kind: AgentWaitKind): number => {
    const kindState = state.elicitationByKind[kind];
    return sumOverlappingPauses(
      kindState.closedPauses,
      kindState.depth > 0
        ? { startMs: kindState.startedAtMs, endMs: endTimeMs }
        : undefined,
      windowStartMs,
      endTimeMs
    );
  };
  return {
    wallMs,
    activeMs: Math.max(0, wallMs - humanWaitMs),
    humanWaitMs,
    permissionWaitMs: waitForKind(AgentWaitKind.Permission),
    askUserWaitMs: waitForKind(AgentWaitKind.AskUser),
  };
}

/** The kind of a user wait still open in a session, if one is. */
export function getOpenAgentWaitKind(
  sessionId: string
): AgentWaitKind | undefined {
  const state = stateBySession.get(sessionId);
  if (!state) return undefined;
  return Object.values(AgentWaitKind).find(
    (kind) => state.elicitationByKind[kind].depth > 0
  );
}

/** Clear one completed turn while preserving any wait still spanning turns. */
export function clearCompletedAgentTurnLatency(sessionId: string): void {
  const state = stateBySession.get(sessionId);
  if (!state) return;
  state.elicitation.closedPauses = [];
  state.elicitationByKind[AgentWaitKind.Permission].closedPauses = [];
  state.elicitationByKind[AgentWaitKind.AskUser].closedPauses = [];
  if (state.elicitation.depth === 0) stateBySession.delete(sessionId);
}

/** Test-only: drop all per-session latency accumulators. */
export function resetAgentTurnLatencyForTesting(): void {
  stateBySession.clear();
}
