import { statSync } from 'fs';

import { TOOL_RESULT_PENDING_MARKER } from '@factory/common/sessionV2';
import {
  globSearchResultSchema,
  grepContentResultSchema,
  grepFilePathsResultSchema,
  lsResultSchema,
} from '@factory/droid-core/tools/definitions/cli/schema';
import { CUT_NOTICE_PATTERN } from '@factory/droid-core/tools/utils/constants';
import {
  NO_MATCHES_FOUND,
  NO_MATCHING_FILES_FOUND,
  TOOL_LLM_ID_GLOB,
  TOOL_LLM_ID_GREP,
  TOOL_LLM_ID_LS,
  TOOL_LLM_ID_READ,
} from '@factory/droid-sdk-core/protocol/tools';
import { assertNever } from '@factory/utils/errors';
import { tryParseJson } from '@factory/utils/json';
import { toolResultText } from '@factory/utils/messages';

import { getI18n } from '@/i18n';
import { readResultExtent } from '@/repl/ScriptRunPolicy';
import type { ToolExecution } from '@/types/types';
import { ToolRowTone } from '@/utils/enums';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import { formatReminderPath } from '@/utils/systemReminderUtils';
import { pathInWorkingDirectory } from '@/utils/truncate';
import type { ToolRowSegment } from '@/utils/types';

import type {
  directoryEntrySchema,
  grepContentLineSchema,
} from '@factory/droid-core/tools/definitions/cli/schema';
import type { z } from 'zod';

/*
 * What a Read, Grep, Glob or LS call found, from the value it returned. A
 * call a Script made stores that value as its JSON, cut to the row's budget;
 * any other call stores the text it gave the model, one line per hit.
 */

type GrepContentLine = z.infer<typeof grepContentLineSchema>;
type DirectoryEntry = z.infer<typeof directoryEntrySchema>;

/** A Script search's value, by the shape its tool returns. */
type SearchValue =
  | { kind: 'files'; paths: readonly string[] }
  | { kind: 'lines'; records: readonly GrepContentLine[] }
  | { kind: 'entries'; entries: readonly DirectoryEntry[] };

interface StoredSearchValue {
  value: SearchValue;
  /**
   * The notice a cut in the row left, naming where the whole value lives;
   * the value then holds only the records before the cut.
   */
  cutNotice?: string;
  /** The whole records the row kept after its cut. */
  tail?: SearchValue;
}

/** The records an opened search lists before saying how many more it found. */
const SEARCH_BODY_MAX_RECORDS = 20;

export const SEARCH_TOOL_NAMES: ReadonlySet<string> = new Set([
  TOOL_LLM_ID_GREP,
  TOOL_LLM_ID_GLOB,
  TOOL_LLM_ID_LS,
]);

function t(key: string, options?: Record<string, unknown>): string {
  return getI18n().t(key, options);
}

/**
 * Where the last whole element of a JSON array's head ends: just after it,
 * whether or not the comma after it was kept, or just after the `[` when
 * none is whole.
 */
function lastWholeElementEnd(head: string): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = 1;
  for (let index = 0; index < head.length; index++) {
    const char = head[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') {
        inString = false;
        if (depth === 1) end = index + 1;
      }
    } else if (char === '"') {
      inString = true;
    } else if (char === '[' || char === '{') {
      depth++;
    } else if (char === ']' || char === '}') {
      depth--;
      if (depth === 1) end = index + 1;
    }
  }
  return end;
}

/**
 * The whole elements of a JSON array's tail, the end a cut kept: they start
 * where the tail does or just after a comma, and the first start that parses
 * to the array's end is where they do. Undefined when none of the tail is
 * whole.
 */
function parseTailElements(tail: string): unknown[] | undefined {
  if (!tail.trimEnd().endsWith(']')) return undefined;
  let from = tail.length - tail.trimStart().length;
  for (;;) {
    const json = tryParseJson(`[${tail.slice(from)}`);
    if (Array.isArray(json)) return json;
    const comma = tail.indexOf(',', from);
    if (comma < 0) return undefined;
    from = comma + 1;
  }
}

