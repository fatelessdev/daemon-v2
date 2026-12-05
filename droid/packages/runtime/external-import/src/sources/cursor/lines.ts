import { createHash } from 'node:crypto';

import { ExternalImportLossCode } from '@factory/droid-sdk-core/protocol/daemon';
import { isRecord, tryParseJson } from '@factory/utils/json';

import { NormalizedMessageKind, NormalizedPartType } from '../../enums';
import { sha256Hex } from '../../ids';
import { addLoss } from '../../normalize/normalize';
import {
  CURSOR_DELEGATION_TOOL_NAMES,
  CURSOR_MIN_DELEGATED_PROMPT_CHARS,
} from './constants';
import { TranscriptLineSchema } from './schemas';
import { cleanUserText, normalizeForComparison, parseLineTime } from './text';

import type {
  LossCounts,
  ReasoningPart,
  TextPart,
  ToolCallPart,
} from '../../types';
import type {
  CursorDelegation,
  CursorParsedTranscript,
  CursorParseOptions,
  CursorRowDraft,
  CursorSideChat,
} from './types';
import type { z } from 'zod';

const IMAGE_PLACEHOLDER = /\[Image\]/g;
const FILE_PLACEHOLDER = /\[File(?:: [^\]\n]*)?\]/g;
const UNAVAILABLE_PLACEHOLDER =
  /\[(?:Oversize transcript blob omitted|Binary data omitted from transcript): [^\]\n]*\]/g;

function contentBlocks(line: z.infer<typeof TranscriptLineSchema>): unknown[] {
  const content = line.message ? line.message.content : line.content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content : [];
}

function namesClaudeCode(name: string, input: unknown): boolean {
  if (name.includes('claude-code')) return true;
  if (name !== 'CallMcpTool' || !isRecord(input)) return false;
  return [input.server, input.toolName].some(
    (value) => typeof value === 'string' && value.includes('claude-code')
  );
}

/**
 * One pass over a Cursor transcript's complete lines, in file order. Builds
 * the rows (when asked), the fingerprint, and the facts the subagent,
 * side-chat and grouping tests need.
 */
