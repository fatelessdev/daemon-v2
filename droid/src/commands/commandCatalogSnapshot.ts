import type {
  SlashCommandCatalogSnapshot,
  SlashCommandPresentation,
} from '@/commands/types';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';

interface CommandCatalogSnapshotState {
  listeners: Set<() => void>;
  snapshot: SlashCommandCatalogSnapshot;
}
function createSnapshotState(): CommandCatalogSnapshotState {
  return {
    listeners: new Set(),
    snapshot: {
      commands: [],
      skillsCount: null,
      status: 'pending',
    },
  };
}
const sharedState = createSnapshotState();
const snapshotStateDescriptor = createAgentServiceDescriptor({
  name: 'CommandCatalogSnapshotState',
  lifecycle: 'cwd',
  create: createSnapshotState,
});

function getState(): CommandCatalogSnapshotState {
  return getAgentScopedService(snapshotStateDescriptor) ?? sharedState;
}

function presentationsEqual(
  current: SlashCommandPresentation[],
  next: SlashCommandPresentation[]
): boolean {
  if (current.length !== next.length) return false;
  return current.every((command, index) => {
    const nextCommand = next[index];
    return (
      nextCommand !== undefined &&
      command.name === nextCommand.name &&
      command.description === nextCommand.description &&
      command.suggestionKind === nextCommand.suggestionKind &&
      command.menuGroup === nextCommand.menuGroup
    );
  });
}

export function publishSlashCommandCatalogSnapshot(
  nextSnapshot: SlashCommandCatalogSnapshot
): boolean {
  const state = getState();
  if (
    state.snapshot.status === nextSnapshot.status &&
    state.snapshot.skillsCount === nextSnapshot.skillsCount &&
    presentationsEqual(state.snapshot.commands, nextSnapshot.commands)
  ) {
    return false;
  }
  state.snapshot = nextSnapshot;
  for (const listener of state.listeners) {
    listener();
  }
  return true;
}

export function getSlashCommandCatalogSnapshot(): SlashCommandCatalogSnapshot {
  return getState().snapshot;
}

export function subscribeSlashCommandCatalog(listener: () => void): () => void {
  const state = getState();
  state.listeners.add(listener);
  return () => state.listeners.delete(listener);
}
