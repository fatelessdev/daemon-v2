import { createHash } from 'node:crypto';

import {
  formatBytes,
  REPL_OUTPUT_MAX_BYTES,
} from '@factory/droid-core/tools/definitions/cli/script';
import { boundText } from '@factory/droid-core/tools/utils/large-output';
import { TOOL_LLM_ID_READ } from '@factory/droid-sdk-core/protocol/tools';
import { MetaError } from '@factory/logging/errors';
import { isRawJson, isRecord } from '@factory/utils/json';

import {
  REPL_ECHOED_RESULT_MIN_BYTES,
  REPL_RETAINED_RESULTS_MAX_BYTES,
} from '@/repl/constants';
import type { FramePayload } from '@/repl/protocol/types';
import {
  omitScriptImageData,
  retainedResultLabel,
  retainedResultName,
} from '@/repl/ScriptRunPolicy';
import type { EchoedOutput, EchoForm, RetainedEntry } from '@/repl/types';

type ContentBlock = { type: string; text?: unknown };

function isContentBlockArray(content: unknown): content is ContentBlock[] {
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((block) => isRecord(block) && typeof block.type === 'string')
  );
}

/**
 * A nested result as lines a reader can page and grep: a string as is, text
 * blocks as their text, an object's non-string fields one per line and then
 * each string field under `<field>:`, anything else as indented JSON.
 */
export function readableResult(content: unknown): string {
  if (typeof content === 'string') return content;
  if (isContentBlockArray(content)) {
    return content
      .map((block) =>
        block.type === 'text' && typeof block.text === 'string'
          ? block.text
          : JSON.stringify(block, omitScriptImageData)
      )
      .join('\n');
  }
  const value = omitScriptImageData('', content);
  if (!isRecord(value)) {
    return JSON.stringify(value, omitScriptImageData, 2) ?? '';
  }
  const fields = Object.entries(value).filter(
    ([, field]) => field !== undefined
  );
  return [
    ...fields.flatMap(([name, field]) =>
      typeof field === 'string'
        ? []
        : [`${name}: ${JSON.stringify(field, omitScriptImageData)}`]
    ),
    ...fields.flatMap(([name, field]) =>
      typeof field === 'string' ? [`${name}:\n${field}`] : []
    ),
  ].join('\n');
}

/** How a notice names a retained result's whole: its section in the Script log. */
function retainedLogPointer(handle: string, logPath: string): string {
  return `## ${handle} in ${logPath}`;
}

/** A retained result as the Script log records it: its handle line, then the result as readable lines. */
export function retainedLogSection(
  entry: RetainedEntry,
  content: unknown
): { heading: string; body: string } {
  return {
    heading: `## ${entry.handle} ${retainedResultName(entry)} (${formatBytes(entry.bytes)})`,
    body: readableResult(content),
  };
}

// A slot is UTF-8 bytes, and a well-formed string digests as its UTF-8 so an
// echo of a slot matches it. A string with a lone surrogate has no UTF-8
// (the encoder writes U+FFFD for it, as it does for `toWellFormed()`), so it
// digests as its code units, in a domain of their own: the UTF-16 bytes of
// one string can be the UTF-8 bytes of another of the same UTF-8 length.
const digest = (text: Buffer | string): string => {
  const encoding =
    typeof text === 'string' && !text.isWellFormed() ? 'utf16le' : 'utf8';
  return createHash('sha1')
    .update(encoding)
    .update(typeof text === 'string' ? Buffer.from(text, encoding) : text)
    .digest('base64');
};

// A text() of more than the Script's whole output budget is refused in the
// worker, so a result over it is never echoed: keeping it would only evict
// results that could be.
function echoForm(text: Buffer | string): EchoForm | undefined {
  const bytes =
    typeof text === 'string' ? Buffer.byteLength(text) : text.length;
  if (bytes < REPL_ECHOED_RESULT_MIN_BYTES || bytes > REPL_OUTPUT_MAX_BYTES) {
    return undefined;
  }
  return { bytes, hash: digest(text) };
}

