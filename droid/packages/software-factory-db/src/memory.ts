import * as fs from 'fs';
import * as path from 'path';

import {
  SOFTWARE_FACTORY_MEMORY_STAGES,
  SOFTWARE_FACTORY_PORTABLE_MAX_FILE_BYTES,
} from '@factory/common/api/software-factory';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import {
  MAX_ENTRY_SUMMARY_BYTES,
  MAX_MEMORY_READ_BYTES,
  MAX_NOTE_BYTES,
  MAX_NOTE_SUMMARY_BYTES,
  MAX_NOTES_PREAMBLE_BYTES,
  MAX_RUN_ENTRIES,
  MAX_RUN_ENTRY_BYTES,
} from './constants';

import type {
  AppendMemoryOptions,
  DurableMemoryNote,
  MemoryIndexResult,
  MemoryLocation,
  MemoryReadResult,
  ParsedMemory,
  ParsedMemoryHeader,
  RetireMemoryNoteOptions,
} from './types';
import type { SoftwareFactoryWorkstreamStage } from '@factory/common/api/software-factory';

/**
 * Per-stage persistent run memory, generalizing the dark-factory
 * `cron-task-memory.md` lifecycle: a durable `## Notes` section for
 * long-lived learnings, followed by `### Run:` entries (newest first)
 * pruned to the last {@link MAX_RUN_ENTRIES} runs.
 *
 * Writes are serialized through an on-disk lock and applied atomically
 * (tmp file + rename) so parallel workers can safely append.
 */

const MEMORY_DIRECTORY = 'memory';
const RUN_HEADER_PREFIX = '### Run:';
const NOTES_HEADER = '## Notes';
const DURABLE_NOTE_HEADER_PREFIX = '### Durable note: ';
// Matches every durable-note heading, including one with an empty or invalid
// ID, so the parser rejects it instead of treating it as preamble text.
const DURABLE_NOTE_HEADING_PATTERN = /^### Durable note:([^\n]*)$/gm;
// A retirement keeps the durable-note heading and marks its body instead, so
// readers that predate retirement still parse the record as an ordinary note.
const RETIRED_NOTE_PREFIX = 'Retired: ';
const DURABLE_NOTE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// Note IDs are at most 128 ASCII characters by DURABLE_NOTE_ID_PATTERN.
const MAX_MEMORY_KEY_BYTES = 128;
/**
 * Bytes of every `memory-read` output held back for the footer beyond its
 * closing lines and the file path: the rest of the cut line and the left-out line.
 */
const MEMORY_READ_FOOTER_BYTES = 1024;
const MEMORY_READ_LIMIT_LABEL = `${MAX_MEMORY_READ_BYTES / 1024} KiB`;
// The headings the parser splits on: a line like this in written text would
// read back as a run entry or durable note.
const STRUCTURAL_HEADING_PATTERN = /^### (?:Run:|Durable note:)/m;
const MALFORMED_NOTES_NOTICE =
  'Durable notes are not listed: the durable-note blocks in this memory file are malformed.';
const LOCK_RETRY_INTERVAL_MS = 50;
const LOCK_TIMEOUT_MS = 10_000;
const STALE_LOCK_MS = 60_000;
// The writer's scratch files, beside the memory file they serialize and stage.
const LOCK_FILE_SUFFIX = '.lock';
const TEMPORARY_FILE_SUFFIX = '.tmp';

function getMemoryDir(workstreamDir: string): string {
  return path.join(workstreamDir, MEMORY_DIRECTORY);
}

/** @public exported for unit tests */
export function getMemoryFilePath(location: MemoryLocation): string {
  return path.join(
    getMemoryDir(location.workstreamDir),
    `${location.stage}.md`
  );
}