/**
 * A row's JSON array, or, where it was cut, the whole elements before the
 * cut and those after it.
 */
function parseStoredJson(
  row: string
): { json: unknown; cutNotice?: string; tailJson?: unknown[] } | undefined {
  if (!row.startsWith('[')) return undefined;
  const cut = CUT_NOTICE_PATTERN.exec(row);
  if (!cut) {
    const json = tryParseJson(row);
    return json === undefined ? undefined : { json };
  }
  const head = row.slice(0, cut.index);
  const json = tryParseJson(`${head.slice(0, lastWholeElementEnd(head))}]`);
  if (json === undefined) return undefined;
  const tailJson = parseTailElements(row.slice(cut.index + cut[0].length));
  return {
    json,
    cutNotice: cut[0].trim(),
    ...(tailJson === undefined ? {} : { tailJson }),
  };
}

/**
 * `json` as the value `toolName` returns. An empty Grep value is the kind
 * `emptyKind` names, else the kind the input asked for.
 */
function toSearchValue(
  toolName: string,
  input: Record<string, unknown>,
  json: unknown,
  emptyKind?: SearchValue['kind']
): SearchValue | undefined {
  if (toolName === TOOL_LLM_ID_GREP) {
    // A PreToolUse hook can change the mode the stored input asked for, so
    // the value's shape decides wherever it holds a record.
    const records = grepContentResultSchema.safeParse(json);
    const lines: SearchValue | undefined = records.success
      ? { kind: 'lines', records: records.data }
      : undefined;
    const paths = grepFilePathsResultSchema.safeParse(json);
    const files: SearchValue | undefined = paths.success
      ? { kind: 'files', paths: paths.data }
      : undefined;
    const content =
      emptyKind === undefined
        ? input.output_mode === 'content'
        : emptyKind === 'lines';
    return content ? (lines ?? files) : (files ?? lines);
  }
  if (toolName === TOOL_LLM_ID_GLOB) {
    const paths = globSearchResultSchema.safeParse(json);
    return paths.success ? { kind: 'files', paths: paths.data } : undefined;
  }
  if (toolName === TOOL_LLM_ID_LS) {
    const entries = lsResultSchema.safeParse(json);
    return entries.success
      ? { kind: 'entries', entries: entries.data }
      : undefined;
  }
  return undefined;
}

/**
 * The value a successful Grep, Glob or LS call a Script made returned, read
 * from the JSON row it stores; undefined for any other call or row.
 */
function readStoredSearchValue(
  toolName: string,
  input: Record<string, unknown>,
  row: string
): StoredSearchValue | undefined {
  if (!SEARCH_TOOL_NAMES.has(toolName)) return undefined;
  const stored = parseStoredJson(row);
  if (!stored) return undefined;
  // A cut can keep no whole record before it, and then those after it show
  // the kind the search returned.
  const tail =
    stored.tailJson && toSearchValue(toolName, input, stored.tailJson);
  const value = toSearchValue(toolName, input, stored.json, tail?.kind);
  if (!value) return undefined;
  if (stored.cutNotice === undefined) return { value };
  return tail?.kind === value.kind
    ? { value, cutNotice: stored.cutNotice, tail }
    : { value, cutNotice: stored.cutNotice };
}

/** The records of a value's head and tail together, where both are one kind. */
function joinValues(head: SearchValue, tail: SearchValue): SearchValue {
  if (head.kind === 'files' && tail.kind === 'files') {
    return { kind: 'files', paths: [...head.paths, ...tail.paths] };
  }
  if (head.kind === 'lines' && tail.kind === 'lines') {
    return { kind: 'lines', records: [...head.records, ...tail.records] };
  }
  if (head.kind === 'entries' && tail.kind === 'entries') {
    return { kind: 'entries', entries: [...head.entries, ...tail.entries] };
  }
  return head;
}

