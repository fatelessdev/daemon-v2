import { isAbsolute } from 'node:path';

import {
  ExternalImportFidelity,
  ExternalImportItemStage,
  ExternalImportLossCode,
  ExternalImportReasonCode,
  ExternalImportSessionClass,
  ExternalImportSessionFlag,
  ExternalImportSource,
} from '@factory/droid-sdk-core/protocol/daemon';
import { isRecord } from '@factory/utils/json';

import {
  InProgressMark,
  NormalizedMarker,
  NormalizedMessageKind,
  NormalizedPartType,
  ReadOutcomeKind,
  SessionLinkRelation,
} from '../../enums';
import { sessionKeyOf, sha256Hex } from '../../ids';
import { truncateChars } from '../../normalize/cut';
import { addLoss, isoDay } from '../../normalize/normalize';
import { parseTimeMs, stringField } from '../fields';
import { isWindowsNetworkPath } from '../roots';
import {
  AUTOMATED_ENTRYPOINTS,
  AUTOMATED_PROMPT_SOURCES,
  AUTOMATED_SESSION_KINDS,
  CHAIN_ROW_TYPES,
  INLINE_IMAGE_MEDIA_TYPES,
  INTERRUPT_TEXTS,
  KNOWN_METADATA_ROW_TYPES,
  MAX_INLINE_IMAGE_BYTES,
  MAX_TITLE_CHARS,
  PLACEHOLDER_TITLE_PREFIX,
  RECENT_WRITE_MS,
} from './constants';
import { ClaudeCodeNoteCode, FlatMessageKind, TipChoice } from './enums';
import { flattenTranscript, messageKey } from './flatten';
import { truthy } from './parse';
import { blocksOf, isBoundary, messageOf } from './tree';

import type {
  ImagePart,
  LossCounts,
  NormalizedMessage,
  NormalizedSession,
  ReadOutcome,
  ReasoningPart,
  SessionKey,
  SessionLink,
  SessionNote,
  TextPart,
  ToolCallPart,
  ToolResultPart,
} from '../../types';
import type {
  DesktopManifest,
  FlatMessage,
  ParsedFile,
  SessionContext,
  SourceRow,
} from './types';

const SOURCE = ExternalImportSource.ClaudeCode;
/** Local command and shell output, and task notifications: never typed by the user. */
const LOCAL_OUTPUT_TAGS: readonly string[] = [
  'local-command-stdout',
  'local-command-stderr',
  'bash-stdout',
  'bash-stderr',
  'task-notification',
];
/** The wrappers Claude Code writes a user text in for a command, shell input or local output. */
const USER_ENVELOPE_TAGS: ReadonlySet<string> = new Set([
  ...LOCAL_OUTPUT_TAGS,
  'command-name',
  'command-message',
  'command-args',
  'bash-input',
]);
const INJECTED_TAGS: ReadonlySet<string> = new Set([
  'system-reminder',
  'ide_opened_file',
  'ide_selection',
]);
const LEADING_WHITESPACE = /\s*/y;
const WORKTREE_PATH =
  /^(.+?)[\\/]\.claude[\\/]worktrees[\\/][^\\/]+(?:[\\/].*)?$/;

