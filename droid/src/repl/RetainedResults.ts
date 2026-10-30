import { boundText } from '@factory/droid-core/tools/utils/large-output';
import { TOOL_LLM_ID_READ } from '@factory/droid-sdk-core/protocol/tools';

import {
  REPL_ECHOED_RESULT_MIN_BYTES,
  REPL_RETAINED_RESULTS_MAX_BYTES,
} from '@/repl/constants';
import type { ReplInnerToolResult } from '@/repl/protocol/types';
import {
  formatBytes,
  omitScriptImageData,
  retainedResultLabel,
  retainedResultName,
} from '@/repl/ScriptRunPolicy';
import type { EchoForm, RetainedEntry } from '@/repl/types';

type ContentBlock = { type: string; text?: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isContentBlockArray(content: unknown): content is ContentBlock[] {
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((block) => isRecord(block) && typeof block.type === 'string')
  );
}

/** A nested result as the program sees it serialized, image data omitted. */
function serializedResultContent(
  content: ReplInnerToolResult['content']
): string {
  return typeof content === 'string'
    ? content
    : (JSON.stringify(content, omitScriptImageData) ?? '');
}

/**
 * A nested result as lines a reader can page and grep: a string as is, text
 * blocks as their text, an object's non-string fields one per line and then
 * each string field under `<field>:`, anything else as indented JSON.
 */