/** `count` under `key`, shown as at least that many where the row was cut. */
function countLabel(key: string, count: number, cut: boolean): string {
  return t(key, { count, shown: cut ? `${count}+` : String(count) });
}

function describeSearchCount({
  value: head,
  cutNotice,
  tail,
}: StoredSearchValue): string {
  const cut = cutNotice !== undefined;
  const value = tail ? joinValues(head, tail) : head;
  switch (value.kind) {
    case 'files':
      return countLabel(
        'common:missionControl.compactOutcome.files',
        value.paths.length,
        cut
      );
    case 'entries':
      return countLabel(
        'common:missionControl.compactOutcome.entries',
        value.entries.length,
        cut
      );
    case 'lines': {
      const matches = value.records.filter((record) => record.kind === 'match');
      const matchCount = countLabel(
        'common:missionControl.compactOutcome.matches',
        matches.length,
        cut
      );
      if (matches.length === 0) return matchCount;
      return t('common:missionControl.compactOutcome.matchesInFiles', {
        matches: matchCount,
        files: countLabel(
          'common:missionControl.compactOutcome.files',
          new Set(matches.map((record) => record.path)).size,
          cut
        ),
      });
    }
    default:
      return assertNever(value);
  }
}

/**
 * How a search the model made lays out its text: one path per line, or one
 * match or context line per line.
 */
interface TextSearchShape {
  files: boolean;
  context: boolean;
  /** The text it writes when it found nothing. */
  note: string;
}

/**
 * A found line of a directory's content search without line numbers: ripgrep
 * puts `./`, the path, and `:` after a match or `-` after context before
 * every line of a directory it searched, named or not.
 */
const DIRECTORY_FOUND_LINE = /^\.\/.+?[:-]/u;

/**
 * An absolute path on this computer: a drive's on Windows, else one from `/`.
 * Looking up a path that names another computer, such as `\\host\share`,
 * `//host/share` or `\??\UNC\host`, can sign in to it as the user, and a
 * saved search may come from a transcript made anywhere.
 */
const LOCAL_ABSOLUTE_PATH =
  process.platform === 'win32' ? /^[A-Za-z]:[\\/]/u : /^\/(?!\/)/u;

/** What a local absolute path is now, where it is still a file or a directory. */
function pathKind(path: unknown): 'file' | 'directory' | undefined {
  if (typeof path !== 'string' || !LOCAL_ABSOLUTE_PATH.test(path)) {
    return undefined;
  }
  try {
    const stats = statSync(path, { throwIfNoEntry: false });
    if (stats?.isDirectory()) return 'directory';
    return stats?.isFile() ? 'file' : undefined;
  } catch {
    // A path the CLI may not read tells nothing; the saved text decides.
    return undefined;
  }
}

/**
 * Whether a content search's found lines may be bare, the whole line with
 * neither its path nor its line number first: one file searched without line
 * numbers. A searched path that is still a file says so, since a file's
 * lines can start as a directory's do. Lines from a directory all start as
 * its lines do, unless a found path holds a line break, which can leave a
 * bare `--` that is not a mark; such lines are treated as maybe bare too.
 * Where the path is gone, lines that all start as a directory's do came from
 * one. Asked only where the found text alone can't tell, so the disk decides
 * no other row.
 */
function mayBeBare(
  input: Record<string, unknown>,
  lines: readonly string[]
): boolean {
  if (input.line_numbers === true || !input.path) return false;
  const kind = pathKind(input.path);
  if (kind === 'file') return true;
  const found = lines.filter((line) => line !== '--');
  const allDirectoryLines = found.every((line) =>
    DIRECTORY_FOUND_LINE.test(line)
  );
  return kind === 'directory'
    ? !allDirectoryLines
    : found.length === 0 || !allDirectoryLines;
}