/** @public exported for unit tests */
export function buildMemoryScaffold(
  stage: SoftwareFactoryWorkstreamStage
): string {
  return [
    `# ${stage} memory`,
    '',
    NOTES_HEADER,
    '',
    '(durable learnings for this stage: source quirks, dedup heuristics, conventions)',
    '',
  ].join('\n');
}

/**
 * Every line break as `\n`, the only one the parser splits on. Applied to
 * newly supplied text and to what reads print, never to records already in the
 * file: the backend compares stored note text byte for byte, so rewriting an
 * untouched record's line breaks would reject every later publish.
 */
function normalizeLineBreaks(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export async function readFileIfExists(
  filePath: string
): Promise<Buffer | undefined> {
  try {
    return await fs.promises.readFile(filePath);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

export async function readMemory(location: MemoryLocation): Promise<string> {
  const stored = await readFileIfExists(getMemoryFilePath(location));
  return stored?.toString('utf-8') ?? buildMemoryScaffold(location.stage);
}

/**
 * A memory writer's `.lock` or `.tmp` file, which a publish must not carry.
 * Any depth: the installer also locks memory files in nested directories.
 */
export function isMemoryScratchPath(relativePath: string): boolean {
  return (
    relativePath.startsWith(`${MEMORY_DIRECTORY}/`) &&
    (relativePath.endsWith(LOCK_FILE_SUFFIX) ||
      relativePath.endsWith(TEMPORARY_FILE_SUFFIX))
  );
}

export function parseMemory(content: string): ParsedMemory {
  const firstRunIndex = content.search(
    new RegExp(`^${RUN_HEADER_PREFIX}`, 'm')
  );
  if (firstRunIndex === -1) {
    return { header: content.trimEnd(), runEntries: [] };
  }

  const header = content.slice(0, firstRunIndex).trimEnd();
  const runsBlock = content.slice(firstRunIndex);
  const runEntries = runsBlock
    .split(new RegExp(`(?=^${RUN_HEADER_PREFIX})`, 'm'))
    .map((entry) => entry.trimEnd())
    .filter((entry) => entry.startsWith(RUN_HEADER_PREFIX));

  return { header, runEntries };
}

/** A note's unquoted text, `''` for an empty body, or undefined when a line is not quoted. */
function parseDurableNoteContent(block: string): string | undefined {
  const quoted = block.trim();
  if (quoted === '') return '';
  const contentLines: string[] = [];
  for (const line of quoted.split('\n')) {
    // A file whose line breaks were converted to CRLF ends a blank quoted line
    // in `>\r`; that CR stays note text, as it does after `> `.
    if (line === '>' || line === '>\r') {
      contentLines.push(line.slice(1));
    } else if (line.startsWith('> ')) {
      contentLines.push(line.slice(2));
    } else {
      return undefined;
    }
  }
  return contentLines.join('\n').trim();
}

function renderDurableNoteContent(content: string): string {
  return content
    .trim()
    .split('\n')
    .map((line) => (line === '' ? '>' : `> ${line}`))
    .join('\n');
}

export function renderMemory(parsed: ParsedMemory): string {
  const sections = [parsed.header, ...parsed.runEntries];
  return `${sections.join('\n\n')}\n`;
}

export function parseMemoryHeader(
  header: string
): ParsedMemoryHeader | undefined {
  const matches = [...header.matchAll(DURABLE_NOTE_HEADING_PATTERN)];
  const [firstMatch] = matches;
  if (firstMatch === undefined) {
    return { legacyHeader: header.trimEnd(), durableNotes: [] };
  }

  const firstMatchIndex = firstMatch.index;
  if (firstMatchIndex === undefined) return undefined;

  const durableNotes: DurableMemoryNote[] = [];
  const noteIds = new Set<string>();
  for (const [index, match] of matches.entries()) {
    const matchIndex = match.index;
    if (matchIndex === undefined) return undefined;
    const rawId = match[1];
    if (rawId === undefined) return undefined;
    const id = rawId.trim();
    const nextMatchIndex = matches[index + 1]?.index ?? header.length;
    const headingEnd = matchIndex + match[0].length;
    const content = parseDurableNoteContent(
      header.slice(headingEnd, nextMatchIndex)
    );
    if (
      !DURABLE_NOTE_ID_PATTERN.test(id) ||
      content === undefined ||
      noteIds.has(id)
    ) {
      return undefined;
    }
    noteIds.add(id);
    durableNotes.push(
      content.startsWith(RETIRED_NOTE_PREFIX)
        ? {
            id,
            content: content.slice(RETIRED_NOTE_PREFIX.length).trim(),
            retired: true,
          }
        : { id, content }
    );
  }

  return {
    legacyHeader: header.slice(0, firstMatchIndex).trimEnd(),
    durableNotes,
  };
}

function renderDurableNote({
  id,
  content,
  retired,
}: DurableMemoryNote): string {
  return `${DURABLE_NOTE_HEADER_PREFIX}${id}\n\n${renderDurableNoteContent(retired ? `${RETIRED_NOTE_PREFIX}${content}` : content)}`;
}

function compareNoteIds(
  left: DurableMemoryNote,
  right: DurableMemoryNote
): number {
  return left.id.localeCompare(right.id);
}

export function renderMemoryHeader(parsed: ParsedMemoryHeader): string {
  return [
    parsed.legacyHeader.trimEnd(),
    ...[...parsed.durableNotes].sort(compareNoteIds).map(renderDurableNote),
  ].join('\n\n');
}

/** A durable note or run entry, keyed by its note ID or run timestamp. */
interface PullableMemoryReadItem {
  kind: 'note' | 'entry';
  key: string;
  text: string;
}

type MemoryReadItem =
  | { kind: 'preamble'; text: string }
  | PullableMemoryReadItem;

/** Items of one block print on consecutive lines; a blank line separates blocks. */
type MemoryReadBlock = readonly MemoryReadItem[];

/** Active notes in ID order, or the size of a durable-note section the parser rejected. */
type ActiveNotes =
  | { malformed: false; listed: DurableMemoryNote[] }
  | { malformed: true; sectionBytes: number };

/**
 * What a run may read, with `\n` line breaks: retired notes stay in the file
 * only to keep their IDs spent.
 */
interface ActiveMemory {
  preamble: string;
  notes: ActiveNotes;
  runEntries: string[];
}

function firstLine(text: string): string {
  const end = text.indexOf('\n');
  return end === -1 ? text : text.slice(0, end);
}

/** The longest prefix of `text` within `maxBytes` UTF-8 bytes that ends on a character boundary. */
function truncateUtf8(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    bytes += Buffer.byteLength(char);
    if (bytes > maxBytes) break;
    end += char.length;
  }
  return text.slice(0, end);
}

function runEntryTimestamp(entry: string): string {
  // Keys are named in the bounded footer, so a hand-edited run header is held
  // to the length the note-ID pattern already allows.
  return truncateUtf8(
    firstLine(entry).slice(RUN_HEADER_PREFIX.length).trim(),
    MAX_MEMORY_KEY_BYTES
  );
}

function runEntryBody(entry: string): string {
  return entry.slice(firstLine(entry).length).trim();
}

function indexLine(key: string, text: string, maxBytes: number): string {
  const summary = truncateUtf8(firstLine(text).trimEnd(), maxBytes);
  return summary === '' ? `- ${key}` : `- ${key}: ${summary}`;
}

/**
 * Parses the file as stored, as writers and the backend do, and normalizes
 * line breaks only in the text it returns: a line break that is not `\n`
 * inside a quoted note line is note text, not the end of the line.
 */
async function readActiveMemory(
  location: MemoryLocation
): Promise<ActiveMemory> {
  const { header, runEntries } = parseMemory(await readMemory(location));
  const entries = runEntries.map(normalizeLineBreaks);
  const parsedHeader = parseMemoryHeader(header);
  if (parsedHeader === undefined) {
    // Listing notes the parser rejected could print a retired note as active,
    // so the run gets the preamble and its run entries without any notes.
    const noteSectionStart = header.search(DURABLE_NOTE_HEADING_PATTERN);
    return {
      preamble: normalizeLineBreaks(
        header.slice(0, noteSectionStart).trimEnd()
      ),
      notes: {
        malformed: true,
        sectionBytes: Buffer.byteLength(header.slice(noteSectionStart)),
      },
      runEntries: entries,
    };
  }
  return {
    preamble: normalizeLineBreaks(parsedHeader.legacyHeader),
    notes: {
      malformed: false,
      // Writers keep notes sorted, but a hand-edited file need not be.
      listed: parsedHeader.durableNotes
        .filter((note) => !note.retired)
        .map((note) => ({
          ...note,
          content: normalizeLineBreaks(note.content),
        }))
        .sort(compareNoteIds),
    },
    runEntries: entries,
  };
}

/** Keys left out of one output, by kind, in print order. */
interface LeftOutKeys {
  note: Set<string>;
  entry: Set<string>;
}

/**
 * The left-out line within `maxBytes`: as many keys as fit, notes first and
 * grouped by kind, then how many more were left out.
 */
function renderLeftOutLine(leftOut: LeftOutKeys, maxBytes: number): string {
  const prefix = `Left out to stay under ${MEMORY_READ_LIMIT_LABEL} (pull separately): `;
  const notes = [...leftOut.note];
  const entries = [...leftOut.entry];
  const total = notes.length + entries.length;
  let line = `${prefix}${total} items`;
  for (let named = 1; named <= total; named += 1) {
    const namedNotes = notes.slice(0, named);
    const namedEntries = entries.slice(0, named - namedNotes.length);
    const rest = total - named;
    const candidate = `${prefix}${[
      ...(namedNotes.length === 0 ? [] : [`notes ${namedNotes.join(', ')}`]),
      ...(namedEntries.length === 0
        ? []
        : [`run entries ${namedEntries.join(', ')}`]),
      ...(rest === 0 ? [] : [`and ${rest} more`]),
    ].join('; ')}`;
    if (Buffer.byteLength(candidate) > maxBytes) break;
    line = candidate;
  }
  return line;
}

/**
 * Prints blocks in order within {@link MAX_MEMORY_READ_BYTES}, holding back the
 * footer's bytes: the closing lines and file path as they print, plus
 * {@link MEMORY_READ_FOOTER_BYTES}. Each item prints only if it fits; a first
 * item too large to fit alone prints cut. The footer names the cut item, the
 * file holding it whole, and as many left-out items as its budget allows.
 */
function renderBounded(
  blocks: readonly MemoryReadBlock[],
  closingLines: readonly string[],
  filePath: string
): MemoryReadResult {
  const footerBytes =
    Buffer.byteLength(
      `\n\n${closingLines.map((line) => `${line}\n`).join('')}${filePath}`
    ) + MEMORY_READ_FOOTER_BYTES;
  const budget = MAX_MEMORY_READ_BYTES - footerBytes;
  const chunks: string[] = [];
  let bytes = 0;
  let lastBlock: number | undefined;
  let cutLine: string | undefined;
  const noteIds: string[] = [];
  const leftOut: LeftOutKeys = { note: new Set(), entry: new Set() };
  blocks.forEach((block, blockIndex) => {
    for (const item of block) {
      const separator =
        lastBlock === undefined ? '' : lastBlock === blockIndex ? '\n' : '\n\n';
      const chunk = `${separator}${item.text}`;
      const size = Buffer.byteLength(chunk);
      if (bytes + size <= budget) {
        chunks.push(chunk);
        bytes += size;
      } else if (lastBlock === undefined) {
        const shown = truncateUtf8(chunk, budget);
        chunks.push(shown);
        bytes = Buffer.byteLength(shown);
        cutLine = `Cut to fit ${MEMORY_READ_LIMIT_LABEL}: ${item.kind === 'preamble' ? 'the Notes preamble' : item.key} (${size - bytes} bytes not shown; whole item in ${filePath})`;
      } else {
        if (item.kind !== 'preamble') leftOut[item.kind].add(item.key);
        continue;
      }
      lastBlock = blockIndex;
      if (item.kind === 'note') noteIds.push(item.key);
    }
  });

  const lines = [...closingLines, ...(cutLine === undefined ? [] : [cutLine])];
  if (leftOut.note.size + leftOut.entry.size > 0) {
    const fixedBytes = Buffer.byteLength(
      `\n\n${lines.map((line) => `${line}\n`).join('')}\n`
    );
    lines.push(renderLeftOutLine(leftOut, footerBytes - fixedBytes));
  }
  return {
    output: `${[chunks.join(''), lines.join('\n')].filter((part) => part !== '').join('\n\n')}\n`,
    noteIds,
  };
}

/**
 * What `memory-read` prints by default: the Notes preamble, the newest run
 * entry whole, one line per active note in ID order, one line per older entry,
 * then how to pull the rest whole with {@link readMemoryItems}. Every run pays
 * for this output, so it lists situations rather than carrying every note, and
 * the newest entry is admitted before note lines so a long index cannot crowd
 * out the hand-off.
 */
export async function readMemoryIndex(
  location: MemoryLocation,
  workstreamId: string
): Promise<MemoryIndexResult> {
  const { preamble, notes, runEntries } = await readActiveMemory(location);
  const [newest, ...older] = runEntries;
  const noteLines = (notes.malformed ? [] : notes.listed).map(
    (note): PullableMemoryReadItem => ({
      kind: 'note',
      key: note.id,
      text: indexLine(note.id, note.content, MAX_NOTE_SUMMARY_BYTES),
    })
  );
  const result = renderBounded(
    [
      preamble === '' ? [] : [{ kind: 'preamble', text: preamble }],
      newest === undefined
        ? []
        : [{ kind: 'entry', key: runEntryTimestamp(newest), text: newest }],
      noteLines,
      older.map((entry) => {
        const key = runEntryTimestamp(entry);
        return {
          kind: 'entry',
          key,
          text: indexLine(key, runEntryBody(entry), MAX_ENTRY_SUMMARY_BYTES),
        };
      }),
    ],
    [
      // A closing line, so it always prints and no cut line can claim it is
      // in the file.
      ...(notes.malformed ? [MALFORMED_NOTES_NOTICE] : []),
      ...(noteLines.length === 0 && runEntries.length === 0
        ? []
        : [
            `Pull what matches this run: droid sf memory-read --workstream ${workstreamId} --stage ${location.stage} --pull <id> [--pull <id> ...]`,
          ]),
    ],
    getMemoryFilePath(location)
  );
  return {
    ...result,
    noteLineBytes: notes.malformed
      ? notes.sectionBytes
      : noteLines.reduce(
          (total, line) => total + Buffer.byteLength(`${line.text}\n`),
          0
        ),
  };
}

/**
 * `memory-read --pull` pulls: each requested active note or run entry whole,
 * in request order. `ids` are note IDs or run-entry timestamps as the index
 * prints them. An ID that names an active note pulls only that note; a retired
 * note counts as not found.
 */
export async function readMemoryItems(
  location: MemoryLocation,
  ids: readonly string[]
): Promise<MemoryReadResult> {
  const { notes, runEntries } = await readActiveMemory(location);
  const notesById = new Map(
    (notes.malformed ? [] : notes.listed).map((note) => [note.id, note])
  );
  const requested = [...new Set(ids)];
  const found = requested.map((id): PullableMemoryReadItem[] => {
    const note = notesById.get(id);
    return note === undefined
      ? runEntries
          .filter((entry) => runEntryTimestamp(entry) === id)
          .map((entry) => ({ kind: 'entry', key: id, text: entry }))
      : [{ kind: 'note', key: id, text: renderDurableNote(note) }];
  });
  const missing = requested.filter((_, index) => found[index]?.length === 0);
  if (missing.length > 0) {
    throw new MetaError('Memory items not found', { keys: missing });
  }
  return renderBounded(
    found.flat().map((item) => [item]),
    [],
    getMemoryFilePath(location)
  );
}

async function tryCreateLockFile(lockPath: string): Promise<boolean> {
  try {
    const handle = await fs.promises.open(lockPath, 'wx');
    await handle.writeFile(String(process.pid));
    await handle.close();
    return true;
  } catch (error) {
    if (getErrorCode(error) === 'EEXIST') {
      return false;
    }
    throw error;
  }
}

async function acquireLock(lockPath: string): Promise<void> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    if (await tryCreateLockFile(lockPath)) {
      return;
    }

    let isStale = false;
    try {
      const stat = await fs.promises.stat(lockPath);
      isStale = Date.now() - stat.mtimeMs > STALE_LOCK_MS;
    } catch (statError) {
      if (getErrorCode(statError) === 'ENOENT') continue;
      throw statError;
    }
    if (isStale) {
      await fs.promises.rm(lockPath, { force: true });
      continue;
    }

    if (Date.now() > deadline) {
      throw new MetaError('Timed out waiting for memory lock', {
        path: lockPath,
      });
    }
    await new Promise((resolvePromise) => {
      setTimeout(resolvePromise, LOCK_RETRY_INTERVAL_MS);
    });
  }
}

