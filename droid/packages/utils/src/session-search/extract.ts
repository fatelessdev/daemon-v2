import {
  SessionListingMessageEventSchema,
  SessionListingTextBlockSchema,
} from '@factory/common/session';
import { SessionSearchDocKind } from '@factory/droid-sdk-core/protocol/daemon';
import {
  isSystemNotice,
  MessageRole,
  systemNoticeMarker,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { SPAN_REMINDER_ALLOWLIST } from './constants';
import { SearchableBlockSchema, SessionStartTextSchema } from './schemas';

import type {
  PersistedStringLocation,
  SearchableBlock,
  SearchableMessage,
  SearchableString,
} from './types';

/**
 * Which text in a persisted message is searchable.
 *
 * The local session index and the cloud search table both read this, so a
 * query matches the same text on either side. A change to what is selected
 * here is a change to both projections and needs a projection version bump on
 * each side.
 */

/** Invisible characters a tag can hide behind. */
const INVISIBLE =
  '\\u00ad\\u180e\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2064\\ufeff';
/** What may sit between `<`, `/` and a tag's name. */
const TAG_GAP = `[\\s${INVISIBLE}]*`;

/** One ASCII letter of a tag name in any width and case. */
function tagNameLetter(char: string): string {
  const fullwidth = (c: string) =>
    String.fromCodePoint((c.codePointAt(0) ?? 0) + 0xfee0);
  return `[${char.toLowerCase()}${char.toUpperCase()}${fullwidth(char.toLowerCase())}${fullwidth(char.toUpperCase())}]`;
}

/**
 * A tag name in any width and case, with invisible characters between its
 * letters. Exactly one repetition may consume a run of invisible characters at
 * any point: two adjacent ones (a letter's trailing run beside the separator
 * or the closing gap) let the engine split the run every way and backtrack
 * quadratically on a long run that ends in a mismatch.
 */
function tagNamePattern(name: string): string {
  let pattern = '';
  let previous: string | undefined;
  for (const char of name) {
    if (char === '-' || char === '_') {
      pattern += `[-_\\uff0d\\uff3f\\s${INVISIBLE}]*`;
    } else {
      if (previous !== undefined && previous !== '-' && previous !== '_') {
        pattern += `[${INVISIBLE}]*`;
      }
      pattern += tagNameLetter(char);
    }
    previous = char;
  }
  return pattern;
}

/** A tag named `name` in any case, width or spacing, opening or closing. */
function anySpellingTag(name: string, closing: boolean): string {
  return `[<\\uff1c\\ufe64]${TAG_GAP}${closing ? `[/\\uff0f]${TAG_GAP}` : ''}${tagNamePattern(name)}${TAG_GAP}[>\\uff1e\\ufe65]`;
}

/**
 * A system reminder the harness injected: its opening tag starts a line, in
 * any case, width or spacing, and the block runs through the first
 * closing tag, or to the end of the text when it was cut off before closing.
 * The line break before it goes with it. An opening tag inside a line is
 * text, such as a file a tool read.
 */
const SYSTEM_REMINDER_BLOCK_PATTERN = new RegExp(
  `(?:^|\\n)[ \\t]*${anySpellingTag('system-reminder', false)}([\\s\\S]*?)(?:${anySpellingTag('system-reminder', true)}|$)`,
  'g'
);

/**
 * Text without the system reminders the harness injected, which carry the
 * same tool and skill catalogs in every session and would match a query in
 * all of them. The few kinds {@link SPAN_REMINDER_ALLOWLIST} names state facts
 * about the session itself, so their heading stays.
 */
export function withoutSystemReminders(text: string): string {
  if (!/[<\uff1c\ufe64]/.test(text)) return text;
  return text.replaceAll(
    SYSTEM_REMINDER_BLOCK_PATTERN,
    (_block, body: string) => {
      for (const entry of SPAN_REMINDER_ALLOWLIST) {
        const kept = entry.pattern.exec(body);
        if (kept) return ` ${kept[0].trim()} `;
      }
      return '';
    }
  );
}

/**
 * A skill the Skill tool loaded, as its result frames it: the optional
 * `Skill "<name>" is now active.` line, then a `<skill name="...">` block
 * through its closing line, or to the end of a result cut off before it.
 */
const SKILL_BODY_PATTERN =
  /(?<=^|\n)(?:Skill "[^"\n]*" is now active\.[ \t]*\n\s*)?<skill name="[^"\n]*"[^>\n]*>[\s\S]*?(?:\n<\/skill>[ \t]*(?=\n|$)|$)/g;

/**
 * Where {@link withoutInjectedText} would cut a block's text: each system
 * reminder outside its allowlisted heading and, in a tool result, each skill
 * body. Offsets are UTF-16 indices into `text`. A reader that matches raw
 * transcript bytes rather than the projection uses this to drop the matches
 * the projection would not hold.
 */
export function injectedTextRanges(
  text: string,
  kind: SessionSearchDocKind,
  role: string | undefined
): (readonly [number, number])[] {
  if (
    role !== MessageRole.User ||
    (kind !== SessionSearchDocKind.MessageText &&
      kind !== SessionSearchDocKind.ToolResult)
  )
    return [];
  const ranges: (readonly [number, number])[] = [];
  if (/[<\uff1c\ufe64]/.test(text)) {
    for (const block of text.matchAll(
      new RegExp(SYSTEM_REMINDER_BLOCK_PATTERN.source, 'gd')
    )) {
      const start = block.index;
      const end = start + block[0].length;
      const bodyStart = block.indices?.[1]?.[0] ?? end;
      const body = block[1] ?? '';
      let kept: readonly [number, number] | undefined;
      for (const entry of SPAN_REMINDER_ALLOWLIST) {
        const heading = entry.pattern.exec(body);
        if (heading) {
          kept = [
            bodyStart + heading.index,
            bodyStart + heading.index + heading[0].length,
          ];
          break;
        }
      }
      ranges.push(
        ...(kept
          ? [[start, kept[0]] as const, [kept[1], end] as const]
          : [[start, end] as const])
      );
    }
  }
  if (
    kind === SessionSearchDocKind.ToolResult &&
    text.includes('<skill name="')
  ) {
    for (const body of text.matchAll(SKILL_BODY_PATTERN)) {
      ranges.push([body.index, body.index + body[0].length]);
    }
  }
  return ranges;
}

/** A tool result without the skill bodies the Skill tool loaded into it. */
function withoutSkillBodies(text: string): string {
  return text.includes('<skill name="')
    ? text.replaceAll(SKILL_BODY_PATTERN, '')
    : text;
}

/**
 * A block's text without what the harness injected into a message from the
 * user's side: system reminders, and in a tool result the skill bodies the
 * Skill tool loaded. What a person typed, what the agent wrote and ordinary
 * tool calls and output stay searchable; an automation's prompt follows its
 * reminders as plain text, so it stays too.
 */
function withoutInjectedText(block: SearchableBlock): SearchableBlock {
  if (
    block.kind !== SessionSearchDocKind.MessageText &&
    block.kind !== SessionSearchDocKind.ToolResult
  )
    return block;
  const text = withoutSystemReminders(block.text);
  return {
    ...block,
    text:
      block.kind === SessionSearchDocKind.ToolResult
        ? withoutSkillBodies(text)
        : text,
  };
}

/**
 * Tool arguments are free-form, so their values are content while their keys
 * are schema. Recurses because arguments nest.
 */
function jsonValuesOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value === 'number' || typeof value === 'boolean') {
    return [String(value)];
  }
  if (Array.isArray(value)) return value.flatMap(jsonValuesOf);
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).flatMap(jsonValuesOf);
  }
  return [];
}

