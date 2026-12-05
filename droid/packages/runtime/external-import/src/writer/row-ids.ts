import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

import { z } from 'zod';

import { ExternalImportSource } from '@factory/droid-sdk-core/protocol/daemon';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors';
import { isRecord, tryParseJson } from '@factory/utils/json';
import { isImportedMessageId } from '@factory/utils/session';

import { importedRowId } from '../ids';
import { NOTICE_MESSAGE_KEY } from '../normalize/constants';
import {
  isSourceMessageRow,
  noResultText,
  normalizeSessionSteps,
} from '../normalize/normalize';
import { runStepsYielding } from '../normalize/steps';

import type { NormalizedSession, SessionKey } from '../types';

const NO_RESULT_TEXTS: ReadonlySet<string> = new Set(
  Object.values(ExternalImportSource).map(noResultText)
);

/**
 * Only what the comparison reads: the id, the visibility that marks a
 * synthetic marker, and the blocks that mark a "no result" row. Blocks stay
 * open, so a block type a later writer adds keeps the row and its id.
 */
const WrittenRowSchema = z.object({
  type: z.literal('message'),
  id: z.string(),
  message: z.object({
    visibility: z.unknown(),
    content: z.union([z.string(), z.array(z.unknown())]),
  }),
});

function isNoResultBlock(block: unknown): boolean {
  return (
    isRecord(block) &&
    block.type === 'tool_result' &&
    typeof block.content === 'string' &&
    NO_RESULT_TEXTS.has(block.content)
  );
}

/**
 * Whether a row holds only "no result" results. The read-back cannot tell a
 * real result with the placeholder's text from the placeholder, so both sides
 * leave such a row out.
 */
function holdsOnlyNoResults(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every(isNoResultBlock)
  );
}

/** The call ids a row of tool results answers; undefined for any other row. */
function resultCallIds(content: unknown): string[] | undefined {
  if (!Array.isArray(content) || content.length === 0) return undefined;
  const ids: string[] = [];
  for (const block of content) {
    if (
      !isRecord(block) ||
      block.type !== 'tool_result' ||
      typeof block.tool_use_id !== 'string'
    ) {
      return undefined;
    }
    ids.push(block.tool_use_id);
  }
  return ids;
}

async function expectedSourceRows(
  session: NormalizedSession,
  sessionKey: SessionKey
) {
  const { rows } = await runStepsYielding(
    normalizeSessionSteps(session, sessionKey)
  );
  return rows.filter(
    (row) =>
      isSourceMessageRow(row) && !holdsOnlyNoResults(row.event.message.content)
  );
}

/**
 * The ids the writer gives the rows that come from the session's own
 * messages, in file order: no notice, no "no result" rows, and no marker rows
 * the source has no row for.
 */
export async function expectedSourceRowIds(
  session: NormalizedSession,
  sessionKey: SessionKey
): Promise<string[]> {
  return (await expectedSourceRows(session, sessionKey)).map(
    (row) => row.event.id
  );
}

/**
 * The written source rows: their ids, and the calls of the "no result" rows
 * they leave out.
 */
async function readWrittenSourceRows(
  transcriptPath: string,
  sessionKey: SessionKey
): Promise<{ ids: string[]; placeholderCalls: Set<string> } | undefined> {
  const noticeId = importedRowId(sessionKey, NOTICE_MESSAGE_KEY);
  const ids: string[] = [];
  const placeholderCalls = new Set<string>();
  // The id of a synthetic marker cannot be told from its bytes, only by
  // hashing candidate keys `marker:<n>`; n is taken to be at most the number
  // of rows before the marker, so the candidates grow as rows are read.
  const markerIds = new Set<string>();
  let rowsSeen = 0;
  const input = createReadStream(transcriptPath, { encoding: 'utf8' });
  const lines = createInterface({
    input,
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  try {
    for await (const line of lines) {
      const row = WrittenRowSchema.safeParse(tryParseJson(line));
      if (!row.success || !isImportedMessageId(row.data.id)) continue;
      if (row.data.id === noticeId) break;
      const { content, visibility } = row.data.message;
      if (visibility === MessageVisibility.UserOnly) {
        for (let n = markerIds.size; n <= rowsSeen; n++) {
          markerIds.add(importedRowId(sessionKey, `marker:${n}`));
        }
      }
      rowsSeen++;
      if (
        visibility === MessageVisibility.UserOnly &&
        markerIds.has(row.data.id)
      ) {
        continue;
      }
      if (!holdsOnlyNoResults(content)) {
        ids.push(row.data.id);
        continue;
      }
      for (const callId of resultCallIds(content) ?? []) {
        placeholderCalls.add(callId);
      }
    }
  } catch (error) {
    logWarn('[ExternalImport] Written transcript could not be read', {
      reason: getErrorCode(error) ?? 'unknown',
    });
    return undefined;
  } finally {
    // Leaving the loop closes readline, not the file: the rows after the
    // notice would keep the descriptor open.
    lines.close();
    input.destroy();
  }
  return { ids, placeholderCalls };
}

/**
 * The same list as {@link expectedSourceRowIds}, read back from a written
 * transcript: imported rows up to the notice, without the rows the importer
 * added itself. Rows Factory wrote, and lines that do not parse, are passed
 * over. Undefined when the file cannot be read.
 */
export async function readWrittenSourceRowIds(
  transcriptPath: string,
  sessionKey: SessionKey
): Promise<string[] | undefined> {
  return (await readWrittenSourceRows(transcriptPath, sessionKey))?.ids;
}

/**
 * The source row ids of a written pair and of its session now, to compare.
 * A row of the session that only answers calls the pair holds "no result"
 * for is left out and counted in `filled`: its answer came after the write,
 * and the placeholder it takes the place of was never among the written ids,
 * so its id would read as a row changed mid-history. Undefined when the
 * transcript cannot be read.
 */
export async function sourceRowIdsSinceWritten(
  session: NormalizedSession,
  sessionKey: SessionKey,
  transcriptPath: string
): Promise<
  { written: string[]; current: string[]; filled: number } | undefined
> {
  const written = await readWrittenSourceRows(transcriptPath, sessionKey);
  if (written === undefined) return undefined;
  const current: string[] = [];
  let filled = 0;
  for (const row of await expectedSourceRows(session, sessionKey)) {
    const calls = resultCallIds(row.event.message.content);
    if (calls?.every((callId) => written.placeholderCalls.has(callId))) {
      filled += 1;
    } else {
      current.push(row.event.id);
    }
  }
  return { written: written.ids, current, filled };
}
