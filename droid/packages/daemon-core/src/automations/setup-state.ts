import { z } from 'zod';

import { createMarkerStore } from './marker-store';

import type { PendingSetupState } from './types';

const PendingSetupStateSchema: z.ZodType<PendingSetupState> = z.object({
  automationUuid: z.string(),
  sessionId: z.string(),
  automationPath: z.string(),
  startedAt: z.string(),
});

/**
 * Pending-setup markers, keyed by the automation's uuid: the only
 * restart-surviving record that a setup session owns scaffolding an
 * automation. A file that does not parse is kept and skipped, so a marker
 * written by a newer daemon is not retired by an older one.
 */
const pendingSetups = createMarkerStore<PendingSetupState>({
  dirName: 'setup-state',
  schema: PendingSetupStateSchema,
  logLifecycle: true,
});

export function writePendingSetup(
  basePath: string,
  state: PendingSetupState
): void {
  pendingSetups.write(basePath, state.automationUuid, state);
}

export function clearPendingSetup(
  basePath: string,
  automationUuid: string
): void {
  pendingSetups.clear(basePath, automationUuid);
}

export function getPendingSetups(basePath: string): PendingSetupState[] {
  return pendingSetups.list(basePath);
}