export function claudeKey(sessionId: string): SessionKey {
  return sessionKeyOf(SOURCE, sessionId);
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The content of each `<tag>…</tag>` pair `text` is made of, by tag (the
 * first pair of a tag wins), when it holds nothing but pairs of `tags` and
 * whitespace; else undefined. A pair ends at its first closing tag and each
 * search starts where the previous pair ended, so the scan is linear.
 */
function wrapperPairs(
  text: string,
  tags: ReadonlySet<string>
): Map<string, string> | undefined {
  const pairs = new Map<string, string>();
  let at = 0;
  for (;;) {
    LEADING_WHITESPACE.lastIndex = at;
    LEADING_WHITESPACE.exec(text);
    at = LEADING_WHITESPACE.lastIndex;
    if (at === text.length) return pairs;
    if (text[at] !== '<') return undefined;
    const open = text.indexOf('>', at);
    if (open === -1) return undefined;
    const tag = text.slice(at + 1, open);
    if (!tags.has(tag)) return undefined;
    const close = text.indexOf(`</${tag}>`, open + 1);
    if (close === -1) return undefined;
    if (!pairs.has(tag)) pairs.set(tag, text.slice(open + 1, close));
    at = close + tag.length + 3;
  }
}

/**
 * A user text block after the row rules: local output and task
 * notifications are dropped (undefined), commands and shell input rewritten
 * as the user typed them. Only a text made of nothing but those wrappers is
 * changed; the same tags inside other text are the user's own words.
 */
export function mapUserText(text: string): string | undefined {
  const pairs = wrapperPairs(text, USER_ENVELOPE_TAGS);
  if (pairs === undefined) return text.trim();
  if (LOCAL_OUTPUT_TAGS.some((tag) => pairs.has(tag))) return undefined;
  const command = pairs.get('command-name');
  if (command !== undefined) {
    const name = command.trim().replace(/^\//, '');
    const args = pairs.get('command-args')?.trim() ?? '';
    return args === '' ? `/${name}` : `/${name} ${args}`;
  }
  const bash = pairs.get('bash-input');
  if (bash !== undefined) return `! ${bash.trim()}`;
  return text.trim();
}

/**
 * A user text block of a message whose content was `inBlockList` or one
 * string. Claude Code adds reminders and IDE context as text blocks of their
 * own in a block list, so only a listed block made of nothing but those
 * wrappers is dropped (''). The same tags in typed text are the user's own
 * words and stay.
 */
export function mapUserBlockText(
  text: string,
  inBlockList: boolean
): string | undefined {
  if (inBlockList && (wrapperPairs(text, INJECTED_TAGS)?.size ?? 0) > 0) {
    return '';
  }
  return mapUserText(text);
}

/** Whether a user or queued message's source content was a block list. */
function hasBlockList(message: FlatMessage): boolean {
  const row = message.rows[0];
  if (row === undefined) return false;
  if (message.kind !== FlatMessageKind.Queued) {
    return Array.isArray(messageOf(row).content);
  }
  const attachment = row.data.attachment;
  return isRecord(attachment) && Array.isArray(attachment.prompt);
}

function isInlineMediaType(value: unknown): value is ImagePart['mediaType'] {
  return typeof value === 'string' && INLINE_IMAGE_MEDIA_TYPES.has(value);
}

function imagePart(
  block: Record<string, unknown>,
  loss: LossCounts
): ImagePart | undefined {
  const source = block.source;
  if (
    !isRecord(source) ||
    source.type !== 'base64' ||
    typeof source.data !== 'string' ||
    !isInlineMediaType(source.media_type)
  ) {
    addLoss(loss, ExternalImportLossCode.ImageDropped);
    return undefined;
  }
  if (Buffer.byteLength(source.data, 'base64') > MAX_INLINE_IMAGE_BYTES) {
    addLoss(loss, ExternalImportLossCode.ImageTooLarge);
    return undefined;
  }
  return {
    type: NormalizedPartType.Image,
    mediaType: source.media_type,
    base64: source.data,
  };
}

/** The parts of a user or queued message; `dropped` when only local output was there. */
function userParts(
  message: FlatMessage,
  loss: LossCounts
): { parts: (TextPart | ImagePart)[]; dropped: boolean } {
  const origin = message.rows[0]?.data.origin;
  if (isRecord(origin) && origin.kind === 'task-notification') {
    return { parts: [], dropped: true };
  }
  const parts: (TextPart | ImagePart)[] = [];
  const inBlockList = hasBlockList(message);
  let dropped = false;
  for (const block of message.blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = mapUserBlockText(block.text, inBlockList);
      if (text === undefined) dropped = true;
      else if (text !== '') parts.push({ type: NormalizedPartType.Text, text });
    } else if (block.type === 'image') {
      const image = imagePart(block, loss);
      if (image) parts.push(image);
    } else if (block.type === 'document') {
      addLoss(loss, ExternalImportLossCode.DocumentDropped);
    }
  }
  return { parts, dropped };
}

function assistantParts(
  message: FlatMessage,
  loss: LossCounts
): (TextPart | ReasoningPart | ToolCallPart)[] {
  const parts: (TextPart | ReasoningPart | ToolCallPart)[] = [];
  for (const block of message.blocks) {
    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string' && block.text.trim() !== '') {
          parts.push({ type: NormalizedPartType.Text, text: block.text });
        }
        break;
      case 'thinking':
        if (
          typeof block.thinking === 'string' &&
          block.thinking.trim() !== ''
        ) {
          parts.push({
            type: NormalizedPartType.Reasoning,
            text: block.thinking,
          });
        }
        break;
      case 'redacted_thinking':
        addLoss(loss, ExternalImportLossCode.EncryptedReasoningDropped);
        break;
      case 'tool_use':
        if (typeof block.id === 'string' && typeof block.name === 'string') {
          parts.push({
            type: NormalizedPartType.ToolCall,
            sourceCallId: block.id,
            name: block.name,
            input: block.input,
          });
        }
        break;
      default:
        break;
    }
  }
  return parts;
}

