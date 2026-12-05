import {
  ExternalImportTagMetadataSchema,
  SESSION_TAG_EXTERNAL_IMPORT,
  SESSION_TAG_LOCAL_ONLY,
} from '@factory/common/session';
import {
  CompactionStateEventSchema,
  CompactionSummaryKind,
  ImportableMessageEventSchema,
  type LocallyPersistedContentBlock,
} from '@factory/common/session/jsonl';
import { SessionSettingsSchema } from '@factory/common/session/settings';
import { SessionSummaryEventSchema } from '@factory/common/session/summary';
import {
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { tryParseJson } from '@factory/utils/json';
import { isImportedMessageId } from '@factory/utils/session';

import { isImportedRecordId } from '../ids';
import { HEADER_READER_LIMIT_BYTES } from './constants';
import { PairProblem } from './enums';

import type { PairValidator } from './types';
import type { z } from 'zod';

type MessageRow = z.infer<typeof ImportableMessageEventSchema>;

const MAX_ROW_ID_LENGTH = 128;
const TOOL_CALL_ID_PATTERN = /^call_[0-9a-f]{24}$/;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const METADATA_KEYS: ReadonlySet<string> = new Set(
  Object.keys(ExternalImportTagMetadataSchema.shape)
);

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function blocksOf(row: MessageRow): LocallyPersistedContentBlock[] | undefined {
  return typeof row.message.content === 'string'
    ? undefined
    : row.message.content;
}

function toolUseIds(blocks: readonly LocallyPersistedContentBlock[]): string[] {
  return blocks.flatMap((block) =>
    block.type === 'tool_use' ? [block.id] : []
  );
}

function toolResultIds(
  blocks: readonly LocallyPersistedContentBlock[]
): string[] {
  return blocks.flatMap((block) =>
    block.type === 'tool_result' ? [block.tool_use_id] : []
  );
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** The rules of one message row on its own. */
function checkRowBlocks(row: MessageRow): PairProblem | undefined {
  const blocks = blocksOf(row);
  if (blocks === undefined || blocks.length === 0) return PairProblem.EmptyRow;
  const results = blocks.filter((block) => block.type === 'tool_result').length;
  if (row.message.role === MessageRole.User) {
    if (results > 0 && results !== blocks.length) return PairProblem.MixedRow;
  } else if (results > 0) {
    return PairProblem.MixedRow;
  }
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        if (block.text.trim() === '') return PairProblem.EmptyRow;
        break;
      case 'thinking':
        if (block.signature !== '' || block.signatureProvider !== 'unknown') {
          return PairProblem.SignatureKept;
        }
        break;
      case 'tool_use':
        if (
          !TOOL_CALL_ID_PATTERN.test(block.id) ||
          !TOOL_NAME_PATTERN.test(block.name) ||
          block.namespace !== undefined
        ) {
          return PairProblem.ToolCallInvalid;
        }
        break;
      case 'redacted_thinking':
        return PairProblem.SignatureKept;
      case 'document':
        return PairProblem.RowInvalid;
      default:
        break;
    }
  }
  return undefined;
}

/**
 * The row rules, checked one row at a time as the rows stream past: the
 * first row that breaks a rule of its own decides, and pairing, which looks
 * at the row before, counts only when no row does.
 */
function createRowChecker() {
  const ids = new Set<string>();
  let count = 0;
  let visibleCount = 0;
  let previousMs = Number.NEGATIVE_INFINITY;
  let previous: MessageRow | undefined;
  let previousCalls: string[] = [];
  let rowProblem: PairProblem | undefined;
  let pairingProblem: PairProblem | undefined;

  const checkRow = (
    row: MessageRow,
    index: number
  ): PairProblem | undefined => {
    const { role, visibility } = row.message;
    if (role !== MessageRole.User && role !== MessageRole.Assistant) {
      return PairProblem.RowInvalid;
    }
    if (
      !isImportedMessageId(row.id) ||
      row.id.length > MAX_ROW_ID_LENGTH ||
      ids.has(row.id)
    ) {
      return PairProblem.RowIdInvalid;
    }
    ids.add(row.id);
    const expectedParent = index === 0 ? undefined : previous?.id;
    if (row.seq !== index || row.parentId !== expectedParent) {
      return PairProblem.OrderInvalid;
    }
    if (!isIsoTimestamp(row.timestamp)) return PairProblem.TimestampInvalid;
    const ms = Date.parse(row.timestamp);
    if (ms < previousMs) return PairProblem.TimestampInvalid;
    previousMs = ms;
    if (
      visibility !== undefined &&
      (visibility !== MessageVisibility.UserOnly ||
        role !== MessageRole.Assistant)
    ) {
      return PairProblem.VisibilityInvalid;
    }
    return checkRowBlocks(row);
  };

  /** Every call is answered, in call order, by the row right after it, and every result has its call there. */
  const checkPairing = (row: MessageRow): PairProblem | undefined => {
    const blocks = blocksOf(row) ?? [];
    const results = toolResultIds(blocks);
    let problem: PairProblem | undefined;
    if (results.length > 0) {
      const calls =
        previous?.message.role === MessageRole.Assistant ? previousCalls : [];
      if (!sameList(calls, results)) problem = PairProblem.PairingInvalid;
    }
    if (previousCalls.length > 0) {
      const answers = row.message.role === MessageRole.User ? results : [];
      if (!sameList(previousCalls, answers)) {
        problem = PairProblem.PairingInvalid;
      }
    }
    previousCalls = toolUseIds(blocks);
    return problem;
  };

  return {
    add(row: MessageRow): void {
      const index = count++;
      if (row.message.visibility !== MessageVisibility.UserOnly) {
        visibleCount++;
      }
      rowProblem ??= checkRow(row, index);
      pairingProblem ??= checkPairing(row);
      previous = row;
    },
    count: () => count,
    visibleCount: () => visibleCount,
    last: () => previous,
    problem(): PairProblem | undefined {
      if (rowProblem) return rowProblem;
      // The last row has no row after it to answer its calls.
      return (
        pairingProblem ??
        (previousCalls.length > 0 ? PairProblem.PairingInvalid : undefined)
      );
    },
  };
}