async function releaseLock(lockPath: string): Promise<void> {
  try {
    await fs.promises.rm(lockPath, { force: true });
  } catch (error) {
    logWarn('Failed to release memory lock', { cause: error });
  }
}

function replaceNotes(header: string, notes: string): string {
  const body = normalizeLineBreaks(notes).trim();
  const bytes = Buffer.byteLength(body);
  if (bytes > MAX_NOTES_PREAMBLE_BYTES) {
    throw new MetaError('Memory Notes preamble is over the byte limit', {
      size: bytes,
      limit: MAX_NOTES_PREAMBLE_BYTES,
    });
  }
  if (STRUCTURAL_HEADING_PATTERN.test(body)) {
    throw new MetaError(
      'Memory Notes preamble cannot contain a "### Run:" or "### Durable note:" line'
    );
  }
  const parsed = parseMemoryHeader(header);
  if (!parsed) {
    throw new MetaError('Durable memory notes are malformed');
  }
  const notesIndex = parsed.legacyHeader.indexOf(NOTES_HEADER);
  parsed.legacyHeader =
    notesIndex === -1
      ? `${parsed.legacyHeader.trimEnd()}\n\n${NOTES_HEADER}\n\n${body}`
      : `${parsed.legacyHeader.slice(0, notesIndex + NOTES_HEADER.length)}\n\n${body}`;
  return renderMemoryHeader(parsed);
}

