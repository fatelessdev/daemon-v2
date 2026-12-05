import { CursorSourceRelation } from '../sources/cursor/enums';
import { sourceRowIdsSinceWritten } from '../writer/row-ids';
import { SourceHistoryChange } from './enums';

import type { NormalizedSession, SessionKey } from '../types';
import type { WrittenPair } from '../writer/types';

function isPrefix(prefix: readonly string[], list: readonly string[]): boolean {
  if (prefix.length > list.length) return false;
  return prefix.every((id, index) => list[index] === id);
}

/**
 * Compares the row ids written for a session with the ids its current source
 * would get. Ids are a function of the session key and the message keys, so
 * this compares the message key lists without storing them.
 */
function compareSourceHistory(
  writtenIds: readonly string[],
  currentIds: readonly string[]
): SourceHistoryChange {
  if (isPrefix(writtenIds, currentIds)) {
    return writtenIds.length === currentIds.length
      ? SourceHistoryChange.Same
      : SourceHistoryChange.Grew;
  }
  const first = currentIds[0];
  if (first === undefined) return SourceHistoryChange.Diverged;
  const start = writtenIds.indexOf(first);
  if (start > 0 && isPrefix(writtenIds.slice(start), currentIds)) {
    return SourceHistoryChange.HistoryLost;
  }
  return SourceHistoryChange.Diverged;
}

/**
 * How a source session changed since the pair it is imported under was
 * written; undefined when the written transcript cannot be read. Cursor
 * keys its rows by line position, so a line edited in place keeps every id;
 * its adapter compares the lines themselves, and an edit it saw makes the
 * history diverged even where the ids still say same or grew.
 */
export async function historyChangeSince(
  session: NormalizedSession,
  ledgerKey: SessionKey,
  written: WrittenPair
): Promise<SourceHistoryChange | undefined> {
  const ids = await sourceRowIdsSinceWritten(
    session,
    ledgerKey,
    written.transcriptPath
  );
  if (ids === undefined) return undefined;
  let change = compareSourceHistory(ids.written, ids.current);
  // An answer to a call written as "no result" adds to the history.
  if (change === SourceHistoryChange.Same && ids.filled > 0) {
    change = SourceHistoryChange.Grew;
  }
  const relation = session.fingerprint.extra?.relation;
  if (
    (change === SourceHistoryChange.Same ||
      change === SourceHistoryChange.Grew) &&
    relation === CursorSourceRelation.Diverged
  ) {
    return SourceHistoryChange.Diverged;
  }
  // Lines appended to an open answer join its row and add no id.
  if (
    change === SourceHistoryChange.Same &&
    relation === CursorSourceRelation.Grew
  ) {
    return SourceHistoryChange.Grew;
  }
  return change;
}