export function createTranscriptParser(options: CursorParseOptions): {
  push(line: string | undefined): void;
  finish(truncatedLastLine: boolean): CursorParsedTranscript;
} {
  const hash = createHash('sha256');
  let hashed = false;
  const prefixCount = options.prefixCount;
  const prefixHash =
    prefixCount === undefined ? undefined : createHash('sha256');
  let prefixHashed = false;
  const lineSha256s: string[] | undefined = options.keepLineHashes
    ? []
    : undefined;

  let messageLineCount = 0;
  let conversationLines = 0;
  let unknownLines = 0;
  let lastTurnStatus: string | undefined;
  let sideChat: CursorSideChat | undefined;

  // Everything below describes the conversation since the last side-chat
  // boundary; the history before a boundary belongs to the parent.
  let rows: CursorRowDraft[] = [];
  let rowCount = 0;
  let loss: LossCounts = {};
  let unreadTimestamps = 0;
  let emptyUserLines = 0;
  let errorLines = 0;
  let firstUserText: string | undefined;
  let firstUserMessageSha256: string | undefined;
  let firstUserComparable = false;
  let lastAssistantText: string | undefined;
  let delegations: CursorDelegation[] = [];
  let namedIds = new Set<string>();
  let claudeCodeHint = false;
  let firstTimeMs: number | undefined;
  let lastTimeMs: number | undefined;
  let open:
    | {
        key: string;
        ownAtMs?: number;
        parts: (TextPart | ReasoningPart | ToolCallPart)[];
      }
    | undefined;

  function countPlaceholders(text: string): void {
    addLoss(
      loss,
      ExternalImportLossCode.ImageDropped,
      text.match(IMAGE_PLACEHOLDER)?.length ?? 0
    );
    addLoss(
      loss,
      ExternalImportLossCode.DocumentDropped,
      text.match(FILE_PLACEHOLDER)?.length ?? 0
    );
    addLoss(
      loss,
      ExternalImportLossCode.Other,
      text.match(UNAVAILABLE_PLACEHOLDER)?.length ?? 0
    );
  }

  function emit(row: CursorRowDraft): void {
    rowCount += 1;
    if (options.keepRows) rows.push(row);
    if (row.ownAtMs !== undefined) {
      firstTimeMs ??= row.ownAtMs;
      lastTimeMs = Math.max(lastTimeMs ?? row.ownAtMs, row.ownAtMs);
    }
  }

  function closeAssistant(): void {
    if (!open) return;
    const row = open;
    open = undefined;
    if (row.parts.length === 0) return;
    const text = row.parts
      .flatMap((part) =>
        part.type === NormalizedPartType.Text ? [part.text] : []
      )
      .join('\n')
      .trim();
    if (text) lastAssistantText = text;
    emit({
      message: {
        kind: NormalizedMessageKind.Assistant,
        key: row.key,
        atMs: 0,
        parts: row.parts,
      },
      ...(row.ownAtMs === undefined ? {} : { ownAtMs: row.ownAtMs }),
    });
  }

  function startSideChat(): void {
    closeAssistant();
    sideChat = {
      inheritedMessages: rowCount,
      inheritedLines: messageLineCount,
      inheritedSha256: hash.copy().digest('hex'),
      ...(firstUserMessageSha256 === undefined
        ? {}
        : { inheritedFirstUserMessageSha256: firstUserMessageSha256 }),
    };
    rows = [];
    rowCount = 0;
    loss = {};
    unreadTimestamps = 0;
    emptyUserLines = 0;
    errorLines = 0;
    firstUserText = undefined;
    firstUserMessageSha256 = undefined;
    firstUserComparable = false;
    lastAssistantText = undefined;
    delegations = [];
    namedIds = new Set();
    claudeCodeHint = false;
    firstTimeMs = undefined;
    lastTimeMs = undefined;
  }

  function hashMessageLine(raw: string): void {
    if (hashed) hash.update('\n');
    hash.update(raw, 'utf8');
    hashed = true;
    if (
      prefixHash &&
      prefixCount !== undefined &&
      messageLineCount < prefixCount
    ) {
      if (prefixHashed) prefixHash.update('\n');
      prefixHash.update(raw, 'utf8');
      prefixHashed = true;
    }
    lineSha256s?.push(sha256Hex(raw));
    messageLineCount += 1;
  }

  function userText(blocks: unknown[]): string {
    const texts: string[] = [];
    for (const block of blocks) {
      if (isRecord(block) && block.type === 'text') {
        if (typeof block.text === 'string') texts.push(block.text);
      } else if (isRecord(block) && block.type === 'image') {
        addLoss(loss, ExternalImportLossCode.ImageDropped);
      } else {
        addLoss(loss, ExternalImportLossCode.UnknownRowType);
      }
    }
    return texts.join('\n');
  }

  function handleUser(
    cleaned: ReturnType<typeof cleanUserText>,
    lineTime: number | undefined,
    index: number
  ): void {
    closeAssistant();
    unreadTimestamps += cleaned.unreadTimestamps;
    if (!cleaned.text) {
      // The boundary line itself may hold nothing after its block.
      if (!cleaned.sideChatBoundary) emptyUserLines += 1;
      return;
    }
    countPlaceholders(cleaned.text);
    const ownAtMs = lineTime ?? cleaned.timestampMs;
    emit({
      message: {
        kind: NormalizedMessageKind.User,
        key: `l${index}`,
        atMs: 0,
        parts: [{ type: NormalizedPartType.Text, text: cleaned.text }],
      },
      ...(ownAtMs === undefined ? {} : { ownAtMs }),
    });
    if (firstUserText === undefined) {
      firstUserText = cleaned.text;
      const normalized = normalizeForComparison(cleaned.text);
      firstUserMessageSha256 = sha256Hex(normalized);
      firstUserComparable =
        normalized.length >= CURSOR_MIN_DELEGATED_PROMPT_CHARS;
    }
  }

  function noteToolCall(
    name: string,
    input: unknown,
    key: string,
    sourceCallId: string
  ): void {
    if (namesClaudeCode(name, input)) claudeCodeHint = true;
    const fields = isRecord(input) ? input : {};
    const prompt = fields.prompt;
    const delegates =
      CURSOR_DELEGATION_TOOL_NAMES.has(name) ||
      (typeof prompt === 'string' &&
        ('subagent_type' in fields || 'description' in fields));
    if (!delegates) return;
    const normalized =
      typeof prompt === 'string'
        ? normalizeForComparison(cleanUserText(prompt).text)
        : '';
    const ids = [fields.agent_id, fields.resume].filter(
      (value): value is string => typeof value === 'string' && value !== ''
    );
    for (const id of ids) namedIds.add(id);
    delegations.push({
      ...(normalized.length >= CURSOR_MIN_DELEGATED_PROMPT_CHARS
        ? { promptSha256: sha256Hex(normalized) }
        : {}),
      namedIds: ids,
      messageKey: key,
      sourceCallId,
    });
  }

  function handleAssistant(
    blocks: unknown[],
    lineTime: number | undefined,
    index: number
  ): void {
    if (!open) {
      open = {
        key: `l${index}`,
        ...(lineTime === undefined ? {} : { ownAtMs: lineTime }),
        parts: [],
      };
    }
    const row = open;
    let calledTool = false;
    for (const block of blocks) {
      if (!isRecord(block)) {
        addLoss(loss, ExternalImportLossCode.UnknownRowType);
      } else if (block.type === 'text' && typeof block.text === 'string') {
        if (block.text === '') continue;
        countPlaceholders(block.text);
        row.parts.push({ type: NormalizedPartType.Text, text: block.text });
      } else if (
        block.type === 'tool_use' &&
        typeof block.name === 'string' &&
        block.name !== ''
      ) {
        const sourceCallId = `${row.key}#${row.parts.length}`;
        const input = block.input ?? {};
        row.parts.push({
          type: NormalizedPartType.ToolCall,
          sourceCallId,
          name: block.name,
          input,
        });
        noteToolCall(block.name, input, row.key, sourceCallId);
        calledTool = true;
      } else if (block.type === 'image') {
        addLoss(loss, ExternalImportLossCode.ImageDropped);
      } else {
        addLoss(loss, ExternalImportLossCode.UnknownRowType);
      }
    }
    // A model step that called tools ends the row; the results row follows.
    if (calledTool) closeAssistant();
  }

  return {
    push(raw) {
      if (raw === undefined) {
        unknownLines += 1;
        addLoss(loss, ExternalImportLossCode.LineTooLarge);
        lastTurnStatus = undefined;
        return;
      }
      if (raw.trim() === '') return;
      const value = tryParseJson(raw);
      lastTurnStatus = undefined;
      const parsed = TranscriptLineSchema.safeParse(value);
      if (!parsed.success) {
        unknownLines += 1;
        addLoss(
          loss,
          value === undefined
            ? ExternalImportLossCode.LineUnparseable
            : ExternalImportLossCode.UnknownRowType
        );
        return;
      }
      const line = parsed.data;
      const { role } = line;
      if (typeof role === 'string') {
        const index = messageLineCount;
        const blocks = contentBlocks(line);
        const lineTime = parseLineTime(line);
        if (role === 'user') {
          const cleaned = cleanUserText(userText(blocks));
          if (cleaned.sideChatBoundary) startSideChat();
          hashMessageLine(raw);
          conversationLines += 1;
          handleUser(cleaned, lineTime, index);
          return;
        }
        hashMessageLine(raw);
        if (role === 'assistant') {
          conversationLines += 1;
          handleAssistant(blocks, lineTime, index);
        } else if (role === 'tool') {
          conversationLines += 1;
          closeAssistant();
          addLoss(loss, ExternalImportLossCode.ToolLineSkipped);
        } else if (role === 'unknown') {
          addLoss(loss, ExternalImportLossCode.Other);
        } else {
          unknownLines += 1;
          addLoss(loss, ExternalImportLossCode.UnknownRowType);
        }
        return;
      }
      if (line.type === 'turn_ended') {
        closeAssistant();
        lastTurnStatus = line.status ?? 'unknown';
      } else if (line.type === 'error') {
        errorLines += 1;
      } else if (line.type !== 'metadata') {
        unknownLines += 1;
        addLoss(loss, ExternalImportLossCode.UnknownRowType);
      }
    },

    finish(truncatedLastLine) {
      closeAssistant();
      return {
        messageLineCount,
        linesSha256: hash.digest('hex'),
        ...(lineSha256s ? { lineSha256s } : {}),
        ...(prefixHash &&
        prefixCount !== undefined &&
        messageLineCount >= prefixCount
          ? { prefixSha256: prefixHash.digest('hex') }
          : {}),
        conversationLines,
        unknownLines,
        rows,
        rowCount,
        loss,
        unreadTimestamps,
        emptyUserLines,
        errorLines,
        ...(lastTurnStatus === undefined ? {} : { lastTurnStatus }),
        ...(firstUserText === undefined ? {} : { firstUserText }),
        ...(firstUserMessageSha256 === undefined
          ? {}
          : { firstUserMessageSha256 }),
        firstUserComparable,
        ...(lastAssistantText === undefined ? {} : { lastAssistantText }),
        delegations,
        namedIds: [...namedIds],
        ...(sideChat ? { sideChat } : {}),
        claudeCodeHint,
        ...(firstTimeMs === undefined ? {} : { firstTimeMs }),
        ...(lastTimeMs === undefined ? {} : { lastTimeMs }),
        truncatedLastLine,
      };
    },
  };
}
