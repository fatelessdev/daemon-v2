import {
  ExternalImportPreState,
  ExternalImportReasonCode,
} from '@factory/droid-sdk-core/protocol/daemon';
import { assertNever } from '@factory/utils/errors';

import {
  LedgerEntryState,
  SessionLinkRelation,
  SessionOpenState,
} from '../enums';
import { PairState } from '../writer/enums';
import { RerunAction, SourceHistoryChange } from './enums';

import type { ImporterHost, LedgerEntry, SessionKey } from '../types';
import type { RerunDecision, RerunInput } from './types';

/**
 * Whether the importer may replace or delete a session's pair: only when the
 * host confirms the session is not loaded. "Cannot tell", the terminal's only
 * answer, counts as open, since another process may be showing or appending
 * to it. Rebuild, listing, copy retirement and Remove all ask this, and the
 * writer asks it again under the pair's locks. Recovery finishing a write's
 * intent does not: the write was allowed already and may be half published.
 */
export function mayRewriteImportedPair(
  host: Pick<ImporterHost, 'sessionOpenState'>,
  factorySessionId: string
): boolean {
  return host.sessionOpenState(factorySessionId) === SessionOpenState.NotLoaded;
}

export function cannotImport(reason: ExternalImportReasonCode): RerunDecision {
  return {
    preState: ExternalImportPreState.CannotImport,
    action: RerunAction.None,
    selectable: false,
    defaultSelected: false,
    reason,
  };
}

function updateAvailable(): RerunDecision {
  return {
    preState: ExternalImportPreState.UpdateAvailable,
    action: RerunAction.Rebuild,
    selectable: true,
    defaultSelected: true,
  };
}

function sourceRewritten(
  input: RerunInput,
  reason: ExternalImportReasonCode
): RerunDecision {
  return {
    preState: ExternalImportPreState.SourceRewritten,
    action: input.replaceRewritten ? RerunAction.Rebuild : RerunAction.None,
    selectable: true,
    defaultSelected: false,
    reason,
  };
}

function removedByUser(input: RerunInput): RerunDecision {
  return {
    preState: ExternalImportPreState.RemovedByUser,
    action: input.includeRemoved ? RerunAction.Write : RerunAction.None,
    selectable: true,
    defaultSelected: false,
    reason: ExternalImportReasonCode.RemovedByUser,
    markRemoved: input.entry?.state === LedgerEntryState.Imported,
  };
}

function decideImported(
  input: RerunInput,
  entry: NonNullable<RerunInput['entry']>
): RerunDecision {
  // Without a written block there is no pair to compare, so nothing is
  // rebuilt over whatever is there.
  if (entry.written === undefined || input.pair === PairState.Missing) {
    return removedByUser(input);
  }
  if (input.pair !== PairState.Untouched) {
    return {
      preState: ExternalImportPreState.ChangedInFactory,
      action: RerunAction.None,
      selectable: false,
      defaultSelected: false,
      reason: ExternalImportReasonCode.ChangedInFactory,
    };
  }
  const sourceChanged =
    input.sourceFileChanged || input.change !== SourceHistoryChange.Same;
  if (input.openState !== SessionOpenState.NotLoaded && sourceChanged) {
    return {
      preState: ExternalImportPreState.OpenInFactory,
      action: RerunAction.None,
      selectable: false,
      defaultSelected: false,
      reason:
        input.openState === SessionOpenState.Open
          ? ExternalImportReasonCode.OpenInFactory
          : ExternalImportReasonCode.SessionOpen,
    };
  }
  // A busy source is never rebuilt, even when the session is marked in progress.
  if (input.sourceBusy)
    return cannotImport(ExternalImportReasonCode.SourceBusy);
  // Any value counts, so a mark written by a newer importer still rebuilds.
  if (entry.inProgressMark !== undefined && input.sourceFileChanged) {
    return updateAvailable();
  }
  switch (input.change) {
    case SourceHistoryChange.Same:
      return {
        preState: ExternalImportPreState.UpToDate,
        action: RerunAction.None,
        selectable: false,
        defaultSelected: false,
        reason: ExternalImportReasonCode.UpToDate,
      };
    case SourceHistoryChange.Grew:
      return updateAvailable();
    case SourceHistoryChange.HistoryLost:
      return sourceRewritten(
        input,
        ExternalImportReasonCode.HistoryLostInSource
      );
    case SourceHistoryChange.Diverged:
      return sourceRewritten(input, ExternalImportReasonCode.DivergedInSource);
    default:
      return assertNever(input.change);
  }
}

/**
 * Whether a duplicate entry names an original that never landed. Such an
 * entry decides nothing; the copy rules decide the session again.
 */
export function isStaleDuplicate(
  entry: LedgerEntry,
  represented: (key: SessionKey) => boolean
): boolean {
  if (entry.state !== LedgerEntryState.Duplicate) return false;
  const originals = (entry.links ?? []).filter(
    (link) => link.relation === SessionLinkRelation.CopyOf
  );
  return (
    originals.length > 0 && !originals.some((link) => represented(link.key))
  );
}

/**
 * The re-run table for one source session. Rows are checked in order and
 * the first that matches decides. Duplicates across sources are decided
 * before this, in `duplicates.ts`.
 */
export function decideRerun(input: RerunInput): RerunDecision {
  const { entry } = input;
  if (entry === undefined) {
    return input.targetExists
      ? cannotImport(ExternalImportReasonCode.TargetExists)
      : {
          preState: ExternalImportPreState.New,
          action: RerunAction.Write,
          selectable: true,
          defaultSelected: true,
        };
  }
  switch (entry.state) {
    case LedgerEntryState.Duplicate:
      return cannotImport(
        entry.reason ?? ExternalImportReasonCode.DuplicateOfOtherSource
      );
    case LedgerEntryState.Removed:
      return removedByUser(input);
    case LedgerEntryState.Failed:
      return {
        preState: ExternalImportPreState.New,
        action: RerunAction.Write,
        selectable: true,
        defaultSelected: true,
        reason: entry.reason,
      };
    case LedgerEntryState.Imported:
      return decideImported(input, entry);
    default:
      // A state written by a newer importer: leave the session alone.
      return cannotImport(ExternalImportReasonCode.Unknown);
  }
}