function resultPart(
  callId: string,
  block: Record<string, unknown>,
  row: Record<string, unknown>,
  loss: LossCounts
): ToolResultPart {
  const texts: string[] = [];
  const images: ImagePart[] = [];
  const content = block.content;
  if (typeof content === 'string') {
    texts.push(content);
  } else if (Array.isArray(content)) {
    for (const item of content) {
      if (!isRecord(item)) continue;
      if (item.type === 'text' && typeof item.text === 'string') {
        texts.push(item.text);
      } else if (item.type === 'tool_reference') {
        const name = stringField(item, 'tool_name');
        if (name !== undefined) texts.push(`tool_reference: ${name}`);
      } else if (item.type === 'image') {
        const image = imagePart(item, loss);
        if (image) images.push(image);
      } else if (item.type === 'document') {
        addLoss(loss, ExternalImportLossCode.DocumentDropped);
      }
    }
  }
  const isError =
    block.is_error === true || typeof row.toolUseResult === 'string';
  return {
    type: NormalizedPartType.ToolResult,
    sourceCallId: callId,
    text: texts.join('\n'),
    ...(isError ? { isError: true } : {}),
    ...(images.length > 0 ? { images } : {}),
  };
}

export function isAutomated(row: Record<string, unknown> | undefined): boolean {
  if (!row) return false;
  const entrypoint = stringField(row, 'entrypoint');
  const kind = stringField(row, 'sessionKind');
  const promptSource = stringField(row, 'promptSource');
  return (
    (entrypoint !== undefined && AUTOMATED_ENTRYPOINTS.has(entrypoint)) ||
    (kind !== undefined && AUTOMATED_SESSION_KINDS.has(kind)) ||
    (promptSource !== undefined && AUTOMATED_PROMPT_SOURCES.has(promptSource))
  );
}

/** Own-side conversation rows (chain rows other than progress), in file order. */
export function ownConversationRows(
  rows: readonly SourceRow[],
  side: boolean
): SourceRow[] {
  return rows.filter(({ data }) => {
    const type = data.type;
    return (
      typeof type === 'string' &&
      CHAIN_ROW_TYPES.has(type) &&
      type !== 'progress' &&
      typeof data.uuid === 'string' &&
      truthy(data.isSidechain) === side
    );
  });
}

function lastOfType(
  rows: readonly SourceRow[],
  type: string
): Record<string, unknown> | undefined {
  for (let index = rows.length - 1; index >= 0; index--) {
    if (rows[index]!.data.type === type) return rows[index]!.data;
  }
  return undefined;
}

