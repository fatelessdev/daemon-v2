import { Command } from 'commander';

import { logWarnOnce } from '@factory/logging';
import { getErrorKind } from '@factory/utils/errors';

import { spawnDetachedDroid } from '@/utils/detachedDroid';

const COMMAND_NAME = 'session-index-refresh';

export function makeCommand(): Command {
  return new Command(COMMAND_NAME)
    .description('Rebuild the local session index once, then exit')
    .hook('preAction', async () => {
      const { bootstrapLightweight } =
        await import('@/entrypoints/bootstrap/lightweight');
      // The pass builds the search projection only under
      // `session_index_search`, and a process this short would read that gate
      // before a background warm lands.
      await bootstrapLightweight({ blockOnFeatureFlags: true });
    })
    .action(async () => {
      const { run } = await import('./run.js');
      await run();
    });
}

/**
 * Rebuild the session index in a process of its own.
 *
 * The TUI's rebuild hook: it renders on its own thread, and a user may quit
 * long before a rebuild of a large corpus ends. Detached and unreferenced so it
 * outlives its parent; it holds the refresh lease while it runs and exits when
 * the pass ends, so a second one started meanwhile finds the lease taken and
 * exits.
 */
export function spawnSessionIndexRefresh(): void {
  spawnDetachedDroid(COMMAND_NAME).once('error', (error) => {
    // The kind only: a spawn error names the executable's path, and its
    // `path` and `spawnargs` carry it again.
    logWarnOnce(
      'session-index-refresh-spawn-failed',
      'Could not start the session index refresh process',
      {
        source: 'session-index',
        state: 'spawn-failed',
        reason: getErrorKind(error),
      }
    );
  });
}

/**
 * The ripgrep the CLI ships, for `configureSessionIndexHost`, resolved as the
 * daemon's `resolveRipgrepPath` is: the grep utilities load on the first
 * search rather than at startup, and an unavailable binary rejects.
 */
export async function resolveRipgrepPath(): Promise<string> {
  const { requireRipgrepPath } = await import('@/utils/grep-utils');
  return requireRipgrepPath();
}