export function readableResult(
  content: ReplInnerToolResult['content']
): string {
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

/** A retained result as the Script log records it: its handle line, then the result as readable lines. */
export function retainedLogSection(
  entry: RetainedEntry,
  content: ReplInnerToolResult['content']
): { heading: string; body: string } {
  return {
    heading: `## ${entry.handle} ${retainedResultName(entry)} (${formatBytes(entry.bytes)})`,
    body: readableResult(content),
  };
}

function echoForm(text: string): EchoForm | undefined {
  const bytes = Buffer.byteLength(text);
  if (bytes < REPL_ECHOED_RESULT_MIN_BYTES) return undefined;
  const escaped = JSON.stringify(text).slice(1, -1);
  return { text, escaped: escaped === text ? text : escaped, bytes };
}

function echoForms(
  content: ReplInnerToolResult['content'],
  serialized: string
): Pick<RetainedEntry, 'whole' | 'parts'> {
  const present = (forms: (EchoForm | undefined)[]) =>
    forms.filter((form) => form !== undefined);
  if (typeof content === 'string')
    return { parts: present([echoForm(content)]) };
  if (isContentBlockArray(content)) {
    return {
      parts: present(
        content.map((block) =>
          typeof block.text === 'string' ? echoForm(block.text) : undefined
        )
      ),
    };
  }
  const whole = echoForm(serialized);
  const value = omitScriptImageData('', content);
  const parts = isRecord(value)
    ? present(
        Object.values(value).map((field) =>
          typeof field === 'string' ? echoForm(field) : undefined
        )
      )
    : [];
  return whole === undefined ? { parts } : { whole, parts };
}

function formFootprint(form: EchoForm): number {
  return (
    form.bytes +
    (form.escaped === form.text ? 0 : Buffer.byteLength(form.escaped))
  );
}

/** Whether a verbatim echo of `form` is cut: it exceeds its tool's result budget. */
function previewable(entry: RetainedEntry, form: EchoForm): boolean {
  return form.bytes > entry.budgetBytes;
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
      : `## ${entry.handle} in ${entry.logPath}`;
  return boundText(shown, entry.budgetBytes, whole).text;
}

type SessionResults = { issued: number; entries: Set<RetainedEntry> };

/**
 * Nested results each session's Scripts have received, by handle, kept to
 * recognise a later echo. Handles count up per session and restart at r1
 * with the process. Only results with text large enough to count as an echo
 * are kept, oldest evicted first once the process-wide byte bound is passed;
 * the whole result lives in its Script's log. A Read is never kept: the file
 * is its record.
 */
export class RetainedResults {
  private readonly sessions = new Map<string, SessionResults>();

  /** Every kept entry, oldest first, with its session and footprint. */
  private readonly kept = new Map<
    RetainedEntry,
    { session: SessionResults; bytes: number }
  >();

  private bytes = 0;

  private readonly maxBytes: number;

  constructor(maxBytes = REPL_RETAINED_RESULTS_MAX_BYTES) {
    this.maxBytes = maxBytes;
  }

  retain(params: {
    sessionId: string;
    toolName: string;
    input: Readonly<Record<string, unknown>>;
    content: ReplInnerToolResult['content'];
    budgetBytes: number;
  }): RetainedEntry {
    let session = this.sessions.get(params.sessionId);
    if (!session) {
      session = { issued: 0, entries: new Set() };
      this.sessions.set(params.sessionId, session);
    }
    session.issued += 1;
    const serialized = serializedResultContent(params.content);
    const call = {
      handle: `r${session.issued}`,
      toolName: params.toolName,
      label: retainedResultLabel(params.toolName, params.input),
      bytes: Buffer.byteLength(serialized),
      budgetBytes: params.budgetBytes,
    };
    // The file holds a Read's bytes, so the Read is never kept, and a kept
    // result its text contains is now reachable whole from the file: the
    // program named the path and the range, and the direct tool returns those
    // bytes whole, so cutting them from a later text() would only buy a
    // second Read. A Read of a Script log releases every result in it.
    if (params.toolName === TOOL_LLM_ID_READ) {
      if (typeof params.content === 'string') {
        this.release(session, params.content);
      }
      return { ...call, parts: [] };
    }
    const entry: RetainedEntry = {
      ...call,
      ...echoForms(params.content, serialized),
    };
    const footprint = [
      ...(entry.whole ? [entry.whole] : []),
      ...entry.parts,
    ].reduce((total, form) => total + formFootprint(form), 0);
    if (footprint === 0 || footprint > this.maxBytes) return entry;
    session.entries.add(entry);
    this.kept.set(entry, { session, bytes: footprint });
    this.bytes += footprint;
    for (const oldest of this.kept.keys()) {
      if (this.bytes <= this.maxBytes) break;
      this.forget(oldest);
    }
    return entry;
  }

  /** Stop keeping every result of the session whose previewable text `held` contains. */
  private release(session: SessionResults, held: string): void {
    for (const entry of session.entries) {
      const forms = [...(entry.whole ? [entry.whole] : []), ...entry.parts];
      if (
        forms.some(
          (form) => previewable(entry, form) && held.includes(form.text)
        )
      ) {
        this.forget(entry);
      }
    }
  }

  private forget(entry: RetainedEntry): void {
    const kept = this.kept.get(entry);
    if (!kept) return;
    this.kept.delete(entry);
    kept.session.entries.delete(entry);
    this.bytes -= kept.bytes;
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
   * Bytes of `text` that reproduce a kept result verbatim, raw or as it
   * appears inside JSON.stringify output: the whole result when echoed whole,
   * else each part echoed. Capped at the text's own size so overlapping
   * results cannot report more echo than was emitted.
   */
  echoedBytes(sessionId: string, text: string): number {
    const emitted = Buffer.byteLength(text);
    const entries = this.sessions.get(sessionId)?.entries;
    if (!entries || emitted < REPL_ECHOED_RESULT_MIN_BYTES) return 0;
    const echoes = (form: EchoForm) =>
      form.text.length <= text.length &&
      (text.includes(form.text) || text.includes(form.escaped));
    let echoed = 0;
    for (const entry of entries) {
      if (entry.whole && echoes(entry.whole)) {
        echoed += entry.whole.bytes;
        continue;
      }
      for (const part of entry.parts) {
        if (echoes(part)) echoed += part.bytes;
      }
    }
    return Math.min(echoed, emitted);
  }

  /**
   * Replace each verbatim echo of a large kept result with its head and tail
   * and where the rest is. Only the raw form is replaced: a JSON.stringify-escaped echo
   * is part of a structure the program built, and cutting inside it would
   * leave that structure unparseable, so it stays and is counted as
   * passthrough. A Read is never kept, and `retain` released every result
   * its text held, so a file's bytes pass whole.
   */
  preview(
    sessionId: string,
    text: string
  ): { text: string; previewed: number } {
    const entries = this.sessions.get(sessionId)?.entries;
    if (!entries) return { text, previewed: 0 };
    // Newest first so a result fetched twice is named by its latest handle,
    // then longest first so a result contained in a larger one is not cut out
    // of it before the larger one is matched.
    const candidates = [...entries]
      .flatMap((entry) =>
        [...(entry.whole ? [entry.whole] : []), ...entry.parts]
          .filter(
            (form) =>
              previewable(entry, form) && form.text.length <= text.length
          )
          .map((form) => ({ entry, form }))
      )
      .reverse()
      .sort((left, right) => right.form.text.length - left.form.text.length);
    const previewed = new Set<RetainedEntry>();
    let previewedText = text;
    for (const { entry, form } of candidates) {
      if (!previewedText.includes(form.text)) continue;
      const shown =
        form === entry.whole
          ? readableResult(JSON.parse(form.text))
          : form.text;
      previewedText = previewedText
        .split(form.text)
        .join(retainedPreview(entry, shown));
      previewed.add(entry);
    }
    return { text: previewedText, previewed: previewed.size };
  }
}