/**
 * The title order: the last `custom-title` (a blank one means none, without
 * going back to an older one), the last `ai-title`, a `summary` whose
 * `leafUuid` is a row of this file, the first user message, a dated
 * placeholder.
 */
export function chooseTitle(input: {
  rows: readonly SourceRow[];
  fileUuids: ReadonlySet<string>;
  firstUserText: string | undefined;
  createdAtMs: number;
}): string {
  const custom = lastOfType(input.rows, 'custom-title');
  const ai = lastOfType(input.rows, 'ai-title');
  const candidates = [
    custom ? stringField(custom, 'customTitle') : undefined,
    ai ? stringField(ai, 'aiTitle') : undefined,
  ];
  for (let index = input.rows.length - 1; index >= 0; index--) {
    const data = input.rows[index]!.data;
    const leaf = data.leafUuid;
    if (
      data.type === 'summary' &&
      typeof leaf === 'string' &&
      input.fileUuids.has(leaf)
    ) {
      candidates.push(stringField(data, 'summary'));
      break;
    }
  }
  candidates.push(input.firstUserText);
  for (const candidate of candidates) {
    const title = candidate === undefined ? '' : collapseWhitespace(candidate);
    if (title !== '') return truncateChars(title, MAX_TITLE_CHARS);
  }
  return `${PLACEHOLDER_TITLE_PREFIX}${isoDay(input.createdAtMs) ?? ''}`;
}

/**
 * The session's folder: the last `relocated` row, else the first own row's
 * `cwd`; a temporary worktree is mapped to its repository by the last
 * `worktree-state`, the Desktop manifest, then the path pattern.
 */
export function chooseFolder(input: {
  rows: readonly SourceRow[];
  ownRows: readonly SourceRow[];
  manifest?: DesktopManifest;
}): { cwd?: string; originalCwd?: string } {
  const relocated = lastOfType(input.rows, 'relocated');
  const firstCwd = input.ownRows
    .map(({ data }) => stringField(data, 'cwd'))
    .find((cwd) => cwd !== undefined && cwd !== '');
  const recorded =
    (relocated ? stringField(relocated, 'relocatedCwd') : undefined) ??
    firstCwd ??
    input.manifest?.cwd;
  let worktreeOrigin: string | undefined;
  for (let index = input.rows.length - 1; index >= 0; index--) {
    const data = input.rows[index]!.data;
    if (data.type === 'worktree-state' && isRecord(data.worktreeSession)) {
      worktreeOrigin = stringField(data.worktreeSession, 'originalCwd');
      break;
    }
  }
  const mapped =
    worktreeOrigin ??
    input.manifest?.originCwd ??
    (recorded === undefined ? undefined : WORKTREE_PATH.exec(recorded)?.[1]) ??
    recorded;
  const cwd =
    mapped !== undefined && isAbsolute(mapped) && !isWindowsNetworkPath(mapped)
      ? mapped
      : undefined;
  return {
    ...(cwd === undefined ? {} : { cwd }),
    ...(recorded !== undefined && recorded !== cwd
      ? { originalCwd: recorded }
      : {}),
  };
}

function isTypedPrompt(row: SourceRow): boolean {
  const { data } = row;
  if (data.type !== 'user' || truthy(data.isMeta)) return false;
  if (truthy(data.isCompactSummary)) return false;
  const blocks = blocksOf(row);
  if (blocks.some((block) => block.type === 'tool_result')) return false;
  return blocks.some(
    (block) =>
      block.type === 'text' &&
      typeof block.text === 'string' &&
      block.text.trim() !== ''
  );
}

