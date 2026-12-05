import {
  SessionListingMessageEventSchema,
  SessionListingTextBlockSchema,
} from '@factory/common/session';
import {
  isSystemNotice,
  MessageRole,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { cleanMessage } from '../messages';
import {
  MAX_SPAN_CHARS,
  MAX_SPAN_MESSAGES,
  MAX_SPANS_PER_SESSION,
  MIN_SPAN_CHARS,
} from './constants';
import { withoutSystemReminders } from './extract';
import { MessageEventIdSchema } from './schemas';

import type { ComposedSpans, SessionSpanRow, SessionSpanTail } from './types';

/**
 * Turning a transcript into the stretches of conversation semantic search
 * embeds and returns. The local session index and the cloud both build spans
 * here, so a vector a device computed describes exactly the text the cloud
 * rebuilds from the same messages.
 *
 * Content selection is much narrower than the lexical extractor's,
 * deliberately. Adding text to a lexical match can only cost a wasted scan;
 * adding it to a span moves what the span is *about*. Tool output dominates a
 * transcript by character count, so it is dropped along with thinking and tool
 * arguments, and only user and assistant prose remains.
 *
 * Spans are grouped greedily, one message at a time, so every group but the last
 * is final the moment the next message arrives. That is what lets a resumed
 * refresh extend a transcript's spans without re-reading it: it re-reads only
 * from the first line of the last group (the *tail*), which is where a full
 * rebuild would also have been at that point.
 */

const TOOL_RESULT_BLOCK_TYPE = 'tool_result';

/**
 * The prose of one text block, as lexical search reads the same block: no
 * system reminder but an allowlisted one's heading (a mission worker's
 * bootstrap also holds a long hidden handbook, which would leak harness text
 * and use up the span cap), then the listing's own cleaning.
 */
function proseOf(text: string): string {
  return cleanMessage(withoutSystemReminders(text));
}

/**
 * The id of a transcript line that is a message, which spans and hits record.
 * An empty id names no message, so it reads as none.
 */
export function messageEventIdOf(event: unknown): string | undefined {
  const parsed = MessageEventIdSchema.safeParse(event);
  return parsed.success && parsed.data.id !== '' ? parsed.data.id : undefined;
}

/**
 * The prose one persisted event contributes to a span, prefixed with who said
 * it, or undefined when it contributes none.
 *
 * A tool result persists with `role: 'user'`, so the role alone reports tool
 * output as something a person said; a message carrying a `tool_result` block
 * contributes nothing. The text blocks of one message become one utterance, so
 * a line is the unit a span starts at and the tail can be a byte offset.
 *
 * `isUserVisible` comes from the session-listing projection, so a message the
 * session list hides is never a span either.
 */
export function utteranceOfEvent(
  event: unknown,
  isUserVisible: boolean
): string | undefined {
  if (!isUserVisible) return undefined;
  const parsed = SessionListingMessageEventSchema.safeParse(event);
  if (!parsed.success) return undefined;
  const { role, content } = parsed.data.message;
  if (
    isSystemNotice(parsed.data.message) ||
    (role !== MessageRole.User && role !== MessageRole.Assistant)
  ) {
    return undefined;
  }

  let text: string;
  if (typeof content === 'string') {
    text = proseOf(content);
  } else {
    const parts: string[] = [];
    for (const block of content) {
      if (
        typeof block === 'object' &&
        block !== null &&
        'type' in block &&
        block.type === TOOL_RESULT_BLOCK_TYPE
      ) {
        return undefined;
      }
      const textBlock = SessionListingTextBlockSchema.safeParse(block);
      if (!textBlock.success) continue;
      const prose = proseOf(textBlock.data.text);
      if (prose.length > 0) parts.push(prose);
    }
    text = parts.join(' ');
  }
  if (text.length === 0) return undefined;
  const speaker = role === MessageRole.User ? 'human' : 'assistant';
  // One message can exceed the whole budget. Truncating keeps it from becoming
  // a span nothing can hold, and the opening of a long message is usually the
  // memorable part.
  return `${speaker}: ${text}`.slice(0, MAX_SPAN_CHARS);
}

/**
 * Groups utterances into spans under the character and message caps, starting
 * from a stored tail.
 *
 * The separator is charged against the character budget: joining n utterances
 * inserts n-1 newlines, and a composer that budgets only the utterances emits
 * spans up to {@link MAX_SPAN_MESSAGES} - 1 characters over the cap.
 *
 * A message id seen earlier in the same pass is skipped. Transcripts written
 * before the append path rejected duplicates can repeat one, and the cloud
 * stores each id once, so both sides must group as if it appeared once.
 */
export class SpanComposer {
  private readonly spans: SessionSpanRow[] = [];

  private readonly seenEventIds = new Set<string>();

  private nextIndex: number;

  private group: string[] = [];

  private groupChars = 0;

  private groupOffset = 0;

  private groupLineStart = 0;

  private groupLineEnd = 0;

  private groupFirstEventId: string | undefined;

  private groupLastEventId: string | undefined;

  constructor(start: SessionSpanTail) {
    this.nextIndex = start.spanTailIndex;
  }

  /** Feed one transcript line, identified by its 1-based number and byte offset. */
  add(line: {
    number: number;
    offset: number;
    utterance?: string;
    eventId?: string;
  }): void {
    const { utterance, eventId } = line;
    if (eventId !== undefined) {
      if (this.seenEventIds.has(eventId)) return;
      this.seenEventIds.add(eventId);
    }
    if (utterance === undefined || this.nextIndex >= MAX_SPANS_PER_SESSION) {
      return;
    }
    if (
      this.group.length >= MAX_SPAN_MESSAGES ||
      (this.group.length > 0 &&
        this.groupChars + 1 + utterance.length > MAX_SPAN_CHARS)
    ) {
      this.seal();
      if (this.nextIndex >= MAX_SPANS_PER_SESSION) return;
    }
    if (this.group.length === 0) {
      this.groupOffset = line.offset;
      this.groupLineStart = line.number;
      this.groupChars = utterance.length;
      this.groupFirstEventId = eventId;
    } else {
      this.groupChars += 1 + utterance.length;
    }
    this.groupLineEnd = line.number;
    this.groupLastEventId = eventId;
    this.group.push(utterance);
  }

  /**
   * The spans composed so far, including the still-open last group when it is
   * long enough, and the tail a later pass resumes from.
   *
   * `endOffset` and `lineCount` describe where this pass stopped reading: the
   * byte after the last consumed line, and how many lines precede it.
   */
  finish(end: { endOffset: number; lineCount: number }): ComposedSpans {
    const grouping = this.group.length > 0;
    const open = grouping ? this.groupSpan(this.nextIndex) : undefined;
    return {
      spans: open === undefined ? this.spans : [...this.spans, open],
      tail: {
        spanTailOffset: grouping ? this.groupOffset : end.endOffset,
        spanTailLine: grouping ? this.groupLineStart - 1 : end.lineCount,
        spanTailIndex: this.nextIndex,
      },
    };
  }

  private groupSpan(index: number): SessionSpanRow | undefined {
    const text = this.group.join('\n');
    if (text.length < MIN_SPAN_CHARS) return undefined;
    return {
      spanIndex: index,
      lineStart: this.groupLineStart,
      lineEnd: this.groupLineEnd,
      text,
      ...(this.groupFirstEventId !== undefined &&
      this.groupLastEventId !== undefined
        ? {
            firstEventId: this.groupFirstEventId,
            lastEventId: this.groupLastEventId,
          }
        : {}),
    };
  }

  private seal(): void {
    const span = this.groupSpan(this.nextIndex);
    if (span !== undefined) {
      this.spans.push(span);
      this.nextIndex += 1;
    }
    this.group = [];
    this.groupChars = 0;
    this.groupFirstEventId = undefined;
    this.groupLastEventId = undefined;
  }
}

/**
 * What the embedder is given for a span: the session's title, trimmed, on a
 * line before the span's text, or the text alone for an untitled session.
 * The title places a stretch of conversation in what the session was about,
 * which the span itself rarely says. The device and the cloud's fallback
 * embedder both compose it here, so a vector from either describes the same
 * input; a stored vector is reused only for an input with the same hash.
 */
export function spanEmbeddingInput(
  title: string | undefined,
  text: string
): string {
  const trimmed = title?.trim();
  return trimmed ? `${trimmed}\n${text}` : text;
}
