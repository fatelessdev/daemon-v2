import {
  closeSessionIndex,
  configureSessionIndexHost,
  refreshSessionIndexInBackground,
} from '@factory/runtime/session-index';

import { exitWithCode } from '@/utils/exitWithCode';
import { embeddedSqliteLibraryPath } from '@/utils/sqliteEmbedded';

/**
 * Bounds a pass that stops making progress, with room for a slow one, which
 * rests between slices of work. The refresh lease it holds expires on its own
 * a minute after the last renewal, so a peer can take over well before this.
 */
const MAX_RUN_MS = 30 * 60 * 1000;

export async function run(): Promise<void> {
  const deadline = setTimeout(() => {
    void exitWithCode(1);
  }, MAX_RUN_MS);
  deadline.unref();
  configureSessionIndexHost({
    sqliteLibrary: embeddedSqliteLibraryPath,
    startupSettled: Promise.resolve(),
    // This process is the rebuild; asking for another would start a second.
    requestRebuild: () => {},
  });
  // Reruns once on a file it had to quarantine; never throws. The CLI exits
  // once this returns.
  await refreshSessionIndexInBackground();
  closeSessionIndex();
}