function searchableBlocksOf(block: unknown): SearchableBlock[] {
  const parsed = SearchableBlockSchema.safeParse(block);
  if (!parsed.success) return [];
  const data = parsed.data;
  switch (data.type) {
    case 'text':
      return [{ kind: SessionSearchDocKind.MessageText, text: data.text }];
    case 'thinking':
      // Not `signature`, which is an opaque provider token.
      return [{ kind: SessionSearchDocKind.MessageText, text: data.thinking }];
    case 'tool_use':
      // A tool's name and arguments are content: a command that was run, a
      // path that was read. Its `id` is not.
      return [
        ...(data.name !== undefined ? [data.name] : []),
        ...jsonValuesOf(data.input),
      ].map((text) => ({
        kind: SessionSearchDocKind.ToolUse,
        text,
        ...(data.name !== undefined ? { toolName: data.name } : {}),
      }));
    case 'tool_result': {
      const result = {
        kind: SessionSearchDocKind.ToolResult,
        ...(data.tool_use_id === undefined
          ? {}
          : { toolUseId: data.tool_use_id }),
      };
      if (typeof data.content === 'string')
        return [{ ...result, text: data.content }];
      return (data.content ?? []).flatMap((nested) => {
        const text = SessionListingTextBlockSchema.safeParse(nested);
        return text.success ? [{ ...result, text: text.data.text }] : [];
      });
    }
    case 'document':
      // Only the plain-text form; a base64 source is bytes, not words.
      return [{ kind: SessionSearchDocKind.Document, text: data.source.data }];
    default: {
      const exhaustive: never = data;
      return exhaustive;
    }
  }
}

