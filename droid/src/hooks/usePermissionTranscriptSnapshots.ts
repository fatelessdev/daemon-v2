import { useMemo, useRef } from 'react';

import { ToolConfirmationType } from '@factory/droid-sdk-core/protocol/droid';
import { getPermissionToolInputForDisplay } from '@factory/utils/session';

import type { PermissionTranscriptSnapshots } from '@/hooks/types';
import type { BatchToolConfirmationDetails } from '@/types/types';
import { isExitSpecModeProposalInput } from '@/utils/transcriptLiveness';

interface StickyProposalPermissionState {
  readonly sessionId: string | null | undefined;
  readonly toolIds: ReadonlySet<string>;
  readonly toolInputsById: ReadonlyMap<string, Record<string, unknown>>;
}

function shouldKeepPermissionToolStaticAfterResolution(
  confirmationType: ToolConfirmationType
): boolean {
  return (
    confirmationType === ToolConfirmationType.ExitSpecMode ||
    confirmationType === ToolConfirmationType.ProposeMission
  );
}

function hasStaticPermissionToolInput(
  tool: BatchToolConfirmationDetails['tools'][number]
): boolean {
  return (
    tool.confirmationType !== ToolConfirmationType.ExitSpecMode ||
    isExitSpecModeProposalInput('ExitSpecMode', tool.toolInput)
  );
}

function createStickyProposalPermissionState(
  sessionId: string | null | undefined
): StickyProposalPermissionState {
  return { sessionId, toolIds: new Set(), toolInputsById: new Map() };
}

/**
 * Keeps the session's state object when the confirmation adds no sticky
 * proposal, so the transcript snapshots memoized on it stay valid.
 */
function nextStickyProposalPermissionState(
  state: StickyProposalPermissionState,
  sessionId: string | null | undefined,
  pendingConfirmation: BatchToolConfirmationDetails | null
): StickyProposalPermissionState {
  const base =
    state.sessionId === sessionId
      ? state
      : createStickyProposalPermissionState(sessionId);

  if (!pendingConfirmation) {
    return base;
  }

  let toolIds: Set<string> | undefined;
  let toolInputsById: Map<string, Record<string, unknown>> | undefined;
  for (const tool of pendingConfirmation.tools) {
    if (!shouldKeepPermissionToolStaticAfterResolution(tool.confirmationType)) {
      continue;
    }
    if (!hasStaticPermissionToolInput(tool)) {
      continue;
    }

    toolIds ??= new Set(base.toolIds);
    toolInputsById ??= new Map(base.toolInputsById);
    toolIds.add(tool.toolUseId);
    toolInputsById.set(tool.toolUseId, getPermissionToolInputForDisplay(tool));
  }

  return toolIds && toolInputsById
    ? { sessionId, toolIds, toolInputsById }
    : base;
}

function buildPermissionTranscriptSnapshots(
  state: StickyProposalPermissionState,
  pendingConfirmation: BatchToolConfirmationDetails | null
): PermissionTranscriptSnapshots {
  let toolInputOverridesById = state.toolInputsById;
  if (pendingConfirmation) {
    const overrides = new Map(state.toolInputsById);
    for (const tool of pendingConfirmation.tools) {
      if (!hasStaticPermissionToolInput(tool)) {
        continue;
      }

      overrides.set(tool.toolUseId, getPermissionToolInputForDisplay(tool));
    }
    toolInputOverridesById = overrides;
  }

  return {
    staticToolIds: state.toolIds.size > 0 ? state.toolIds : undefined,
    pendingPermissionToolIds: pendingConfirmation
      ? new Set(pendingConfirmation.tools.map((tool) => tool.toolUseId))
      : undefined,
    toolInputOverridesById:
      toolInputOverridesById.size > 0 ? toolInputOverridesById : undefined,
  };
}

/**
 * The transcript's permission props: proposals that stay rendered after
 * they resolve, the tools awaiting confirmation, and their display inputs.
 * Each keeps its identity while the session and the pending confirmation
 * are unchanged, so the transcript skips rebuilding on unrelated renders.
 */
export function usePermissionTranscriptSnapshots(
  sessionId: string | null | undefined,
  pendingConfirmation: BatchToolConfirmationDetails | null
): PermissionTranscriptSnapshots {
  const stickyProposalPermissionRef = useRef<{
    pendingConfirmation: BatchToolConfirmationDetails | null;
    state: StickyProposalPermissionState;
  }>({
    pendingConfirmation: null,
    state: createStickyProposalPermissionState(sessionId),
  });
  // A resolved proposal's prompt never returns, so a session shown again
  // (another Workstream Control tab, then this one) can only take its
  // proposals' bodies from what was kept here.
  const stickyStatesBySessionIdRef = useRef(
    new Map<string, StickyProposalPermissionState>()
  );

  // The permission queue builds each confirmation once and never mutates it,
  // so a new identity is the only signal that a prompt changed.
  if (
    stickyProposalPermissionRef.current.state.sessionId !== sessionId ||
    stickyProposalPermissionRef.current.pendingConfirmation !==
      pendingConfirmation
  ) {
    const current = stickyProposalPermissionRef.current.state;
    const state = nextStickyProposalPermissionState(
      current.sessionId === sessionId || !sessionId
        ? current
        : (stickyStatesBySessionIdRef.current.get(sessionId) ?? current),
      sessionId,
      pendingConfirmation
    );
    if (sessionId && state.toolIds.size > 0) {
      stickyStatesBySessionIdRef.current.set(sessionId, state);
    }
    stickyProposalPermissionRef.current = { pendingConfirmation, state };
  }
  const stickyProposalPermissionState =
    stickyProposalPermissionRef.current.state;

  return useMemo(
    () =>
      buildPermissionTranscriptSnapshots(
        stickyProposalPermissionState,
        pendingConfirmation
      ),
    [stickyProposalPermissionState, pendingConfirmation]
  );
}
