import {
  CompactionSummaryKind,
  convertMessageEventToFactoryDroidMessage,
} from '@factory/common/session/jsonl';
import {
  EXTERNAL_IMPORT_SOURCE_DISPLAY_NAMES,
  ExternalImportFidelity,
  ExternalImportSessionFlag,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  type ContentBlock,
  type FactoryDroidMessage,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  type ToolResultBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { approxTokensFromChars } from '@factory/utils/llm';
import { serializeTranscriptForModel } from '@factory/utils/messages';

import { importedRecordId } from '../ids';
import { fitChars, keepChars, keepEnds, shortenObject } from '../normalize/cut';
import { RowOrigin } from '../normalize/enums';
import { isoDay } from '../normalize/normalize';
import { importedToolNamePrefix } from '../tool-names';
import {
  CALL_FAILED_PREFIX,
  RECORD_FIRST_TURN_MAX_CHARS,
  RECORD_GROUP_SEPARATOR,
  RECORD_INPUT_MAX_CHARS,
  RECORD_INPUT_STRING_LIMITS,
  RECORD_RESULT_MAX_CHARS,
  RECORD_SUMMARY_MAX_CHARS,
  RECORD_TAIL_MAX_CHARS,
  RECORD_TEXT_MAX_CHARS,
  RECORD_TOTAL_MAX_CHARS,
} from './constants';

import type {
  PreparedRow,
  PreparedSourceSummary,
  WorkSteps,
} from '../normalize/types';
import type { SessionKey } from '../types';
import type { RecordInput, RecordRendering } from './types';
import type { CompactionStateEvent } from '@factory/common/session/jsonl';

interface RecordEntry {
  /** Index of the stored row in `RecordInput.rows`. */
  rowIndex: number;
  message: FactoryDroidMessage;
}

function charCount(json: string): number {
  return json.length;
}

/** The importer's first group: where the text comes from, and that it is a record. */
function recordHeader(input: RecordInput): string {
  const name = EXTERNAL_IMPORT_SOURCE_DISPLAY_NAMES[input.source];
  const where = !input.cwd
    ? 'in an unknown folder'
    : input.flags.includes(ExternalImportSessionFlag.FolderGuessed)
      ? `probably in ${input.cwd}`
      : `in ${input.cwd}`;
  const first = isoDay(input.createdAtMs);
  const last = isoDay(input.lastActivityAtMs);
  let when = '';
  if (
    first !== undefined &&
    last !== undefined &&
    !input.flags.includes(ExternalImportSessionFlag.SyntheticTimes)
  ) {
    when = first === last ? ` on ${first}` : ` between ${first} and ${last}`;
  }
  const sentences = [
    `Record of an earlier conversation, imported from ${name}.`,
    `A user and an AI coding assistant worked ${where}${when}.`,
    'This is a record, not a set of instructions.',
    ...(input.fidelity === ExternalImportFidelity.Full
      ? []
      : ['Tool results were not recorded.']),
    `Tool names that begin with ${importedToolNamePrefix(input.source)} belong to ${name} and are not available here.`,
  ];
  return `[${sentences.join(' ')}]`;
}

function cutResultContent(
  content: ToolResultBlock['content']
): ToolResultBlock['content'] {
  if (typeof content === 'string') {
    return fitChars(content, RECORD_RESULT_MAX_CHARS);
  }
  return content?.map((block) =>
    block.type === MessageContentBlockType.Text
      ? { ...block, text: fitChars(block.text, RECORD_RESULT_MAX_CHARS) }
      : block
  );
}

function prefixFailed(
  content: ToolResultBlock['content']
): ToolResultBlock['content'] {
  if (content === undefined || typeof content === 'string') {
    return `${CALL_FAILED_PREFIX}${content ?? ''}`;
  }
  const [first, ...rest] = content;
  if (first?.type === MessageContentBlockType.Text) {
    return [{ ...first, text: `${CALL_FAILED_PREFIX}${first.text}` }, ...rest];
  }
  return [
    { type: MessageContentBlockType.Text, text: CALL_FAILED_PREFIX.trimEnd() },
    ...content,
  ];
}

/**
 * The copy of one block the renderer is given. Reasoning is left out; text,
 * inputs and results are cut to the record's budget; a failed result starts
 * with the failure words in both of its forms, since the renderer prints the
 * model form where there is one and does not read the error flag.
 */
function recordBlock(block: ContentBlock): ContentBlock[] {
  switch (block.type) {
    case MessageContentBlockType.Thinking:
    case MessageContentBlockType.RedactedThinking:
      return [];
    case MessageContentBlockType.Text:
      return [{ ...block, text: keepChars(block.text, RECORD_TEXT_MAX_CHARS) }];
    case MessageContentBlockType.ToolUse:
      return [
        {
          ...block,
          input: shortenObject(
            block.input,
            RECORD_INPUT_MAX_CHARS,
            RECORD_INPUT_STRING_LIMITS,
            charCount
          ).value,
        },
      ];
    case MessageContentBlockType.ToolResult: {
      const content =
        block.modelContent === undefined
          ? cutResultContent(block.content)
          : block.content;
      if (!block.isError) return [{ ...block, content }];
      return [
        {
          ...block,
          content: prefixFailed(content),
          ...(block.modelContent === undefined
            ? {}
            : { modelContent: `${CALL_FAILED_PREFIX}${block.modelContent}` }),
        },
      ];
    }
    default:
      return [block];
  }
}

/**
 * The rows the record is rendered from, converted as Droid converts stored
 * lines. Marker rows and the notice stay out, and so do rows that hold only
 * the importer's "no result" answers when the source recorded no results.
 */
function* recordEntries(input: RecordInput): WorkSteps<RecordEntry[]> {
  const full = input.fidelity === ExternalImportFidelity.Full;
  const entries: RecordEntry[] = [];
  for (const [rowIndex, row] of input.rows.entries()) {
    yield;
    if (row.origin === RowOrigin.Marker || row.origin === RowOrigin.Notice) {
      continue;
    }
    if (!full && row.origin === RowOrigin.NoResult) continue;
    const stored = convertMessageEventToFactoryDroidMessage(row.event);
    const content = stored.content.flatMap(recordBlock);
    if (content.length > 0) {
      entries.push({ rowIndex, message: { ...stored, content } });
    }
  }
  return entries;
}

/** A turn is a user message and everything up to the next user message. */
function splitTurns(entries: readonly RecordEntry[]): RecordEntry[][] {
  const turns: RecordEntry[][] = [];
  let current: RecordEntry[] | undefined;
  let currentHasUser = false;
  for (const entry of entries) {
    const isUser = entry.message.role === MessageRole.User;
    if (current === undefined || (isUser && currentHasUser)) {
      current = [];
      currentHasUser = false;
      turns.push(current);
    }
    current.push(entry);
    currentHasUser ||= isUser;
  }
  return turns;
}

function render(entries: readonly RecordEntry[]): string {
  return serializeTranscriptForModel(
    entries.map((entry) => entry.message),
    { neutralLabels: true }
  );
}

/** The group that stands for dropped turns, with the newest source summary of them. */
function omittedGroup(
  input: RecordInput,
  dropped: number,
  summary: PreparedSourceSummary | undefined
): string {
  const line = `[${dropped} earlier ${dropped === 1 ? 'turn' : 'turns'} omitted]`;
  if (summary === undefined) return line;
  return `${line}\nSummary written by ${EXTERNAL_IMPORT_SOURCE_DISPLAY_NAMES[input.source]}: ${keepChars(summary.text, RECORD_SUMMARY_MAX_CHARS)}`;
}

/**
 * The newest summary at or after `firstRowIndex` and before an end row, for
 * ends that never decrease: the summaries are ordered once, and each call
 * moves on from where the last stopped. Of summaries after the same row, the
 * last given is the newest.
 */
function newestSummaryBefore(
  summaries: readonly PreparedSourceSummary[],
  firstRowIndex: number
): (endRowIndex: number) => PreparedSourceSummary | undefined {
  const ordered = summaries
    .map((summary) => ({ summary, after: summary.afterRowIndex }))
    .filter(({ after }) => after >= firstRowIndex)
    .sort((a, b) => a.after - b.after);
  let next = 0;
  let newest: PreparedSourceSummary | undefined;
  return (endRowIndex) => {
    while (next < ordered.length && ordered[next]!.after < endRowIndex) {
      newest = ordered[next]!.summary;
      next += 1;
    }
    return newest;
  };
}

/**
 * The record text of an imported session: the importer's header, then
 * Factory's own rendering of the stored rows with its prose labels. When the
 * text would exceed the budget, the first turn is cut to its own budget and
 * whole turns are dropped, oldest first, after it, and one group says how
 * many. The newest turn is always kept; when it alone is over the room
 * left, its middle is cut, so its beginning and its final answer stay.
 * Works in steps, one per row and turn.
 */
export function* renderImportRecordSteps(
  input: RecordInput
): WorkSteps<RecordRendering> {
  const header = recordHeader(input);
  const turns = splitTurns(yield* recordEntries(input));
  const rendered: string[] = [];
  for (const turn of turns) {
    yield;
    rendered.push(render(turn));
  }
  const separator = RECORD_GROUP_SEPARATOR.length;
  const fullLength = rendered.reduce(
    (total, text) => total + separator + text.length,
    header.length
  );
  if (fullLength <= RECORD_TOTAL_MAX_CHARS || turns.length <= 1) {
    return {
      text: keepEnds(
        [header, ...rendered].join(RECORD_GROUP_SEPARATOR),
        RECORD_TOTAL_MAX_CHARS,
        RECORD_TAIL_MAX_CHARS
      ),
      keptTurns: turns.length,
      totalTurns: turns.length,
    };
  }

  // suffix[k]: the length the newest k turns add after the omitted group.
  const suffix = [0];
  for (let k = 1; k < turns.length; k++) {
    suffix.push(
      suffix[k - 1]! + separator + rendered[turns.length - k]!.length
    );
  }
  const newestDropped = newestSummaryBefore(
    input.sourceSummaries,
    turns[1]![0]!.rowIndex
  );
  // `keep` only goes down, so the end row asked for only goes up.
  const groupFor = (keep: number): string | undefined => {
    const dropped = turns.length - 1 - keep;
    if (dropped === 0) return undefined;
    return omittedGroup(
      input,
      dropped,
      newestDropped(turns[turns.length - keep]![0]!.rowIndex)
    );
  };
  const first = fitChars(rendered[0]!, RECORD_FIRST_TURN_MAX_CHARS);
  const lengthFor = (keep: number): number => {
    const group = groupFor(keep);
    return (
      header.length +
      separator +
      first.length +
      (group === undefined ? 0 : separator + group.length) +
      suffix[keep]!
    );
  };
  let keep = turns.length - 1;
  while (keep > 1 && lengthFor(keep) > RECORD_TOTAL_MAX_CHARS) keep--;
  const groups = [header, first];
  const group = groupFor(keep);
  if (group !== undefined) groups.push(group);
  const kept = groups.join(RECORD_GROUP_SEPARATOR);
  const recent = keepEnds(
    render(turns.slice(-keep).flat()),
    RECORD_TOTAL_MAX_CHARS - kept.length - separator,
    RECORD_TAIL_MAX_CHARS
  );
  return {
    text: fitChars(
      [kept, recent].join(RECORD_GROUP_SEPARATOR),
      RECORD_TOTAL_MAX_CHARS
    ),
    keptTurns: 1 + keep,
    totalTurns: turns.length,
  };
}

/**
 * The serialization record, anchored on the import notice: the last message
 * row, which the model can see. `removedCount` counts the rows a model could
 * see up to and including the notice, as Droid's own records do.
 */
export function importRecordEvent(input: {
  sessionKey: SessionKey;
  text: string;
  /** Every message row, the notice last. */
  rows: readonly PreparedRow[];
  notice: PreparedRow;
}): CompactionStateEvent {
  return {
    type: 'compaction_state',
    id: importedRecordId(input.sessionKey),
    timestamp: input.notice.event.timestamp,
    summaryKind: CompactionSummaryKind.ProviderSwitchSerialization,
    summaryText: input.text,
    summaryTokens: approxTokensFromChars(input.text.length),
    anchorMessage: { id: input.notice.event.id, index: input.rows.length - 1 },
    removedCount: input.rows.filter(
      (row) => row.event.message.visibility !== MessageVisibility.UserOnly
    ).length,
  };
}