/**
 * What a program can echo whole: each slot of the frame, already bytes, or a
 * string result small enough to have travelled inline. A text() echoes a
 * result as the slots it arrived in, so a structured result's inline fields
 * are its own to render.
 */
function echoForms(value: unknown, payload: FramePayload): EchoForm[] {
  const texts: (Buffer | string)[] =
    payload.slots.length > 0
      ? payload.slots.map((slot) => slot.data)
      : typeof value === 'string'
        ? [value]
        : [];
  return texts.map(echoForm).filter((form) => form !== undefined);
}

/**
 * The head and tail of an echoed result within its tool's result budget
 * around the one notice, which names the log section holding the whole. The
 * tail usually carries how the output ended (a summary, the failing
 * assertion, the final error), which a head-only preview always dropped.
 */
function retainedPreview(entry: RetainedEntry, shown: string): string {
  const whole =
    entry.logPath === undefined
      ? 'not in the log, fetch it again'
      : retainedLogPointer(entry.handle, entry.logPath);
  return boundText(shown, entry.budgetBytes, whole).text;
}

/**
 * A Read that delivered the file's bytes as they were: no window was asked
 * for, no line numbers were added (numbered text is longer than the file, so
 * its size says nothing about where the file ended), and the file was read.
 */
function isWholeFileRead(
  input: Readonly<Record<string, unknown>>,
  isError: boolean
): boolean {
  return (
    !isError &&
    input.offset === undefined &&
    input.limit === undefined &&
    input.line_numbers !== true
  );
}

type SessionResults = { issued: number; entries: Set<RetainedEntry> };

/**
 * Nested results each session's Scripts have received, by handle, kept as
 * fingerprints to recognise a later echo. Handles count up per session and
 * restart at r1 with the process. Only results with text large enough to
 * count as an echo are kept, oldest evicted first past the process-wide
 * byte bound, which also bounds the logs the kept results pin on disk; the
 * whole result lives in its Script's log. A Read is never kept: the file is
 * its record.
 */
export class RetainedResults {
  private readonly sessions = new Map<string, SessionResults>();

  /** Every entry issued, with its session. */
  private readonly issued = new WeakMap<RetainedEntry, SessionResults>();

  /** Every kept entry, oldest first. */
  private readonly kept = new Set<RetainedEntry>();

  private keptBytes = 0;

  private readonly maxBytes: number;

  constructor(maxBytes = REPL_RETAINED_RESULTS_MAX_BYTES) {
    this.maxBytes = maxBytes;
  }

