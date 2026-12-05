import {
  ExternalImportReasonCode,
  ExternalImportSessionClass,
} from '@factory/droid-sdk-core/protocol/daemon';
import { isRecord } from '@factory/utils/json';

import {
  arrayField,
  numberField,
  objectField,
  parseTimeMs,
  stringField,
} from '../fields';
import {
  CODEX_COPIED_TURN_PREFIX,
  CODEX_COPY_MARKER,
  CODEX_INTERACTIVE_CUSTOM_SOURCES,
  CODEX_INTERNAL_SUBAGENTS,
  CODEX_SDK_ORIGINATORS,
} from './constants';

import type {
  CodexCopySigns,
  CodexHeaderClass,
  CodexHistoryBaseRef,
  CodexImportList,
  CodexRecord,
  CodexSessionMeta,
} from './types';

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}

function parseHistoryBase(value: unknown): CodexHistoryBaseRef | undefined {
  if (!isRecord(value)) return undefined;
  const rolloutId = nonEmpty(stringField(value, 'thread_id'));
  if (rolloutId === undefined) return undefined;
  const endOrdinalExclusive = numberField(value, 'end_ordinal_exclusive');
  const endByteOffset = numberField(value, 'end_byte_offset');
  return {
    rolloutId,
    ...(endOrdinalExclusive === undefined ? {} : { endOrdinalExclusive }),
    ...(endByteOffset === undefined ? {} : { endByteOffset }),
  };
}

export function parseSessionMeta(
  payload: Record<string, unknown>
): CodexSessionMeta {
  const source = payload.source;
  const subagent = isRecord(source) ? source.subagent : undefined;
  const spawn = isRecord(subagent)
    ? objectField(subagent, 'thread_spawn')
    : undefined;
  const parentThreadId =
    nonEmpty(stringField(payload, 'parent_thread_id')) ??
    (spawn ? nonEmpty(stringField(spawn, 'parent_thread_id')) : undefined);
  const historyBase = parseHistoryBase(payload.history_base);
  const meta: CodexSessionMeta = {
    source,
    hasSource: source !== undefined && source !== null,
    threadSource: payload.thread_source,
    hasThreadSource:
      payload.thread_source !== undefined && payload.thread_source !== null,
    attachedThread: payload.attached_thread === true,
  };
  const id = nonEmpty(stringField(payload, 'id'));
  if (id !== undefined) meta.id = id;
  const timestampMs = parseTimeMs(payload.timestamp);
  if (timestampMs !== undefined) meta.timestampMs = timestampMs;
  const cwd = nonEmpty(stringField(payload, 'cwd'));
  if (cwd !== undefined) meta.cwd = cwd;
  const originator = nonEmpty(stringField(payload, 'originator'));
  if (originator !== undefined) meta.originator = originator;
  const forkedFromId = nonEmpty(stringField(payload, 'forked_from_id'));
  if (forkedFromId !== undefined) meta.forkedFromId = forkedFromId;
  if (parentThreadId !== undefined) meta.parentThreadId = parentThreadId;
  const historyMode = nonEmpty(stringField(payload, 'history_mode'));
  if (historyMode !== undefined) meta.historyMode = historyMode;
  if (historyBase) meta.historyBase = historyBase;
  return meta;
}

const SUBAGENT: CodexHeaderClass = {
  class: ExternalImportSessionClass.Subagent,
  skipReason: ExternalImportReasonCode.Subagent,
};
const INTERNAL: CodexHeaderClass = {
  class: ExternalImportSessionClass.Internal,
  skipReason: ExternalImportReasonCode.InternalHelper,
};

/**
 * Classification rows 2 to 7: threads that are never imported, whatever
 * else the thread shows. Undefined when none matches.
 */
