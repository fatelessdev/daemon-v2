import { logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import type { ImportedSessionsChange, ImporterHost } from '../types';

function tellCatalogs(
  host: ImporterHost,
  change: ImportedSessionsChange
): void {
  try {
    host.onSessionsChanged(change);
  } catch (error) {
    logWarn('[ExternalImport] Session catalogs were not told about a change', {
      reason: getErrorCode(error) ?? 'unknown',
    });
  }
}

/**
 * Tells the session index, then connected catalogs, about a pair an import
 * wrote: `replaced` when it took the place of a pair already on disk. Neither
 * failure stops the job. A run passes its signal for the index's test delay.
 */
export async function announceWrittenPair(
  host: ImporterHost,
  pair: {
    factorySessionId: string;
    transcriptPath: string;
    replaced: boolean;
    signal?: AbortSignal;
  }
): Promise<void> {
  try {
    await host.noteSessionFilesChanged(pair.transcriptPath, pair.signal);
  } catch (error) {
    logWarn(
      '[ExternalImport] Session index was not told about an imported session',
      { reason: getErrorCode(error) ?? 'unknown' }
    );
  }
  tellCatalogs(
    host,
    pair.replaced
      ? { added: [], updated: [pair.factorySessionId], removed: [] }
      : { added: [pair.factorySessionId], updated: [], removed: [] }
  );
}

/**
 * Tells the session index, then connected catalogs, about a pair an import
 * deleted. A transcript already gone may still be listed, so both are told
 * either way.
 */
export async function announceRemovedPair(
  host: ImporterHost,
  pair: { factorySessionId: string; transcriptPath: string }
): Promise<void> {
  try {
    await host.noteSessionFilesRemoved(pair.transcriptPath);
  } catch (error) {
    logWarn(
      '[ExternalImport] Session index was not told about a removed session',
      { reason: getErrorCode(error) ?? 'unknown' }
    );
  }
  tellCatalogs(host, {
    added: [],
    updated: [],
    removed: [pair.factorySessionId],
  });
}
