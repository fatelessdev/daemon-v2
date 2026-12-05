import { join } from 'node:path';

import {
  ExternalImportReasonCode,
  ExternalImportSource,
} from '@factory/droid-sdk-core/protocol/daemon';
import { isRecord, tryParseJson } from '@factory/utils/json';

import { NormalizedMessageKind, NormalizedPartType } from '../../enums';
import { SourceReadRefusal } from '../../errors';
import { sessionKeyOf, sha256Hex } from '../../ids';
import { cleanUserText, normalizeForComparison } from '../cursor/text';
import { numberField, stringField } from '../fields';
import {
  CODEX_COPY_CLAUDE_CODE_TAGS,
  CODEX_IMPORT_LIST_FILE,
  CODEX_SIDE_FILE_MAX_BYTES,
} from './constants';
import { CodexImportListState } from './enums';

import type {
  CopyListing,
  ImporterHost,
  NormalizedMessage,
  SourceRoot,
} from '../../types';
import type {
  CodexCopyOrigin,
  CodexImportList,
  CodexImportRecord,
} from './types';

const WINDOWS_VERBATIM_PREFIX = '\\\\?\\';
const UUID_JSONL =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl$/;
const CLAUDE_CODE_BLOCK = new RegExp(
  `<(${CODEX_COPY_CLAUDE_CODE_TAGS.map((tag) => tag.replace(/[-_]/g, '\\$&')).join('|')})(?:\\s[^>]*)?>[\\s\\S]*?</\\1>`,
  'g'
);

function unusable(): CodexImportList {
  return { state: CodexImportListState.Unusable, byThread: new Map() };
}

/**
 * Codex's own ledger of the conversations it imported from other tools, in
 * one of four states. A file that cannot be used counts as absent; nothing
 * of its text is ever logged.
 */
export async function readCodexImportList(
  host: ImporterHost,
  root: SourceRoot
): Promise<CodexImportList> {
  const path = join(root.path, CODEX_IMPORT_LIST_FILE);
  let bytes: Buffer;
  try {
    const entry = await host.readSource.stat(root, path);
    if (!entry.isFile || entry.sizeBytes > CODEX_SIDE_FILE_MAX_BYTES) {
      return unusable();
    }
    bytes = await host.readSource.readFile(root, path, {
      maxBytes: CODEX_SIDE_FILE_MAX_BYTES,
    });
  } catch (error) {
    if (
      error instanceof SourceReadRefusal &&
      error.reason !== ExternalImportReasonCode.Cancelled
    ) {
      return error.reason === ExternalImportReasonCode.NotFound
        ? { state: CodexImportListState.Absent, byThread: new Map() }
        : unusable();
    }
    throw error;
  }
  const parsed = tryParseJson(bytes.toString('utf8'));
  if (!isRecord(parsed)) return unusable();
  const records = parsed.records;
  if (!Array.isArray(records)) return unusable();
  const byThread = new Map<string, CodexImportRecord>();
  for (const record of records) {
    const threadId = isRecord(record)
      ? stringField(record, 'imported_thread_id')
      : undefined;
    const sourcePath = isRecord(record)
      ? stringField(record, 'source_path')
      : undefined;
    if (!isRecord(record) || !threadId || !sourcePath) continue;
    const title = stringField(record, 'title')?.trim();
    const importedAt = numberField(record, 'imported_at');
    byThread.set(threadId, {
      threadId,
      sourcePath,
      ...(title ? { title } : {}),
      ...(importedAt === undefined ? {} : { importedAtMs: importedAt * 1000 }),
    });
  }
  return {
    state:
      records.length === 0
        ? CodexImportListState.NoRecords
        : CodexImportListState.Records,
    byThread,
  };
}

/** A ledger `source_path` without Windows' verbatim prefix. */
function plainSourcePath(sourcePath: string): string {
  return sourcePath.startsWith(WINDOWS_VERBATIM_PREFIX)
    ? sourcePath.slice(WINDOWS_VERBATIM_PREFIX.length)
    : sourcePath;
}

/**
 * The tool and session key a ledger path names, by the path alone: a path
 * through `agent-transcripts` is a Cursor transcript, a `<uuid>.jsonl`
 * directly inside a folder under `projects` is a Claude Code session.
 */
/** What Codex's list says of a copy; `record` is the thread's own record, never a parent's. */
export function copyListingOf(
  record: CodexImportRecord | undefined
): CopyListing {
  return {
    named: record !== undefined,
    ...(record?.importedAtMs === undefined
      ? {}
      : { importedAtMs: record.importedAtMs }),
  };
}

export function copyOriginOf(sourcePath: string): CodexCopyOrigin {
  const path = plainSourcePath(sourcePath);
  const parts = path.split(/[\\/]+/).filter((part) => part !== '');
  const name = parts.at(-1) ?? '';
  if (parts.includes('agent-transcripts') && name.endsWith('.jsonl')) {
    return {
      tool: ExternalImportSource.Cursor,
      key: sessionKeyOf(ExternalImportSource.Cursor, name.slice(0, -6)),
      path,
    };
  }
  if (parts.at(-3) === 'projects' && name.endsWith('.jsonl')) {
    const uuid = UUID_JSONL.exec(name)?.[1];
    return {
      tool: ExternalImportSource.ClaudeCode,
      ...(uuid
        ? { key: sessionKeyOf(ExternalImportSource.ClaudeCode, uuid) }
        : {}),
    };
  }
  return {};
}

/**
 * A copy's user text in the form its title, first-message hash and `empty`
 * test use: the tag rules of the tool the copy came from (both when it is
 * not known), whitespace collapsed. The copy's own text keeps its tags.
 */
export function comparableCopyText(
  text: string,
  tool: CodexCopyOrigin['tool']
): string {
  let cleaned = text;
  if (tool !== ExternalImportSource.Cursor) {
    cleaned = cleaned.replace(CLAUDE_CODE_BLOCK, '');
  }
  if (tool !== ExternalImportSource.ClaudeCode) {
    cleaned = cleanUserText(cleaned).text;
  }
  return normalizeForComparison(cleaned);
}

/**
 * What the comparison of several copies of one original looks at: each
 * user and assistant message as its role and the SHA-256 of its text in
 * comparison form, in order.
 */
export function copyComparisonList(
  messages: readonly NormalizedMessage[]
): string[] {
  const list: string[] = [];
  for (const message of messages) {
    if (
      message.kind !== NormalizedMessageKind.User &&
      message.kind !== NormalizedMessageKind.Assistant
    ) {
      continue;
    }
    const text = message.parts
      .map((part) => (part.type === NormalizedPartType.Text ? part.text : ''))
      .join('\n');
    list.push(`${message.kind}:${sha256Hex(normalizeForComparison(text))}`);
  }
  return list;
}

/** Copy X is contained in copy Y when X's list is a beginning of Y's. */
export function isCopyContainedIn(
  shorter: readonly string[],
  longer: readonly string[]
): boolean {
  return (
    shorter.length <= longer.length &&
    shorter.every((entry, index) => longer[index] === entry)
  );
}