function appendDurableNote({
  header,
  id,
  content,
}: {
  header: string;
  id: string;
  content: string;
}): string {
  if (!DURABLE_NOTE_ID_PATTERN.test(id)) {
    throw new MetaError('Durable memory note ID is malformed');
  }
  const trimmedContent = normalizeLineBreaks(content).trim();
  if (trimmedContent === '') {
    throw new MetaError('Durable memory note is empty');
  }
  const parsed = parseMemoryHeader(header);
  if (!parsed) {
    throw new MetaError('Durable memory notes are malformed');
  }
  const existing = parsed.durableNotes.find((note) => note.id === id);
  if (existing) {
    if (existing.retired) {
      throw new MetaError('Durable memory note ID was retired');
    }
    // Stored text keeps the line breaks it was written with; a retry of it
    // matches on its normalized form.
    if (normalizeLineBreaks(existing.content) !== trimmedContent) {
      throw new MetaError(
        'Durable memory note ID already has different content'
      );
    }
    return header;
  }
  if (trimmedContent.startsWith(RETIRED_NOTE_PREFIX)) {
    throw new MetaError(
      'Durable memory note cannot start with the retirement marker',
      { value: RETIRED_NOTE_PREFIX }
    );
  }
  const bytes = Buffer.byteLength(trimmedContent);
  if (bytes > MAX_NOTE_BYTES) {
    throw new MetaError('Durable memory note is over the byte limit', {
      size: bytes,
      limit: MAX_NOTE_BYTES,
    });
  }
  parsed.durableNotes.push({ id, content: trimmedContent });
  return renderMemoryHeader(parsed);
}

