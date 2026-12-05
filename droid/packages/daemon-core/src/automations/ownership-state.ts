import { z } from 'zod';

import { createMarkerStore } from './marker-store';

/**
 * The host each local automation was last told it owns, keyed by the
 * automation's uuid in this machine's Factory directory, next to its host
 * identity, so the answer outlives the daemon (see
 * `AutomationSyncService.isAwaitingOwnershipAnswer`). Only "owned here" is
 * kept. A record names the host it was for, so one copied with a Factory
 * home onto a machine with another host identity answers nothing there.
 */
const ownershipAnswers = createMarkerStore<{ hostId: string }>({
  dirName: 'automation-ownership',
  schema: z.object({ hostId: z.string() }),
});

/**
 * Whether the answer kept for the automation is that `hostId` owns it.
 * Throws for a record that is there but unreadable, or an id that is no
 * uuid, like the marker store's read.
 */
export function readOwnedHereAnswer(
  basePath: string,
  automationId: string,
  hostId: string
): boolean {
  return ownershipAnswers.read(basePath, automationId)?.hostId === hostId;
}

export function writeOwnedHereAnswer(
  basePath: string,
  automationId: string,
  hostId: string
): void {
  ownershipAnswers.write(basePath, automationId, { hostId });
}

export function clearOwnedHereAnswer(
  basePath: string,
  automationId: string
): void {
  ownershipAnswers.clear(basePath, automationId);
}