export function helperThreadClass(
  meta: CodexSessionMeta
): CodexHeaderClass | undefined {
  const { source } = meta;
  const subagent = isRecord(source) ? source.subagent : undefined;
  // Row 2, a review: its result is already in the reviewed thread.
  if (subagent === 'review') return SUBAGENT;
  if (isRecord(subagent) && 'thread_spawn' in subagent) return SUBAGENT;
  if (
    (typeof subagent === 'string' && CODEX_INTERNAL_SUBAGENTS.has(subagent)) ||
    (isRecord(subagent) && 'other' in subagent)
  ) {
    return INTERNAL;
  }
  if (isRecord(source) && 'internal' in source) return INTERNAL;
  if (meta.hasThreadSource && meta.threadSource !== 'user') {
    return meta.threadSource === 'subagent' ? SUBAGENT : INTERNAL;
  }
  if (meta.attachedThread) return SUBAGENT;
  return undefined;
}

/** Classification rows 8 to 13, for a thread that is neither a helper nor a copy. */
export function clientClass(
  meta: CodexSessionMeta
): ExternalImportSessionClass {
  const { source, originator } = meta;
  if (source === 'exec' || source === 'mcp') {
    return ExternalImportSessionClass.Automated;
  }
  if (originator !== undefined && CODEX_SDK_ORIGINATORS.has(originator)) {
    return ExternalImportSessionClass.Automated;
  }
  if (!meta.hasSource || source === 'cli' || source === 'vscode') {
    return ExternalImportSessionClass.User;
  }
  if (isRecord(source)) {
    const custom = source.custom;
    if (
      Object.keys(source).length === 1 &&
      typeof custom === 'string' &&
      CODEX_INTERACTIVE_CUSTOM_SOURCES.has(custom)
    ) {
      return ExternalImportSessionClass.User;
    }
  }
  return ExternalImportSessionClass.UnknownClient;
}

function isTurnStart(record: CodexRecord): boolean {
  if (record.type !== 'event_msg') return false;
  const type = record.payload.type;
  return type === 'task_started' || type === 'turn_started';
}

function isMarker(record: CodexRecord): boolean {
  if (record.type !== 'event_msg') return false;
  const { payload } = record;
  if (payload.type === 'agent_message') {
    return payload.message === CODEX_COPY_MARKER;
  }
  if (payload.type !== 'item_completed') return false;
  const item = objectField(payload, 'item');
  if (!item || item.type !== 'AgentMessage') return false;
  const content = arrayField(item, 'content');
  if (content.length !== 1) return false;
  const [part] = content;
  return isRecord(part) && part.text === CODEX_COPY_MARKER;
}

/**
 * Classification row 1: Codex's ledger lists the thread, the first turn
 * carries the importer's turn-id prefix, or the marker message is present.
 * Each sign is tested whatever the others say.
 */
export function copySigns(
  records: readonly CodexRecord[],
  threadId: string,
  importList: CodexImportList
): CodexCopySigns {
  const firstTurn = records.find(isTurnStart);
  const turnId = firstTurn ? stringField(firstTurn.payload, 'turn_id') : '';
  return {
    listed: importList.byThread.has(threadId),
    turnPrefix: turnId?.startsWith(CODEX_COPIED_TURN_PREFIX) === true,
    marker: records.some(isMarker),
  };
}

export function isCopy(signs: CodexCopySigns): boolean {
  return signs.listed || signs.turnPrefix || signs.marker;
}

/**
 * Whether the last turn has not ended. Without any turn record (files from
 * before turns were written) the thread counts as open, so that its age
 * alone decides.
 */
export function lastTurnOpen(records: readonly CodexRecord[]): boolean {
  let open: boolean | undefined;
  for (const record of records) {
    if (isTurnStart(record)) {
      open = true;
    } else if (record.type === 'event_msg') {
      const type = record.payload.type;
      if (
        type === 'task_complete' ||
        type === 'turn_complete' ||
        type === 'turn_aborted'
      ) {
        open = false;
      }
    }
  }
  return open ?? true;
}