function retireDurableNote({
  header,
  id,
  reason,
}: {
  header: string;
  id: string;
  reason: string;
}): string {
  const trimmedReason = normalizeLineBreaks(reason).trim();
  if (trimmedReason === '') {
    throw new MetaError('Durable memory note retirement needs a reason');
  }
  const bytes = Buffer.byteLength(trimmedReason);
  if (bytes > MAX_NOTE_BYTES) {
    throw new MetaError(
      'Durable memory note retirement reason is over the byte limit',
      { size: bytes, limit: MAX_NOTE_BYTES }
    );
  }
  const parsed = parseMemoryHeader(header);
  if (!parsed) {
    throw new MetaError('Durable memory notes are malformed');
  }
  const index = parsed.durableNotes.findIndex((note) => note.id === id);
  const existing = parsed.durableNotes[index];
  if (existing === undefined) {
    throw new MetaError('Durable memory note not found', { key: id });
  }
  if (existing.retired) return header;
  parsed.durableNotes[index] = { id, content: trimmedReason, retired: true };
  return renderMemoryHeader(parsed);
}

function bytesEqual(left: Buffer | undefined, right: Buffer | undefined) {
  return (
    left === right ||
    (left !== undefined && right !== undefined && left.equals(right))
  );
}

/**
 * Runs `run` while holding the writer lock of every memory file in
 * `filePaths`, taken in path order so two holders cannot deadlock. A lock
 * file sits beside its memory file, so each parent directory must exist.
 */