/** Lineage notes and links: fork, continued-in, teleport, team, copied rows. */
function lineage(input: {
  rows: readonly SourceRow[];
  ownRows: readonly SourceRow[];
  sessionId: string;
}): { links: SessionLink[]; notes: SessionNote[] } {
  const links: SessionLink[] = [];
  const notes: SessionNote[] = [];
  const forked = input.ownRows
    .map(({ data }) => data.forkedFrom)
    .find(isRecord);
  const forkedId = forked ? stringField(forked, 'sessionId') : undefined;
  if (forkedId !== undefined && forkedId !== input.sessionId) {
    links.push({
      relation: SessionLinkRelation.ForkedFrom,
      key: claudeKey(forkedId),
    });
  }
  // `continued-in` counts as a move only when no completed turn follows it.
  let lastEvent: string | undefined;
  for (let index = input.rows.length - 1; index >= 0; index--) {
    const row = input.rows[index]!;
    const { data } = row;
    const target = stringField(data, 'continuedInSessionId');
    if (data.type === 'continued-in' && target !== undefined) {
      lastEvent = target;
      break;
    }
    if (
      data.type === 'assistant' &&
      !truthy(data.isApiErrorMessage) &&
      typeof messageOf(row).stop_reason === 'string'
    ) {
      break;
    }
    if (isTypedPrompt(row)) break;
  }
  const continued = input.rows
    .map(({ data }) =>
      data.type === 'continued-in'
        ? stringField(data, 'continuedInSessionId')
        : undefined
    )
    .filter((target): target is string => target !== undefined);
  if (lastEvent !== undefined) {
    notes.push({
      code: ClaudeCodeNoteCode.ContinuedIn,
      relatedKey: claudeKey(lastEvent),
    });
  } else if (continued.length > 0) {
    notes.push({
      code: ClaudeCodeNoteCode.ContinuedInThenResumed,
      relatedKey: claudeKey(continued.at(-1)!),
    });
  }
  const teleported = input.rows.filter(
    ({ data }) => data.type === 'teleported-from'
  ).length;
  if (teleported > 0) {
    notes.push({ code: ClaudeCodeNoteCode.TeleportedFrom, count: teleported });
  }
  if (input.ownRows.some(({ data }) => typeof data.teamName === 'string')) {
    notes.push({ code: ClaudeCodeNoteCode.TeamMember });
  }
  const otherIds = new Map<string, number>();
  for (const { data } of input.ownRows) {
    const id = stringField(data, 'sessionId');
    if (id !== undefined && id !== input.sessionId) {
      otherIds.set(id, (otherIds.get(id) ?? 0) + 1);
    }
  }
  for (const [id, count] of otherIds) {
    notes.push({
      code: ClaudeCodeNoteCode.RowsOfOtherSession,
      count,
      relatedKey: claudeKey(id),
    });
  }
  if (
    input.rows[0]?.data.type === 'summary' &&
    input.ownRows.some(({ data }) =>
      stringField(data, 'version')?.startsWith('1.0.')
    )
  ) {
    notes.push({ code: ClaudeCodeNoteCode.LegacyResume });
  }
  return { links, notes };
}

function lossOfRows(rows: readonly SourceRow[], loss: LossCounts): void {
  for (const { data } of rows) {
    const type = data.type;
    if (typeof type !== 'string') {
      addLoss(loss, ExternalImportLossCode.UnknownRowType);
    } else if (
      (type === 'user' || type === 'assistant') &&
      !isRecord(data.message)
    ) {
      addLoss(loss, ExternalImportLossCode.UnknownRowType);
    } else if (
      !CHAIN_ROW_TYPES.has(type) &&
      !KNOWN_METADATA_ROW_TYPES.has(type)
    ) {
      addLoss(loss, ExternalImportLossCode.UnknownMetadataType);
    }
  }
}

/** Fills missing times from neighbours and raises times that go backwards. */
function fillTimes(times: (number | undefined)[], fallback: number): number[] {
  const out: number[] = [];
  let previous: number | undefined;
  for (const [index, time] of times.entries()) {
    let value = time ?? previous;
    value ??= times.slice(index + 1).find((later) => later !== undefined);
    value ??= fallback;
    if (previous !== undefined && value < previous) value = previous;
    out.push(value);
    previous = value;
  }
  return out;
}

