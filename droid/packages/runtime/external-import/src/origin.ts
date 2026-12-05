import { LedgerEntryState } from './enums';
import { ledgerScopeOf, requireIdentity } from './job/access';
import { loadLedger } from './state/ledger';

import type {
  GetImportedSessionOriginParams,
  ImportedSessionOrigin,
  ImporterHost,
} from './types';

/**
 * Where an imported session ran, from the import ledger of the signed-in
 * user and organisation: the folder the source tool recorded, when the
 * session is filed under another one, and the flags it was written with.
 * Undefined for a session this importer did not write, including a fork or
 * rewind child, which has its own id.
 * The folder is user content: callers never log it or send it in telemetry.
 */
export async function getImportedSessionOrigin(
  host: ImporterHost,
  params: GetImportedSessionOriginParams
): Promise<ImportedSessionOrigin | undefined> {
  const identity = await requireIdentity(host);
  const ledger = await loadLedger(host, ledgerScopeOf(identity));
  const entry = Object.values(ledger.entries).find(
    (candidate) =>
      candidate.factorySessionId === params.factorySessionId &&
      candidate.state === LedgerEntryState.Imported &&
      candidate.written !== undefined
  );
  if (entry === undefined) return undefined;
  const origin: ImportedSessionOrigin = { flags: entry.flags ?? [] };
  if (
    entry.originalCwd !== undefined &&
    entry.originalCwd !== entry.filedUnder
  ) {
    origin.originalCwd = entry.originalCwd;
  }
  return origin;
}