export async function withMemoryWriterLocks<T>(
  filePaths: readonly string[],
  run: () => Promise<T>
): Promise<T> {
  const held: string[] = [];
  try {
    for (const filePath of [...filePaths].sort()) {
      const lockPath = `${filePath}${LOCK_FILE_SUFFIX}`;
      await acquireLock(lockPath);
      held.push(lockPath);
    }
    return await run();
  } finally {
    for (const lockPath of held.reverse()) await releaseLock(lockPath);
  }
}

/**
 * Converges one memory file, under the writer lock, to what `next` returns
 * for its stored bytes (`undefined` when absent). A change is staged beside
 * the target and renamed into place.
 */
async function writeMemoryFileLocked(
  filePath: string,
  next: (stored: Buffer | undefined) => Buffer
): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await withMemoryWriterLocks([filePath], async () => {
    const stored = await readFileIfExists(filePath);
    const desired = next(stored);
    if (bytesEqual(stored, desired)) return;
    const tmpPath = `${filePath}${TEMPORARY_FILE_SUFFIX}`;
    await fs.promises.writeFile(tmpPath, desired);
    await fs.promises.rename(tmpPath, filePath);
  });
}

/**
 * Locked read-modify-write of one stage memory file. Rejects growth beyond
 * the portable per-file cap; equal-size and shrinking writes remain allowed.
 */