function checkSidecar(sidecar: string): PairProblem | undefined {
  const parsed = tryParseJson(sidecar);
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Object.keys(parsed).join() !== 'tags' ||
    !SessionSettingsSchema.safeParse(parsed).success
  ) {
    return PairProblem.SidecarInvalid;
  }
  const tags = SessionSettingsSchema.parse(parsed).tags ?? [];
  const [marker, localOnly] = tags;
  if (
    tags.length !== 2 ||
    marker?.name !== SESSION_TAG_EXTERNAL_IMPORT ||
    !ExternalImportTagMetadataSchema.safeParse(marker.metadata).success ||
    Object.keys(marker.metadata ?? {}).some((key) => !METADATA_KEYS.has(key)) ||
    localOnly?.name !== SESSION_TAG_LOCAL_ONLY ||
    localOnly.metadata !== undefined
  ) {
    return PairProblem.SidecarTagsInvalid;
  }
  return undefined;
}

/**
 * The check a written pair must pass before it is kept. The production row
 * schema is applied to every row, but it looks at one row at a time and
 * accepts shapes that fail on continuation, so the file-level rules are
 * checked here: header size, order, ids, timestamps, pairing, the notice as
 * the last row and the anchor of the record that follows it, and the tags.
 * Each line is parsed and checked as it comes and then let go, so a large
 * transcript is never held whole; the record is only known to be the record
 * once no line follows it.
 */
export function createPairValidator(): PairValidator {
  let lineCount = 0;
  let framing = false;
  let header: { valid: boolean; bytes: number } | undefined;
  let hasPending = false;
  let pending: unknown;
  let recordInMiddle = false;
  let rowInvalid = false;
  const rows = createRowChecker();

  const middle = (value: unknown): void => {
    if (CompactionStateEventSchema.safeParse(value).success) {
      recordInMiddle = true;
    }
    if (rowInvalid) return;
    const row = ImportableMessageEventSchema.safeParse(value);
    if (!row.success) {
      rowInvalid = true;
      return;
    }
    rows.add(row.data);
  };

  return {
    line(text) {
      if (framing) return;
      lineCount++;
      const value =
        text.includes('\u2028') || text.includes('\u2029')
          ? undefined
          : tryParseJson(text);
      if (value === undefined) {
        framing = true;
        return;
      }
      if (header === undefined) {
        header = {
          valid: SessionSummaryEventSchema.safeParse(value).success,
          bytes: Buffer.byteLength(text, 'utf8'),
        };
        return;
      }
      if (hasPending) middle(pending);
      hasPending = true;
      pending = value;
    },
    finish(sidecar) {
      if (framing || header === undefined) return PairProblem.Framing;
      if (!header.valid) return PairProblem.HeaderInvalid;
      if (header.bytes >= HEADER_READER_LIMIT_BYTES) {
        return PairProblem.HeaderTooLarge;
      }
      if (lineCount < 3) return PairProblem.RecordNotLast;
      const recordLine = CompactionStateEventSchema.safeParse(pending);
      if (!recordLine.success || recordInMiddle) {
        return PairProblem.RecordNotLast;
      }
      const record = recordLine.data;
      if (
        record.summaryKind !==
          CompactionSummaryKind.ProviderSwitchSerialization ||
        !isImportedRecordId(record.id) ||
        record.summaryText.trim() === ''
      ) {
        return PairProblem.RecordInvalid;
      }
      if (rowInvalid) return PairProblem.RowInvalid;
      if (rows.count() < 2) return PairProblem.NoMessages;
      const rowProblem = rows.problem();
      if (rowProblem) return rowProblem;

      const notice = rows.last()!;
      const noticeBlocks = blocksOf(notice) ?? [];
      const noticeText = noticeBlocks[0];
      if (
        notice.message.role !== MessageRole.Assistant ||
        notice.message.visibility !== undefined ||
        noticeBlocks.length !== 1 ||
        noticeText?.type !== 'text' ||
        noticeText.text.trim() === ''
      ) {
        return PairProblem.NoticeInvalid;
      }
      if (
        record.anchorMessage?.id !== notice.id ||
        record.anchorMessage.index !== rows.count() - 1 ||
        record.timestamp !== notice.timestamp ||
        record.removedCount !== rows.visibleCount()
      ) {
        return PairProblem.AnchorInvalid;
      }
      return checkSidecar(sidecar);
    },
  };
}