function readTextSearchShape(
  toolName: string,
  input: Record<string, unknown>
): TextSearchShape {
  const files =
    toolName === TOOL_LLM_ID_GLOB || input.output_mode !== 'content';
  return {
    files,
    // A file search lists paths whatever context it asked for.
    context:
      !files &&
      Boolean(input.context || input.context_before || input.context_after),
    note: files ? NO_MATCHING_FILES_FOUND : NO_MATCHES_FOUND,
  };
}

/**
 * The whole lines of a search's text: none where it is `note`, the one its
 * kind of search writes when it found nothing. Where the text was cut, only
 * the lines before the cut, whose last may be partial, the notice the cut
 * left, and the whole lines it kept after the notice, the output's end,
 * whose first may be partial. The tool ends its text on its last line, so a
 * final newline is a found line that is blank.
 */
function resultLines(
  result: string,
  note: string
): { lines: string[]; cutNotice?: string; tail?: string[] } {
  if (result.trim() === note) return { lines: [] };
  const cut = CUT_NOTICE_PATTERN.exec(result);
  if (!cut) return { lines: result.split('\n') };
  return {
    lines: result.slice(0, cut.index).split('\n').slice(0, -1),
    cutNotice: cut[0].trim(),
    tail: result
      .slice(cut.index + cut[0].length)
      .replace(/^\n\n/, '')
      .split('\n')
      .slice(1),
  };
}

/**
 * Which lines of a content search with context are the `--` ripgrep prints
 * between groups, which a line limit can leave last. It prints none before
 * the first group, so a first `--` is a found line. A later bare found line
 * can be `--` itself, and its text can't tell the two apart, so where one is
 * there its marks are not `known` and each bare `--` is taken as one.
 * `isBare` is asked only where such a `--` is found.
 */
function findContextMarks(
  lines: readonly string[],
  isBare: () => boolean
): { marks: boolean[]; known: boolean } {
  const marks = lines.map((line, index) => index > 0 && line === '--');
  return { marks, known: !marks.includes(true) || !isBare() };
}

/**
 * What a search the model made found, read from the text it got: its found
 * lines, which of them are the `--` marks between context groups and whether
 * those are `known`, and where the text was cut its notice and the found
 * lines it kept after it. Whether its found lines may be bare can ask the
 * disk, so `isBare` decides that once, and only where the text can't tell.
 */
function readTextSearchHits(
  toolName: string,
  input: Record<string, unknown>,
  result: string
): {
  lines: string[];
  marks: boolean[];
  known: boolean;
  isBare: () => boolean;
  listsFiles: boolean;
  context: boolean;
  cutNotice?: string;
  tail: string[];
} {
  const {
    files: listsFiles,
    context,
    note,
  } = readTextSearchShape(toolName, input);
  const found = (texts: string[]) =>
    listsFiles ? texts.filter((line) => line.trim() !== '') : texts;
  const { lines: head, cutNotice, tail = [] } = resultLines(result, note);
  const lines = found(head);
  let bare: boolean | undefined;
  const isBare = () => {
    bare ??= !listsFiles && mayBeBare(input, lines);
    return bare;
  };
  const { marks, known } = context
    ? findContextMarks(lines, isBare)
    : { marks: lines.map(() => false), known: true };
  return {
    lines,
    marks,
    known,
    isBare,
    listsFiles,
    context,
    cutNotice,
    tail: found(tail),
  };
}

/**
 * What a search the model made found, from the text it got: one path per
 * line for a file search, one line per match, or per match and context line,
 * for a content search. A listing's text is the platform's own `ls`, whose
 * lines are not one per entry, so it gets no count.
 */