interface Converted {
  messages: NormalizedMessage[];
  keys: string[];
  firstUserText: string | undefined;
  openTurn: boolean;
}

function convertMessages(
  flat: readonly FlatMessage[],
  times: readonly number[],
  loss: LossCounts
): Converted {
  const messages: NormalizedMessage[] = [];
  const keys: string[] = [];
  let firstUserText: string | undefined;
  let droppedLocal = 0;
  let openCalls = new Set<string>();
  for (const [index, message] of flat.entries()) {
    const atMs = times[index]!;
    const key = messageKey(message);
    switch (message.kind) {
      case FlatMessageKind.User:
      case FlatMessageKind.Queued: {
        const { parts, dropped } = userParts(message, loss);
        if (parts.length === 0) {
          if (dropped) droppedLocal++;
          break;
        }
        const text = collapseWhitespace(
          parts
            .map((part) =>
              part.type === NormalizedPartType.Text ? part.text : ''
            )
            .join(' ')
        );
        if (
          firstUserText === undefined &&
          text !== '' &&
          !INTERRUPT_TEXTS.has(text)
        ) {
          firstUserText = text;
        }
        messages.push({
          kind: NormalizedMessageKind.User,
          key,
          atMs,
          parts,
          ...(message.kind === FlatMessageKind.Queued ? { queued: true } : {}),
        });
        keys.push(key);
        break;
      }
      case FlatMessageKind.Assistant: {
        const parts = assistantParts(message, loss);
        openCalls = new Set(
          parts.flatMap((part) =>
            part.type === NormalizedPartType.ToolCall ? [part.sourceCallId] : []
          )
        );
        if (parts.length === 0) break;
        messages.push({
          kind: NormalizedMessageKind.Assistant,
          key,
          atMs,
          parts,
        });
        keys.push(key);
        if (parts.some((part) => part.type === NormalizedPartType.ToolCall)) {
          keys.push(`${key}:result`);
        }
        break;
      }
      case FlatMessageKind.Result: {
        const calls = openCalls;
        openCalls = new Set();
        const results = (message.results ?? [])
          .filter((found) => calls.has(found.callId))
          .map((found) =>
            resultPart(found.callId, found.block, found.row.data, loss)
          );
        addLoss(
          loss,
          ExternalImportLossCode.ResultWithoutCallDropped,
          (message.results?.length ?? 0) - results.length
        );
        if (results.length > 0) {
          messages.push({
            kind: NormalizedMessageKind.ToolResults,
            key,
            atMs,
            results,
          });
        }
        break;
      }
      case FlatMessageKind.Marker:
        messages.push({
          kind: NormalizedMessageKind.Marker,
          key,
          atMs,
          marker: NormalizedMarker.CompactedInSource,
        });
        keys.push(key);
        break;
      default: {
        const exhaustive: never = message.kind;
        return exhaustive;
      }
    }
  }
  addLoss(loss, ExternalImportLossCode.Other, droppedLocal);
  const last = flat.at(-1);
  // A batch missing a result anywhere keeps the turn open: the late result
  // changes no message key, so only the mark makes a rerun replace the
  // placeholder the normalizer writes for it.
  const openTurn =
    last?.kind === FlatMessageKind.User ||
    last?.kind === FlatMessageKind.Queued ||
    flat.some(
      (message) =>
        message.kind === FlatMessageKind.Result &&
        (message.results?.length ?? 0) < (message.callIds?.length ?? 0)
    );
  return { messages, keys, firstUserText, openTurn };
}

function skip(
  reason: ExternalImportReasonCode,
  sessionClass?: ExternalImportSessionClass
): ReadOutcome {
  return {
    kind: ReadOutcomeKind.Skip,
    reason,
    ...(sessionClass ? { facts: { class: sessionClass } } : {}),
  };
}

