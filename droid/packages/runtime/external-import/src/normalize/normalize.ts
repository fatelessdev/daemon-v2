import {
  EXTERNAL_IMPORT_SOURCE_DISPLAY_NAMES,
  ExternalImportLossCode,
  ExternalImportSessionFlag,
  ExternalImportSource,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { isRecord, tryParseJson } from '@factory/utils/json';
import { tryScrubSecrets } from '@factory/utils/secretScrubber';

import { NormalizedMessageKind, NormalizedPartType } from '../enums';
import { importedRowId, importedToolCallId } from '../ids';
import { disambiguatedImportedToolName, importedToolName } from '../tool-names';
import {
  MAX_DATE_MS,
  MAX_IMAGE_BYTES,
  MAX_STORED_INPUT_DEPTH,
  MAX_STORED_VALUE_BYTES,
  MODEL_CONTENT_MAX_CHARS,
  SCRUB_FAILED_TEXT,
  STORED_INPUT_STRING_LIMITS,
  SYNTHETIC_MARKER_KEY_PATTERN,
  TITLE_MAX_CHARS,
  TOO_DEEP_INPUT_TEXT,
} from './constants';
import {
  exceedsDepth,
  fitChars,
  fitUtf8Bytes,
  mapStrings,
  shortenObject,
  truncateChars,
} from './cut';
import { RowOrigin } from './enums';
import { runSteps } from './steps';

import type {
  ImagePart,
  LossCounts,
  NormalizedSession,
  SessionKey,
  ToolCallPart,
  ToolResultPart,
} from '../types';
import type {
  NormalizedTranscript,
  NormalizeStats,
  PreparedRow,
  PreparedSourceSummary,
  WorkSteps,
} from './types';
import type {
  LocallyPersistedContentBlock,
  LocallyPersistedImageBlock,
  LocallyPersistedTextBlock,
  LocallyPersistedToolResultBlock,
  LocallyPersistedToolUseBlock,
} from '@factory/common/session/jsonl';

interface DraftRow {
  key: string;
  origin: RowOrigin;
  atMs: number;
  role: MessageRole.User | MessageRole.Assistant;
  content: LocallyPersistedContentBlock[];
  userOnly?: boolean;
}

interface FoundResult {
  part: ToolResultPart;
  key: string;
  atMs: number;
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** Whether a time is one a `Date` can hold; `toISOString` throws on any other. */
export function isDateMs(ms: number): boolean {
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS;
}

/** The UTC calendar day of a time, as `YYYY-MM-DD`. */
export function isoDay(ms: number): string | undefined {
  return isDateMs(ms) ? new Date(ms).toISOString().slice(0, 10) : undefined;
}

export function addLoss(
  loss: LossCounts,
  code: ExternalImportLossCode,
  by = 1
): void {
  if (by > 0) loss[code] = (loss[code] ?? 0) + by;
}

/** A tool input as Factory stores one: a JSON object. */
function wrapInput(input: unknown): Record<string, unknown> {
  if (isRecord(input)) return input;
  if (input === undefined) return {};
  if (typeof input === 'string') return { raw: input };
  return { raw: JSON.stringify(input) ?? String(input) };
}

/** The text of the result written for calls the source recorded none for. */
export function noResultText(source: ExternalImportSource): string {
  return `No result was recorded in ${EXTERNAL_IMPORT_SOURCE_DISPLAY_NAMES[source]}`;
}

/** The text of a marker row, written where the source compacted its history. */
export function markerText(source: ExternalImportSource): string {
  return `Earlier messages were summarised at this point in ${EXTERNAL_IMPORT_SOURCE_DISPLAY_NAMES[source]}.`;
}

/**
 * Turns one adapter's intermediate form into Factory message rows: calls
 * paired with their results in the row right after them, results without a
 * call dropped, calls without a result answered with a fixed text, prefixed
 * tool names, deterministic row and call ids, bounded sizes, masked secrets,
 * unsigned reasoning, marker rows, and timestamps that never decrease. The
 * import notice is added later, once the record says how many turns it covers.
 *
 * Works in steps, one per message and row; {@link normalizeSession} runs
 * them at once.
 */
export function* normalizeSessionSteps(
  session: NormalizedSession,
  sessionKey: SessionKey
): WorkSteps<NormalizedTranscript> {
  const { source } = session;
  const loss: LossCounts = { ...session.loss };
  const stats: NormalizeStats = {
    messages: 0,
    toolCalls: 0,
    shortenedResults: 0,
    hadReasoning: false,
  };
  let scrubFailed = false;
  const scrub = (text: string): string => {
    const result = tryScrubSecrets(text);
    if (!result.success) {
      scrubFailed = true;
      addLoss(loss, ExternalImportLossCode.ScrubFailed);
      return SCRUB_FAILED_TEXT;
    }
    return result.value;
  };

  const imageBlock = (part: ImagePart): LocallyPersistedImageBlock[] => {
    if (Buffer.byteLength(part.base64, 'base64') > MAX_IMAGE_BYTES) {
      addLoss(loss, ExternalImportLossCode.ImageTooLarge);
      return [];
    }
    return [
      {
        type: 'image',
        source: {
          type: 'base64',
          data: part.base64,
          media_type: part.mediaType,
        },
      },
    ];
  };

  const textBlock = (text: string): LocallyPersistedTextBlock[] =>
    text.trim() === '' ? [] : [{ type: 'text', text: scrub(text) }];

  const storedNames = new Set<string>();
  const assignedNames = new Map<string, string>();
  const toolName = (part: ToolCallPart): string => {
    const sourceName = part.namespace
      ? `${part.namespace}__${part.name}`
      : part.name;
    const assigned = assignedNames.get(sourceName);
    if (assigned !== undefined) return assigned;
    const prefixed = importedToolName(source, sourceName);
    let name = prefixed.name;
    // A collision name can itself be taken, by a source tool of that very
    // name; each further attempt hashes a new seed.
    for (let attempt = 0; storedNames.has(name); attempt += 1) {
      name = disambiguatedImportedToolName(
        source,
        sourceName,
        attempt === 0 ? sourceName : `${sourceName}\0${attempt}`
      );
    }
    storedNames.add(name);
    assignedNames.set(sourceName, name);
    if (prefixed.shortened || name !== prefixed.name) {
      addLoss(loss, ExternalImportLossCode.ToolNameShortened);
    }
    return name;
  };

  const toolInput = (input: unknown): Record<string, unknown> => {
    // Nothing of such an input is kept, so nothing unscanned is stored.
    if (exceedsDepth(input, MAX_STORED_INPUT_DEPTH)) {
      addLoss(loss, ExternalImportLossCode.ValueCut);
      return { raw: TOO_DEEP_INPUT_TEXT };
    }
    const leaves = mapStrings(wrapInput(input), scrub);
    // A value is often a secret only by its key (`"password": "…"`), which a
    // scan of the value alone cannot see; the scan of the JSON can, and masks
    // inside string values so the JSON still parses.
    const masked = scrub(JSON.stringify(leaves));
    const reparsed = tryParseJson(masked);
    const scrubbed = isRecord(reparsed) ? reparsed : { raw: masked };
    const { value, cut } = shortenObject(
      scrubbed,
      MAX_STORED_VALUE_BYTES,
      STORED_INPUT_STRING_LIMITS,
      utf8Bytes
    );
    if (cut) addLoss(loss, ExternalImportLossCode.ValueCut);
    return value;
  };

  const resultBlock = (
    toolUseId: string,
    part: ToolResultPart
  ): LocallyPersistedToolResultBlock => {
    const scrubbed = scrub(part.text);
    const text = fitUtf8Bytes(scrubbed, MAX_STORED_VALUE_BYTES);
    let shortened = text !== scrubbed;
    if (shortened) addLoss(loss, ExternalImportLossCode.ValueCut);
    const images = (part.images ?? []).flatMap(imageBlock);
    const block: LocallyPersistedToolResultBlock = {
      type: 'tool_result',
      tool_use_id: toolUseId,
      content:
        images.length === 0
          ? text
          : [
              ...(text === '' ? [] : [{ type: 'text' as const, text }]),
              ...images,
            ],
      ...(part.isError ? { is_error: true } : {}),
    };
    if (text.length > MODEL_CONTENT_MAX_CHARS) {
      block.model_content = fitChars(text, MODEL_CONTENT_MAX_CHARS);
      shortened = true;
    }
    if (shortened) stats.shortenedResults++;
    return block;
  };

  // Results are paired by the source's call id wherever they appear, so a
  // result recorded late or out of order still lands right after its call.
  const results = new Map<string, FoundResult>();
  let resultCount = 0;
  for (const message of session.messages) {
    if (message.kind !== NormalizedMessageKind.ToolResults) continue;
    for (const part of message.results) {
      resultCount++;
      if (!results.has(part.sourceCallId)) {
        results.set(part.sourceCallId, {
          part,
          key: message.key,
          atMs: message.atMs,
        });
      }
    }
  }
  const pairable = results.size;

  const drafts: DraftRow[] = [];
  const usedKeys = new Set<string>();
  const push = (draft: DraftRow): void => {
    drafts.push(draft);
    usedKeys.add(draft.key);
  };
  const rowOfKey = new Map<string, number>();

  for (const message of session.messages) {
    yield;
    switch (message.kind) {
      case NormalizedMessageKind.User: {
        const content = message.parts.flatMap(
          (part): LocallyPersistedContentBlock[] =>
            part.type === NormalizedPartType.Text
              ? textBlock(part.text)
              : imageBlock(part)
        );
        if (content.length > 0) {
          stats.messages++;
          push({
            key: message.key,
            origin: RowOrigin.Source,
            atMs: message.atMs,
            role: MessageRole.User,
            content,
          });
        }
        break;
      }
      case NormalizedMessageKind.Assistant: {
        const calls: { sourceCallId: string; toolUseId: string }[] = [];
        const content = message.parts.flatMap(
          (part, blockIndex): LocallyPersistedContentBlock[] => {
            switch (part.type) {
              case NormalizedPartType.Text:
                return textBlock(part.text);
              case NormalizedPartType.Reasoning: {
                if (part.text.trim() === '') return [];
                stats.hadReasoning = true;
                return [
                  {
                    type: 'thinking',
                    thinking: scrub(part.text),
                    signature: '',
                    signatureProvider: 'unknown',
                  },
                ];
              }
              case NormalizedPartType.ToolCall: {
                const toolUseId = importedToolCallId(
                  sessionKey,
                  message.key,
                  blockIndex
                );
                calls.push({ sourceCallId: part.sourceCallId, toolUseId });
                stats.toolCalls++;
                const block: LocallyPersistedToolUseBlock = {
                  type: 'tool_use',
                  id: toolUseId,
                  name: toolName(part),
                  input: toolInput(part.input),
                };
                return [block];
              }
              default: {
                const exhaustive: never = part;
                return exhaustive;
              }
            }
          }
        );
        if (content.length === 0) break;
        stats.messages++;
        push({
          key: message.key,
          origin: RowOrigin.Source,
          atMs: message.atMs,
          role: MessageRole.Assistant,
          content,
        });
        if (calls.length === 0) break;

        let firstFound: FoundResult | undefined;
        const resultBlocks = calls.map(({ sourceCallId, toolUseId }) => {
          const found = results.get(sourceCallId);
          if (found === undefined) {
            addLoss(loss, ExternalImportLossCode.MissingResultWritten);
            return {
              type: 'tool_result' as const,
              tool_use_id: toolUseId,
              content: noResultText(source),
            };
          }
          results.delete(sourceCallId);
          firstFound ??= found;
          return resultBlock(toolUseId, found.part);
        });
        const firstCallId = calls[0]!.sourceCallId;
        let key: string;
        if (firstFound === undefined) {
          // Claude Code keys a result by the assistant message it answers.
          key =
            source === ExternalImportSource.ClaudeCode
              ? `${message.key}:result`
              : `noresult:${firstCallId}`;
        } else {
          key = usedKeys.has(firstFound.key)
            ? `${firstFound.key}:${firstCallId}`
            : firstFound.key;
        }
        push({
          key,
          origin:
            firstFound === undefined ? RowOrigin.NoResult : RowOrigin.Source,
          atMs: Math.max(message.atMs, firstFound?.atMs ?? message.atMs),
          role: MessageRole.User,
          content: resultBlocks,
        });
        break;
      }
      case NormalizedMessageKind.ToolResults:
        break;
      case NormalizedMessageKind.Marker:
        push({
          key: message.key,
          origin: RowOrigin.Marker,
          atMs: message.atMs,
          role: MessageRole.Assistant,
          content: [{ type: 'text', text: markerText(source) }],
          userOnly: true,
        });
        break;
      default: {
        const exhaustive: never = message;
        return exhaustive;
      }
    }
    rowOfKey.set(message.key, drafts.length - 1);
  }
  const paired = pairable - results.size;
  if (resultCount > paired) {
    addLoss(
      loss,
      ExternalImportLossCode.ResultWithoutCallDropped,
      resultCount - paired
    );
  }

  const rows: PreparedRow[] = [];
  let lastMs = isDateMs(session.createdAtMs) ? session.createdAtMs : 0;
  for (const [seq, draft] of drafts.entries()) {
    yield;
    if (isDateMs(draft.atMs) && draft.atMs > lastMs) lastMs = draft.atMs;
    const previous = rows.at(-1);
    rows.push({
      key: draft.key,
      origin: draft.origin,
      event: {
        type: 'message',
        id: importedRowId(sessionKey, draft.key),
        ...(previous ? { parentId: previous.event.id } : {}),
        seq,
        timestamp: new Date(lastMs).toISOString(),
        message: {
          role: draft.role,
          ...(draft.userOnly ? { visibility: MessageVisibility.UserOnly } : {}),
          content: draft.content,
        },
      },
    });
  }

  const sourceSummaries: PreparedSourceSummary[] = [];
  for (const summary of session.sourceSummaries ?? []) {
    yield;
    const afterRowIndex = rowOfKey.get(summary.afterMessageKey);
    const scrubbed = tryScrubSecrets(summary.text);
    if (afterRowIndex !== undefined && scrubbed.success) {
      sourceSummaries.push({ text: scrubbed.value, afterRowIndex });
    }
  }

  const titleResult = tryScrubSecrets(session.title);
  if (!titleResult.success) {
    scrubFailed = true;
    addLoss(loss, ExternalImportLossCode.ScrubFailed);
  }
  const title = truncateChars(
    (titleResult.success ? titleResult.value : '').trim() ||
      [
        `${EXTERNAL_IMPORT_SOURCE_DISPLAY_NAMES[source]} session`,
        isoDay(session.createdAtMs),
      ]
        .filter(Boolean)
        .join(' of '),
    TITLE_MAX_CHARS
  );

  const flags = [...session.flags];
  if (scrubFailed && !flags.includes(ExternalImportSessionFlag.Partial)) {
    flags.push(ExternalImportSessionFlag.Partial);
  }

  return { rows, loss, flags, title, sourceSummaries, stats };
}

/** {@link normalizeSessionSteps} at once. */
export function normalizeSession(
  session: NormalizedSession,
  sessionKey: SessionKey
): NormalizedTranscript {
  return runSteps(normalizeSessionSteps(session, sessionKey));
}

/** Whether a row stands for a message of the source session itself. */
export function isSourceMessageRow(row: PreparedRow): boolean {
  return (
    row.origin === RowOrigin.Source ||
    (row.origin === RowOrigin.Marker &&
      !SYNTHETIC_MARKER_KEY_PATTERN.test(row.key))
  );
}