function describeTextSearchCount(
  toolName: string,
  input: Record<string, unknown>,
  result: string
): string | undefined {
  if (toolName === TOOL_LLM_ID_LS) return undefined;
  const { lines, marks, known, isBare, listsFiles, context, cutNotice } =
    readTextSearchHits(toolName, input, result);
  const cut = cutNotice !== undefined;
  // A bare found line reading as the note that nothing was found can't be
  // told from it.
  if (lines.length === 0 && isBare()) return undefined;
  if (listsFiles) {
    return countLabel(
      'common:missionControl.compactOutcome.files',
      lines.length,
      cut
    );
  }
  if (!context) {
    return countLabel(
      'common:missionControl.compactOutcome.matches',
      lines.length,
      cut
    );
  }
  // A line count has no "at least" form, and a cut one is not the total.
  if (cut || !known) return undefined;
  return t('common:missionControl.compactOutcome.lines', {
    count: marks.filter((mark) => !mark).length,
  });
}

/**
 * A Read's text for an image or a PDF it returned whole: the tool's note,
 * then an image's placeholder. A PDF's document adds no text.
 */
const IMAGE_READ_TEXT = /^Image file: .+\n\[Image: ([^\]\n]+)\]$/u;
const PDF_READ_TEXT = /^PDF file: .+ \(\d+\.\d KB, [\d.]+ MB\)$/u;

function readTextMediaType(result: string): string | undefined {
  const text = result.trim();
  const image = IMAGE_READ_TEXT.exec(text);
  if (image) return image[1];
  return PDF_READ_TEXT.test(text) ? 'application/pdf' : undefined;
}

/** Each call's outcome for the result it was read from, since rows redraw often. */
const outcomeCache = new WeakMap<
  ToolExecution,
  { result: ToolExecution['result']; outcome: string | undefined }
>();

function describeOutcome(tool: ToolExecution): string | undefined {
  const result =
    tool.result === TOOL_RESULT_PENDING_MARKER ? '' : (tool.result ?? '');
  if (tool.toolName === TOOL_LLM_ID_READ) {
    // An image's result text is its note and placeholder, not file lines.
    const image = tool.images?.[0];
    if (image) return image.mimeType;
    // An empty file's Read completes with an empty result: 0 lines.
    if (tool.result === undefined || tool.result === TOOL_RESULT_PENDING_MARKER)
      return undefined;
    const isScriptOwned = tool.scriptExecution !== undefined;
    const mediaType = isScriptOwned ? undefined : readTextMediaType(result);
    if (mediaType) return mediaType;
    const extent = readResultExtent(
      result,
      isScriptOwned,
      tool.toolInput.limit
    );
    if ('mediaType' in extent) return extent.mediaType;
    return extent.first !== undefined && extent.lines > 0
      ? t('common:missionControl.compactOutcome.lineRange', {
          first: extent.first,
          last: extent.first + extent.lines - 1,
        })
      : t('common:missionControl.compactOutcome.lines', {
          count: extent.lines,
        });
  }
  if (!SEARCH_TOOL_NAMES.has(tool.toolName)) return undefined;
  const stored =
    tool.scriptExecution === undefined
      ? undefined
      : readStoredSearchValue(tool.toolName, tool.toolInput, result);
  return stored
    ? describeSearchCount(stored)
    : describeTextSearchCount(tool.toolName, tool.toolInput, result);
}

/**
 * What a successful Read, Grep, Glob or LS call found, for the end of its
 * row: a Read's line range, lines or media type; a search's files, matches
 * or entries, or a model content search's lines when it asked for context.
 * Undefined for any other call, and for a listing the model made.
 */
export function describeExplorationOutcome(
  tool: ToolExecution
): string | undefined {
  const cached = outcomeCache.get(tool);
  if (cached && cached.result === tool.result) return cached.outcome;
  const outcome = describeOutcome(tool);
  outcomeCache.set(tool, { result: tool.result, outcome });
  return outcome;
}

const ENTRY_TYPE_LETTERS: Record<DirectoryEntry['type'], string> = {
  directory: 'd',
  file: '-',
  symlink: 'l',
  other: '?',
};

/**
 * Directories first, then the other entries, in the order the listing gave.
 * Each is drawn as `ls -l` draws it: its type, its size in bytes, then its
 * name, last so that no name can read as another entry's marker or size. A
 * long name wraps rather than losing its end.
 */