/** The side a file is read from: true when every chain row is a sidechain row. */
function sideOf(rows: readonly SourceRow[]): boolean | undefined {
  const chain = rows.filter(
    ({ data }) =>
      typeof data.type === 'string' &&
      CHAIN_ROW_TYPES.has(data.type) &&
      typeof data.uuid === 'string'
  );
  if (chain.length === 0) return undefined;
  return chain.every(({ data }) => truthy(data.isSidechain));
}

/**
 * Classification steps 5 to 12 and the conversion of one session file (or
 * of the merged rows of one id's files) into the intermediate form.
 */
export function convertSession(
  parsed: ParsedFile,
  context: SessionContext
): ReadOutcome {
  const { rows } = parsed;
  if (parsed.nonEmptyLines === 0) return skip(ExternalImportReasonCode.Empty);
  if (parsed.unparseable * 2 > parsed.nonEmptyLines) {
    return {
      kind: ReadOutcomeKind.Fail,
      reason: ExternalImportReasonCode.Unreadable,
      stage: ExternalImportItemStage.Reading,
    };
  }
  const conversationLike = rows.some(
    ({ data }) => 'parentUuid' in data || typeof data.uuid === 'string'
  );
  if (!conversationLike) return skip(ExternalImportReasonCode.Empty);
  const side = sideOf(rows);
  const unknownFormat: ReadOutcome = {
    kind: ReadOutcomeKind.Fail,
    reason: ExternalImportReasonCode.UnknownFormat,
    stage: ExternalImportItemStage.Converting,
  };
  if (side === undefined) return unknownFormat;
  if (side) {
    return skip(
      ExternalImportReasonCode.Subagent,
      ExternalImportSessionClass.Subagent
    );
  }
  const ownRows = ownConversationRows(rows, false);
  const known = ownRows.some(
    ({ data }) =>
      (data.type !== 'user' && data.type !== 'assistant') ||
      isRecord(data.message)
  );
  if (!known) return unknownFormat;
  let declaresId = false;
  let declaresOwnId = false;
  for (const { data } of ownRows) {
    const id = stringField(data, 'sessionId');
    if (id === undefined) continue;
    declaresId = true;
    if (id === context.sessionId) {
      declaresOwnId = true;
      break;
    }
  }
  if (declaresId && !declaresOwnId) {
    return skip(ExternalImportReasonCode.NotASession);
  }

  const flattened = flattenTranscript(rows);
  if (flattened.tip.choice === TipChoice.ClearedToEmpty) {
    return skip(ExternalImportReasonCode.Empty);
  }
  const fileUuids = new Set(
    rows
      .map(({ data }) => data.uuid)
      .filter((uuid): uuid is string => typeof uuid === 'string')
  );
  // A dropped line the walk stops at may have held the parent of everything
  // after it: importing the rest would present a suffix as the whole session.
  const oldest = flattened.chain[0];
  if (
    parsed.tooLarge + parsed.unparseable > 0 &&
    oldest !== undefined &&
    oldest.parent !== null &&
    !isBoundary(oldest) &&
    !fileUuids.has(oldest.parent)
  ) {
    return {
      kind: ReadOutcomeKind.Fail,
      reason: ExternalImportReasonCode.TooLarge,
      stage: ExternalImportItemStage.Converting,
    };
  }
  const loss: LossCounts = {};
  addLoss(loss, ExternalImportLossCode.LineUnparseable, parsed.unparseable);
  addLoss(loss, ExternalImportLossCode.LineTooLarge, parsed.tooLarge);
  lossOfRows(rows, loss);
  addLoss(
    loss,
    ExternalImportLossCode.ResultWithoutCallDropped,
    flattened.stats.orphanResults
  );

  const ownTimes = ownRows
    .map(({ data }) => parseTimeMs(data.timestamp))
    .filter((time): time is number => time !== undefined);
  const syntheticTimes = ownTimes.length === 0;
  const rowIndex = new Map(
    ownRows.map(({ data }, index) => [data.uuid, index])
  );
  const messageTimes = flattened.messages.map((message) => {
    if (syntheticTimes) {
      const index = rowIndex.get(message.rows[0]?.uuid);
      return index === undefined ? undefined : context.mtimeMs + index;
    }
    return parseTimeMs(message.timestamp);
  });
  const createdAtMs = syntheticTimes
    ? context.mtimeMs
    : ownTimes.reduce((least, time) => Math.min(least, time));
  const lastActivityAtMs = syntheticTimes
    ? context.mtimeMs + Math.max(0, ownRows.length - 1)
    : ownTimes.reduce((most, time) => Math.max(most, time));
  const times = fillTimes(messageTimes, createdAtMs);
  const converted = convertMessages(flattened.messages, times, loss);
  if (converted.messages.length === 0) {
    return skip(ExternalImportReasonCode.Empty);
  }

  if (flattened.tip.choice === TipChoice.CheckpointExplicit) {
    const unflagged = flattenTranscript(rows, { ignoreExplicit: true });
    addLoss(
      loss,
      ExternalImportLossCode.AfterResumePoint,
      unflagged.messages.length - flattened.messages.length
    );
  }

  const title = chooseTitle({
    rows,
    fileUuids,
    firstUserText: converted.firstUserText,
    createdAtMs,
  });
  const folder = chooseFolder({ rows, ownRows, manifest: context.manifest });
  const { links, notes } = lineage({
    rows,
    ownRows,
    sessionId: context.sessionId,
  });
  if (context.idConflicts) {
    notes.push({
      code: ClaudeCodeNoteCode.IdConflict,
      count: context.idConflicts,
    });
  }

  const flags: ExternalImportSessionFlag[] = [];
  const tornTail = !context.endsWithLineFeed || parsed.lastLineIgnored;
  const recent = context.nowMs - context.mtimeMs < RECENT_WRITE_MS;
  const inProgress = context.liveInRegistry || recent || tornTail;
  if (inProgress) flags.push(ExternalImportSessionFlag.InProgressAtImport);
  if (context.manifest?.isArchived === true) {
    flags.push(ExternalImportSessionFlag.Archived);
  }
  if (syntheticTimes) flags.push(ExternalImportSessionFlag.SyntheticTimes);
  const { tip } = flattened;
  const fellBack =
    tip.choice === TipChoice.Checkpoint &&
    tip.lastRow !== undefined &&
    tip.lastRow !== tip.tip;
  let inProgressMark: InProgressMark | undefined;
  if (inProgress) inProgressMark = InProgressMark.InProgressAtImport;
  else if (fellBack) inProgressMark = InProgressMark.CheckpointFallback;
  else if (converted.openTurn) inProgressMark = InProgressMark.OpenTurn;

  const model = flattened.messages
    .filter((message) => message.kind === FlatMessageKind.Assistant)
    .map((message) => messageOf(message.rows[0]!).model)
    .filter((value): value is string => typeof value === 'string')
    .at(-1);

  const session: NormalizedSession = {
    source: SOURCE,
    sourceSessionId: context.sessionId,
    title,
    ...folder,
    createdAtMs,
    lastActivityAtMs,
    class: isAutomated(ownRows[0]?.data)
      ? ExternalImportSessionClass.Automated
      : ExternalImportSessionClass.User,
    fidelity: ExternalImportFidelity.Full,
    readPath: context.readPath,
    flags,
    ...(inProgressMark ? { inProgressMark } : {}),
    links,
    ...(model ? { sourceModel: model } : {}),
    ...(converted.firstUserText
      ? { firstUserMessageSha256: sha256Hex(converted.firstUserText) }
      : {}),
    ...(context.subagents && context.subagents.length > 0
      ? { subagents: context.subagents }
      : {}),
    ...(notes.length > 0 ? { notes } : {}),
    messages: converted.messages,
    fingerprint: {
      kind: 'message_keys_sha256',
      value: sha256Hex(JSON.stringify(converted.keys)),
      messageCount: converted.keys.length,
    },
    loss,
  };
  return { kind: ReadOutcomeKind.Session, session };
}
