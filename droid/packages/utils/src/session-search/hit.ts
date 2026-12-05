import { SessionSearchDocKind } from '@factory/droid-sdk-core/protocol/daemon';
import {
  isSystemNotice,
  MessageRole,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { SESSION_SEARCH_WORD_CHAR } from './constants';

import type { SearchableString, SessionSearchHitFields } from './types';

/**
 * How both indexes cut matches into words and build hits from them, so a
 * whole-word query and a hit mean the same thing on either side.
 */

/** Whether one character (a whole code point) is a word character. */
function isSessionSearchWordChar(char: string | undefined): boolean {
  return char !== undefined && SESSION_SEARCH_WORD_CHAR.test(char);
}

function codePointBefore(text: string, index: number): string | undefined {
  if (index <= 0) return undefined;
  const low = text.charCodeAt(index - 1);
  const start =
    index >= 2 && low >= 0xdc00 && low <= 0xdfff ? index - 2 : index - 1;
  const point = text.codePointAt(start);
  return point === undefined ? undefined : String.fromCodePoint(point);
}

function codePointAtIndex(text: string, index: number): string | undefined {
  const point = text.codePointAt(index);
  return point === undefined ? undefined : String.fromCodePoint(point);
}

/**
 * Whether the match of `length` UTF-16 units at `index` in `text` is a whole
 * word: no word character touches it on either side. Only the neighbours are
 * judged, so a match that itself holds non-word characters can still be one.
 */
export function wholeWordAt(
  text: string,
  index: number,
  length: number
): boolean {
  return (
    !isSessionSearchWordChar(codePointBefore(text, index)) &&
    !isSessionSearchWordChar(codePointAtIndex(text, index + length))
  );
}

/** A local hit's `docId`: the message's 1-based transcript line. */
export function lineDocId(line: number): string {
  return `line:${line}`;
}

type SessionSearchSummaryField = NonNullable<SearchableString['summaryField']>;

/** A cloud title or working-directory hit's stable `docId`. */
export function sessionSearchMetadataDocId(
  sessionId: string,
  field: SessionSearchSummaryField
): string {
  return `session:${sessionId}:${field}`;
}

/** Which session field a title/cwd hit's stable docId names. */
export function sessionSearchMetadataField(
  docId: string
): SessionSearchSummaryField | undefined {
  const field = /^session:[^:]+:(title|cwd)$/.exec(docId)?.[1];
  return field === 'title' || field === 'cwd' ? field : undefined;
}

/** Who said the text a hit came from; see {@link SessionSearchHitFields}. */
function sessionSearchHitLabel(source: SearchableString): string {
  if (source.summaryField) return source.summaryField;
  if (source.kind === SessionSearchDocKind.ToolUse)
    return source.toolName ?? 'tool';
  if (source.kind === SessionSearchDocKind.ToolResult) return '\u2192';
  if (isSystemNotice(source)) return 'system';
  return source.role === MessageRole.User ? 'human' : 'assistant';
}

/**
 * A hit for the searchable text `source` names, with the snippets built from
 * its matches. `messageRole` is the persisted role when it is `user` or
 * `assistant`, so a tool result, which persists as `user`, carries `user`.
 * A harness notice also persists as `user` and carries none.
 */
export function buildSessionSearchHit(
  docId: string,
  source: SearchableString,
  snippets: readonly string[]
): SessionSearchHitFields {
  const messageRole =
    !isSystemNotice(source) &&
    (source.role === 'user' || source.role === 'assistant')
      ? source.role
      : undefined;
  return {
    docId,
    kind: source.kind,
    ...(source.toolName !== undefined ? { toolName: source.toolName } : {}),
    ...(messageRole ? { messageRole } : {}),
    label: sessionSearchHitLabel(source),
    snippets: [...snippets],
  };
}