async function updateMemory(
  location: MemoryLocation,
  mutate: (parsed: ParsedMemory) => void
): Promise<{ filePath: string; runEntryCount: number }> {
  const filePath = getMemoryFilePath(location);
  let runEntryCount = 0;
  await writeMemoryFileLocked(filePath, (stored) => {
    const parsed = parseMemory(
      stored?.toString('utf-8') ?? buildMemoryScaffold(location.stage)
    );
    mutate(parsed);
    runEntryCount = parsed.runEntries.length;
    const next = Buffer.from(renderMemory(parsed), 'utf-8');
    if (
      next.byteLength > SOFTWARE_FACTORY_PORTABLE_MAX_FILE_BYTES &&
      next.byteLength > (stored?.byteLength ?? 0)
    ) {
      throw new MetaError('Memory file is over the portable per-file limit', {
        size: next.byteLength,
        limit: SOFTWARE_FACTORY_PORTABLE_MAX_FILE_BYTES,
      });
    }
    return next;
  });
  return { filePath, runEntryCount };
}

/**
 * Prepend a `### Run:` entry, optionally update the durable Notes section,
 * and prune to the last {@link MAX_RUN_ENTRIES} runs.
 */
export async function appendMemory(options: AppendMemoryOptions): Promise<{
  filePath: string;
  runEntryCount: number;
}> {
  return await updateMemory(options, (parsed) => {
    if (options.notes !== undefined) {
      parsed.header = replaceNotes(parsed.header, options.notes);
    }
    if (options.note !== undefined || options.noteId !== undefined) {
      if (options.note === undefined || options.noteId === undefined) {
        throw new MetaError(
          'Durable memory notes require both note and note ID'
        );
      }
      parsed.header = appendDurableNote({
        header: parsed.header,
        id: options.noteId,
        content: options.note,
      });
    }

    const entry = normalizeLineBreaks(options.entry ?? '').trim();
    if (entry !== '') {
      const bytes = Buffer.byteLength(entry);
      if (bytes > MAX_RUN_ENTRY_BYTES) {
        throw new MetaError('Run entry is over the byte limit', {
          size: bytes,
          limit: MAX_RUN_ENTRY_BYTES,
        });
      }
      if (STRUCTURAL_HEADING_PATTERN.test(entry)) {
        throw new MetaError(
          'Run entry cannot contain a "### Run:" or "### Durable note:" line'
        );
      }
      const timestamp = (options.now ?? new Date()).toISOString();
      const newEntry = `${RUN_HEADER_PREFIX} ${timestamp}\n\n${entry}`;
      parsed.runEntries = [newEntry, ...parsed.runEntries].slice(
        0,
        MAX_RUN_ENTRIES
      );
    }
  });
}