  /**
   * The session's next result under its handle, issued before its row is
   * written so the row's cut and the log section can name it, and kept once
   * the program has the result.
   */
  issue(
    sessionId: string,
    call: {
      toolName: string;
      input: Readonly<Record<string, unknown>>;
      bytes: number;
      budgetBytes: number;
    }
  ): RetainedEntry {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = { issued: 0, entries: new Set() };
      this.sessions.set(sessionId, session);
    }
    session.issued += 1;
    const entry: RetainedEntry = {
      handle: `r${session.issued}`,
      toolName: call.toolName,
      label: retainedResultLabel(call.toolName, call.input),
      bytes: call.bytes,
      budgetBytes: call.budgetBytes,
      forms: [],
    };
    this.issued.set(entry, session);
    return entry;
  }

  /** Fingerprint an issued result and keep it, once the program has it. */
  retain(
    entry: RetainedEntry,
    params: {
      input: Readonly<Record<string, unknown>>;
      value: unknown;
      payload: FramePayload;
      isError: boolean;
    }
  ): void {
    const session = this.issued.get(entry);
    if (!session) {
      throw new MetaError('Script result handle was never issued');
    }
    // The file holds a Read's bytes, so the Read is never kept, and a Read of
    // a whole Script log puts every result it delivered in the program's
    // hands: the program named the path, and the direct tool returns those
    // bytes whole, so cutting them from a later text() would only buy a
    // second Read. A windowed Read delivered only its window, a numbered one
    // text that is not the file's, and a whole Read only the log as it
    // stood: a section appended behind its snapshot stays kept.
    if (entry.toolName === TOOL_LLM_ID_READ) {
      if (isWholeFileRead(params.input, params.isError)) {
        this.release(session, params.input.file_path, params.payload.textBytes);
      }
      return;
    }
    entry.forms = echoForms(params.value, params.payload);
    if (entry.forms.length === 0) return;
    session.entries.add(entry);
    this.kept.add(entry);
    this.keptBytes += entry.bytes;
    for (const oldest of this.kept) {
      if (this.keptBytes <= this.maxBytes) break;
      this.forget(oldest);
    }
  }

  /** Stop keeping every result of the session whose section the Read of its log delivered: those within the `bytes` it returned. */
  private release(
    session: SessionResults,
    filePath: unknown,
    bytes: number
  ): void {
    if (typeof filePath !== 'string') return;
    for (const entry of session.entries) {
      if (
        entry.logPath === filePath &&
        entry.logEnd !== undefined &&
        entry.logEnd <= bytes
      ) {
        this.forget(entry);
      }
    }
  }

  private forget(entry: RetainedEntry): void {
    if (!this.kept.delete(entry)) return;
    this.keptBytes -= entry.bytes;
    this.issued.get(entry)?.entries.delete(entry);
  }

  /** The logs a session's kept results still point at; a preview may name any of them. */
  logPaths(sessionId: string): ReadonlySet<string> {
    const paths = new Set<string>();
    for (const entry of this.sessions.get(sessionId)?.entries ?? []) {
      if (entry.logPath !== undefined) paths.add(entry.logPath);
    }
    return paths;
  }

  /**
   * `value`, a text() argument, with each string that reproduces a large
   * kept result whole replaced by its head and tail and where the rest is;
   * an echo within its tool's budget passes and is counted. An echo is known
   * by its length and digest, so only a whole result, or a whole slot of
   * one, is one: text a program built from a result is the program's own. A
   * Read is never kept, so a file's bytes pass whole.
   */
  echoes(sessionId: string, value: unknown): EchoedOutput {
    const entries = this.sessions.get(sessionId)?.entries;
    if (!entries?.size) return { value, previewed: 0, echoed: [] };
    const sizes = new Set<number>();
    for (const entry of entries) {
      for (const form of entry.forms) sizes.add(form.bytes);
    }
    // Newest first so a result fetched twice is named by its latest handle.
    const newest = [...entries].reverse();
    const previewed = new Set<RetainedEntry>();
    const echoed: string[] = [];
    const leaf = (text: string): string => {
      const bytes = Buffer.byteLength(text);
      if (!sizes.has(bytes)) return text;
      const digested = digest(text);
      const entry = newest.find((candidate) =>
        candidate.forms.some(
          (form) => form.bytes === bytes && form.hash === digested
        )
      );
      if (entry === undefined) return text;
      if (bytes <= entry.budgetBytes) {
        echoed.push(text);
        return text;
      }
      previewed.add(entry);
      return retainedPreview(entry, text);
    };
    const walk = (item: unknown): unknown => {
      if (typeof item === 'string') return leaf(item);
      if (Array.isArray(item)) {
        let copy: unknown[] | undefined;
        item.forEach((element, index) => {
          const walked = walk(element);
          if (walked !== element) {
            copy ??= [...item];
            copy[index] = walked;
          }
        });
        return copy ?? item;
      }
      // A raw JSON value is a number's text the frame reader kept where a
      // double would not hold it (`exactNumbers`): no structure of the
      // program's, and no string it echoed.
      if (isRawJson(item)) return item;
      if (!isRecord(item)) return item;
      let changed = false;
      const fields = Object.entries(item).map(([key, element]) => {
        const walked = walk(element);
        changed ||= walked !== element;
        return [key, walked] as const;
      });
      // Defined, not assigned, so an own `__proto__` key stays a field.
      return changed ? Object.fromEntries(fields) : item;
    };
    return { value: walk(value), previewed: previewed.size, echoed };
  }
}
