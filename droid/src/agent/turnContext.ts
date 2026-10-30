import type { TurnToolContext } from '@/agent/types';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';

interface TurnToolContextState {
  current: TurnToolContext | undefined;
}

function createState(): TurnToolContextState {
  return { current: undefined };
}

const sharedState = createState();
const turnToolContextDescriptor = createAgentServiceDescriptor({
  name: 'TurnToolContext',
  lifecycle: 'agent',
  create: createState,
});

function getState(): TurnToolContextState {
  return getAgentScopedService(turnToolContextDescriptor) ?? sharedState;
}

function createContext(turnId: string | undefined): TurnToolContext {
  return { turnId, skills: undefined, catalog: undefined };
}

/**
 * The context of the open turn (or the unclaimed eager build), or undefined
 * when no turn has opened in this scope. Builders that find none run
 * uncached, so callers outside any turn (tests, headless one-shots) keep
 * read-through semantics.
 */
export function getTurnToolContext(): TurnToolContext | undefined {
  return getState().current;
}

/**
 * Start `turnId`. An eagerly built, unclaimed context is adopted as this
 * turn's state; any other context is replaced so the new turn re-resolves
 * skills and rebuilds the catalog against current runtime state. Re-opening
 * the current turn (tool rounds within one turn) is a no-op.
 */
export function openTurnToolContext(turnId: string): TurnToolContext {
  const state = getState();
  const { current } = state;
  if (current && current.turnId === turnId) {
    return current;
  }
  if (current && current.turnId === undefined) {
    current.turnId = turnId;
    return current;
  }
  state.current = createContext(turnId);
  return state.current;
}

/**
 * Open an unclaimed context for a build that runs before a session's first
 * turn (session initialize). A previous session's turn context in the same
 * scope is replaced; an existing unclaimed context is reused so two eager
 * builds share one resolution.
 */
export function openEagerTurnToolContext(): TurnToolContext {
  const state = getState();
  if (state.current === undefined || state.current.turnId !== undefined) {
    state.current = createContext(undefined);
  }
  return state.current;
}

/** Test-only: forget the current context in this scope. */
export function resetTurnToolContextForTests(): void {
  getState().current = undefined;
}