/**
 * Replace an immutable durable note with a retirement record carrying the
 * reason. The note's text leaves the file so it stops steering later runs;
 * the backend's content history keeps the superseded version of published
 * portable state. Retiring an already retired note is a no-op.
 */
export async function retireMemoryNote(
  options: RetireMemoryNoteOptions
): Promise<{ filePath: string; runEntryCount: number }> {
  return await updateMemory(options, (parsed) => {
    parsed.header = retireDurableNote({
      header: parsed.header,
      id: options.noteId,
      reason: options.reason,
    });
  });
}

/** Latest run entry per stage, used by health checks and dashboard sync. */
export async function readMemoryHeads(
  workstreamDir: string
): Promise<Partial<Record<SoftwareFactoryWorkstreamStage, string>>> {
  const heads: Partial<Record<SoftwareFactoryWorkstreamStage, string>> = {};
  for (const stage of SOFTWARE_FACTORY_MEMORY_STAGES) {
    let content: string | undefined;
    try {
      content = await fs.promises.readFile(
        getMemoryFilePath({ workstreamDir, stage }),
        'utf-8'
      );
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') continue;
      throw error;
    }
    const parsed = parseMemory(content);
    const [head] = parsed.runEntries;
    if (head !== undefined) heads[stage] = normalizeLineBreaks(head);
  }
  return heads;
}