function describeEntries(entries: readonly DirectoryEntry[]): ToolRowSegment[] {
  const sizeWidth = Math.max(
    ...entries.map((entry) => String(entry.size).length)
  );
  return [...entries]
    .sort(
      (a, b) => Number(b.type === 'directory') - Number(a.type === 'directory')
    )
    .map(({ name, type, size }) => ({
      text: `${ENTRY_TYPE_LETTERS[type]}  ${String(size).padStart(sizeWidth)}  ${sanitizeTerminalDisplayText(formatReminderPath(name))}`,
      tone: ToolRowTone.Text,
      wrap: true,
    }));
}

/**
 * A path relative to the working directory, else whole, safe to draw: a
 * shortened path outside it can read the same as another found file. It
 * wraps at the edge rather than losing its end.
 */
function describePath(path: string, tone: ToolRowTone): ToolRowSegment {
  return {
    text: sanitizeTerminalDisplayText(
      formatReminderPath(pathInWorkingDirectory(path) ?? path)
    ),
    tone,
    wrap: true,
  };
}

/**
 * Each file's path, then its records as `line│text`, matches brighter than
 * context. A long record wraps, so the text it found is never cut off.
 */
function describeRecords(
  records: readonly GrepContentLine[]
): ToolRowSegment[] {
  const lines: ToolRowSegment[] = [];
  let path: string | undefined;
  for (const record of records) {
    if (record.path !== path) {
      path = record.path;
      lines.push(describePath(path, ToolRowTone.Title));
    }
    lines.push({
      text: `  ${record.line}│${sanitizeTerminalDisplayText(record.text)}`,
      tone: record.kind === 'match' ? ToolRowTone.Text : ToolRowTone.Muted,
      wrap: true,
    });
  }
  return lines;
}

/** A search value's records, and the first `max` of them drawn. */
function listSearchValue(
  value: SearchValue,
  max: number
): {
  total: number;
  lines: ToolRowSegment[];
} {
  switch (value.kind) {
    case 'files':
      return {
        total: value.paths.length,
        lines: value.paths
          .slice(0, max)
          .map((path) => describePath(path, ToolRowTone.Text)),
      };
    case 'lines':
      return {
        total: value.records.length,
        lines: describeRecords(value.records.slice(0, max)),
      };
    case 'entries':
      return {
        total: value.entries.length,
        lines: describeEntries(value.entries).slice(0, max),
      };
    default:
      return assertNever(value);
  }
}

/**
 * A body's first `max` records, then how many more of its `total` it found,
 * "…" where that count is not `exact`, or where it was cut, the notice the
 * cut left.
 */
function withMoreCount(
  lines: ToolRowSegment[],
  {
    total,
    max,
    cutNotice,
    exact = true,
  }: { total: number; max: number; cutNotice?: string; exact?: boolean }
): ToolRowSegment[] {
  const more = total - max;
  if (more <= 0 && cutNotice === undefined) return lines;
  return [
    ...lines,
    // A cut value's total is unknown, and its notice is the way to the whole
    // of it, so the notice is drawn whole.
    cutNotice === undefined
      ? {
          text: exact
            ? t('common:missionControl.moreCount', { count: more })
            : '…',
          tone: ToolRowTone.Muted,
        }
      : {
          text: sanitizeTerminalDisplayText(cutNotice),
          tone: ToolRowTone.Muted,
          wrap: true,
        },
  ];
}

/**
 * An opened Script search's body, as it found it: paths relative to the
 * working directory, a content search's records under their file, and a
 * listing's directories first. Unless `all`, at most
 * `SEARCH_BODY_MAX_RECORDS` records, then how many more.
 */
