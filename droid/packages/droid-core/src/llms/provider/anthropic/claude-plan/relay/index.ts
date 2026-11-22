import { locateClaude } from './cli';
import { ClaudePlanRelay } from './server';

/**
 * The one relay per Droid process. It starts on the first Claude-plan turn
 * and lives as long as the process; its listener and its waiting `claude`
 * processes never keep the process alive on their own.
 */
let relay: Promise<ClaudePlanRelay> | undefined;

export function getClaudePlanRelay(): Promise<ClaudePlanRelay> {
  if (!relay) {
    const starting = new ClaudePlanRelay(locateClaude);
    relay = starting.listen().then(
      () => starting,
      (error: unknown) => {
        relay = undefined;
        throw error;
      }
    );
  }
  return relay;
}

export type { ClaudePlanRelay };