/** Whether a value lies in a message's tool call arguments. */
function isToolArgument({ path, objects }: PersistedStringLocation): boolean {
  return (
    objects[0]?.type === 'message' &&
    path[0] === 'message' &&
    path[1] === 'content' &&
    typeof path[2] === 'number' &&
    objects[3]?.type === 'tool_use' &&
    path[3] === 'input'
  );
}

/**
 * Whether a value in a persisted line is searchable text, and which block it
 * belongs to, by the same rules as {@link searchableBlocksOf} and
 * {@link searchableTextOfEvent}: a change to one is a change to the other.
 * Every string, number and boolean in a tool's arguments is, as
 * `jsonValuesOf` reads them; elsewhere only strings are. Undefined for ids,
 * signatures, base64 sources, timestamps, `type` fields, unknown block shapes
 * and anything outside a message's content or the summary's title and
 * working directory.
 */
export function searchableStringAt(
  location: PersistedStringLocation
): SearchableString | undefined {
  const { path, objects } = location;
  const lineType = objects[0]?.type;
  if (location.scalar && !isToolArgument(location)) return undefined;
  if (lineType === 'session_start') {
    const key = path[0];
    return path.length === 1 && (key === 'title' || key === 'cwd')
      ? { kind: SessionSearchDocKind.MessageText, summaryField: key }
      : undefined;
  }
  if (lineType !== 'message' || path[0] !== 'message' || path[1] !== 'content')
    return undefined;
  const message = objects[1];
  const role = message?.role;
  const marker = message && isSystemNotice(message) && systemNoticeMarker();
  if (path.length === 2)
    return { kind: SessionSearchDocKind.MessageText, role, ...marker };
  if (typeof path[2] !== 'number') return undefined;
  const block = objects[3];
  const key = path[3];
  switch (block?.type) {
    case 'text':
    case 'thinking':
      // Not `signature`, which is an opaque provider token.
      return path.length === 4 && key === block.type
        ? { kind: SessionSearchDocKind.MessageText, role, ...marker }
        : undefined;
    case 'tool_use':
      // The name and every argument value, never the call's `id`.
      return (key === 'name' && path.length === 4) || key === 'input'
        ? {
            kind: SessionSearchDocKind.ToolUse,
            role,
            ...(block.name !== undefined ? { toolName: block.name } : {}),
          }
        : undefined;
    case 'tool_result':
      if (key !== 'content') return undefined;
      return path.length === 4 ||
        (path.length === 6 &&
          typeof path[4] === 'number' &&
          path[5] === 'text' &&
          objects[5]?.type === 'text')
        ? {
            kind: SessionSearchDocKind.ToolResult,
            role,
            ...(block.tool_use_id === undefined
              ? {}
              : { toolUseId: block.tool_use_id }),
          }
        : undefined;
    case 'document':
      // Only the plain-text form; a base64 source is bytes, not words.
      return path.length === 5 &&
        key === 'source' &&
        path[4] === 'data' &&
        objects[4]?.type === 'text'
        ? { kind: SessionSearchDocKind.Document, role }
        : undefined;
    default:
      return undefined;
  }
}

/**
 * The text one persisted message says, as opposed to the bytes it occupies.
 *
 * A transcript line is mostly not conversation: message ids, tool call ids,
 * thinking signatures, base64 image sources and timestamps, none of which anyone
 * searches for. Finding a session *by* an id is a different question, wanting an
 * exact lookup rather than a text match.
 * Passing `false` for `stripInjectedText` exposes raw leaves only for bounded
 * verification; callers must still index and display the default projection.
 */
export function searchableMessageOfEvent(
  event: unknown,
  stripInjectedText = true
): SearchableMessage | undefined {
  const parsed = SessionListingMessageEventSchema.safeParse(event);
  if (!parsed.success) return undefined;
  const { message } = parsed.data;
  const { role, content } = message;
  const blocks: SearchableBlock[] =
    typeof content === 'string'
      ? [{ kind: SessionSearchDocKind.MessageText, text: content }]
      : content.flatMap(searchableBlocksOf);
  // Kept even when emptied, so a block's position still names it. Only the
  // user's side carries injected text: a tool result persists as `user`.
  return {
    role,
    ...(isSystemNotice(message) && systemNoticeMarker()),
    blocks: blocks.map((block) =>
      stripInjectedText && role === MessageRole.User
        ? withoutInjectedText(block)
        : block
    ),
  };
}

/**
 * Every searchable string of one transcript line: a message's blocks, or the
 * summary line's title and working directory.
 */
export function searchableTextOfEvent(event: unknown): string[] {
  const start = SessionStartTextSchema.safeParse(event);
  if (start.success) {
    return [start.data.title, start.data.cwd].filter(
      (value): value is string => value !== undefined && value.length > 0
    );
  }
  return (
    searchableMessageOfEvent(event)?.blocks.map((block) => block.text) ?? []
  );
}