function describeSearchBody(
  { value, cutNotice, tail }: StoredSearchValue,
  all: boolean
): ToolRowSegment[] {
  const max = all ? Infinity : SEARCH_BODY_MAX_RECORDS;
  const { total, lines } = listSearchValue(value, max);
  return [
    ...withMoreCount(lines, { total, max, cutNotice }),
    // Every record includes the whole ones the row kept after its cut.
    ...(all && tail ? listSearchValue(tail, Infinity).lines : []),
  ];
}

/**
 * The body a successful Grep, Glob or LS call a Script made opens to, from
 * the value its row stores; undefined for any other row, such as the text
 * a call the model made gave it. `all` lists every record it holds.
 */
export function describeStoredSearchBody(
  toolName: string,
  input: Record<string, unknown>,
  row: string,
  { all = false }: { all?: boolean } = {}
): ToolRowSegment[] | undefined {
  const stored = readStoredSearchValue(toolName, input, row);
  return stored && describeSearchBody(stored, all);
}

/**
 * The body a successful Grep or Glob the model made opens to: the lines of
 * the text it got, as they came, never read as JSON, with the `--` between
 * their context groups. Unless `all`, at most `SEARCH_BODY_MAX_RECORDS`
 * hits, then how many more, or "…" where one file's bare `--` lines leave
 * that unknown. Where the text was cut, its notice, and with `all` the whole
 * lines it kept after the notice. A found line wraps at the edge rather than
 * losing its end. Undefined for a listing, whose text is the platform's own
 * `ls`, and for a search that found nothing.
 */
export function describeTextSearchBody(
  toolName: string,
  input: Record<string, unknown>,
  row: string,
  { all = false }: { all?: boolean } = {}
): ToolRowSegment[] | undefined {
  if (toolName !== TOOL_LLM_ID_GREP && toolName !== TOOL_LLM_ID_GLOB) {
    return undefined;
  }
  const { lines, marks, known, context, cutNotice, tail } = readTextSearchHits(
    toolName,
    input,
    row
  );
  const max = all ? Infinity : SEARCH_BODY_MAX_RECORDS;
  const drawn: ToolRowSegment[] = [];
  let hits = 0;
  // A `--` past the last drawn hit that may be found is at least one more.
  let maybeMore = false;
  lines.forEach((text, index) => {
    if (marks[index]) {
      if (hits > 0 && hits < max) {
        drawn.push({ text, tone: ToolRowTone.Muted });
      }
      if (hits >= max && !known) maybeMore = true;
      return;
    }
    hits++;
    if (hits <= max) {
      drawn.push({
        text: sanitizeTerminalDisplayText(text),
        tone: ToolRowTone.Text,
        wrap: true,
      });
    }
  });
  // A cut can keep no whole line before it, and its notice still says where
  // the whole output is.
  if (hits === 0 && cutNotice === undefined) return undefined;
  const body = withMoreCount(drawn, {
    total: maybeMore ? Math.max(hits, max + 1) : hits,
    max,
    cutNotice,
    exact: known,
  });
  if (!all) return body;
  return [
    ...body,
    ...tail.map((text) =>
      context && text === '--'
        ? { text, tone: ToolRowTone.Muted }
        : {
            text: sanitizeTerminalDisplayText(text),
            tone: ToolRowTone.Text,
            wrap: true,
          }
    ),
  ];
}

/**
 * The body a successful Grep, Glob or LS call opens to, read from its
 * result as the row's outcome reads it: the value its row stores where a
 * Script made it, else the text the model got, listed only where the view
 * sets `all`. Undefined where neither applies, so the view draws the text
 * whole.
 */
export function describeSearchResultBody(
  toolName: string,
  input: Record<string, unknown>,
  result: unknown,
  { isScriptOwned, all }: { isScriptOwned?: boolean; all?: boolean }
): ToolRowSegment[] | undefined {
  // As the tool returned it: a blank match can start or end the text.
  const text = toolResultText(result);
  if (isScriptOwned)
    return describeStoredSearchBody(toolName, input, text, { all });
  return all === undefined
    ? undefined
    : describeTextSearchBody(toolName, input, text, { all });
}
