import {
  EXTERNAL_IMPORT_SOURCE_DISPLAY_NAMES,
  ExternalImportLossCode,
} from '@factory/droid-sdk-core/protocol/daemon';
import { MessageRole } from '@factory/droid-sdk-core/protocol/sessionV2';
import { tryScrubSecrets } from '@factory/utils/secretScrubber';

import { importedRowId } from '../ids';
import { MAX_DATE_MS, MONTH_NAMES, NOTICE_MESSAGE_KEY } from './constants';
import { truncateChars } from './cut';
import { RowOrigin } from './enums';

import type { LossCounts, SessionKey } from '../types';
import type { NormalizeStats, PreparedRow } from './types';
import type { ExternalImportSource } from '@factory/droid-sdk-core/protocol/daemon';

const SOURCE_MODEL_MAX_CHARS = 100;

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function sumLoss(loss: LossCounts, codes: ExternalImportLossCode[]): number {
  return codes.reduce((total, code) => total + (loss[code] ?? 0), 0);
}

function noticeDate(ms: number): string {
  const date = new Date(ms);
  return `${date.getUTCDate()} ${MONTH_NAMES[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/**
 * The text of the import notice. A model can read it on a path that does
 * not apply the record, so it describes and never instructs.
 */
export function importNoticeText(input: {
  source: ExternalImportSource;
  importedAtMs: number;
  stats: NormalizeStats;
  loss: LossCounts;
  sourceModel?: string;
  /** Set when the record left turns out. */
  coverage?: { keptTurns: number; totalTurns: number };
}): string {
  const { source, stats, loss } = input;
  const sentences = [
    `Imported from ${EXTERNAL_IMPORT_SOURCE_DISPLAY_NAMES[source]} on ${noticeDate(input.importedAtMs)}.`,
    `${plural(stats.messages, 'message', 'messages')} and ${plural(stats.toolCalls, 'tool call', 'tool calls')}.`,
  ];
  const images = sumLoss(loss, [
    ExternalImportLossCode.ImageDropped,
    ExternalImportLossCode.ImageTooLarge,
    ExternalImportLossCode.ImageUrlNotFetched,
    ExternalImportLossCode.LocalImageNotRead,
  ]);
  const attachments = sumLoss(loss, [
    ExternalImportLossCode.DocumentDropped,
    ExternalImportLossCode.AudioDropped,
  ]);
  const notCarried = [
    ...(stats.hadReasoning ||
    (loss[ExternalImportLossCode.EncryptedReasoningDropped] ?? 0) > 0
      ? ['thinking signatures']
      : []),
    ...(images > 0 ? [plural(images, 'image', 'images')] : []),
    ...(attachments > 0
      ? [plural(attachments, 'attachment', 'attachments')]
      : []),
  ];
  if (notCarried.length > 0) {
    sentences.push(`Not carried over: ${notCarried.join(', ')}.`);
  }
  if (stats.shortenedResults > 0) {
    sentences.push(
      stats.shortenedResults === 1
        ? '1 long tool result was shortened.'
        : `${stats.shortenedResults} long tool results were shortened.`
    );
  }
  const model = input.sourceModel
    ? tryScrubSecrets(input.sourceModel.trim())
    : undefined;
  if (model?.success && model.value !== '') {
    sentences.push(
      `Model used in ${EXTERNAL_IMPORT_SOURCE_DISPLAY_NAMES[source]}: ${truncateChars(model.value, SOURCE_MODEL_MAX_CHARS)}.`
    );
  }
  if (input.coverage) {
    sentences.push(
      `The model's record of this conversation covers ${input.coverage.keptTurns} of ${input.coverage.totalTurns} turns.`
    );
  }
  return sentences.join(' ');
}

/**
 * The import notice as the last message row: an ordinary assistant row the
 * model can see, timed one millisecond after the last source row so the
 * session keeps its place in date order, or at the last row's time when that
 * is the latest a date can hold.
 */
export function importNoticeRow(
  rows: readonly PreparedRow[],
  sessionKey: SessionKey,
  text: string
): PreparedRow {
  const previous = rows.at(-1);
  const lastMs = previous ? Date.parse(previous.event.timestamp) : 0;
  return {
    key: NOTICE_MESSAGE_KEY,
    origin: RowOrigin.Notice,
    event: {
      type: 'message',
      id: importedRowId(sessionKey, NOTICE_MESSAGE_KEY),
      ...(previous ? { parentId: previous.event.id } : {}),
      seq: rows.length,
      timestamp: new Date(Math.min(lastMs + 1, MAX_DATE_MS)).toISOString(),
      message: {
        role: MessageRole.Assistant,
        content: [{ type: 'text', text }],
      },
    },
  };
}
