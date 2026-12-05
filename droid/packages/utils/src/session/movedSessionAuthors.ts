import { PersistedMessageRowSchema } from '@factory/common/session';
import { readSessionEventTimestampMs } from '@factory/droid-sdk-core/protocol/session';
import { escapeJsonLineSeparators } from '@factory/droid-sdk-core/protocol/shared';
import { MetaError } from '@factory/logging/errors';

import { OWNER_TYPED_USER_MESSAGE_SOURCES } from './constants';

import type { MovedSessionAttribution, TranscriptCopyWeight } from './types';

const SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The order in which the session index weighs the copies of one session's
 * transcript that it can use: the largest first, then the newest, then the
 * first by path. Negative when `left` comes first. The moved session
 * authors program carries this function as its source text, so it must not
 * refer to anything outside itself.
 */
export function compareTranscriptCopies(
  left: TranscriptCopyWeight,
  right: TranscriptCopyWeight
): number {
  if (left.transcriptSize !== right.transcriptSize) {
    return right.transcriptSize - left.transcriptSize;
  }
  if (left.transcriptMtimeMs !== right.transcriptMtimeMs) {
    return right.transcriptMtimeMs - left.transcriptMtimeMs;
  }
  if (left.transcriptPath === right.transcriptPath) return 0;
  return left.transcriptPath < right.transcriptPath ? -1 : 1;
}

/** How the author an attribution adds to a message starts. */
const AUTHOR_MEMBER_START = ',"author":';

/**
 * The message of `record`, a parsed line of a transcript, when
 * `PersistedMessageRowSchema` reads the record as a message row: one of
 * type `message` whose message is an object. Undefined otherwise. The moved
 * session authors program, which has no schema library, carries this
 * function as its source text in place of that schema, so it must not refer
 * to anything outside itself.
 */
export function readPersistedMessage(record: unknown): object | undefined {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    return undefined;
  }
  if (
    !('type' in record) ||
    record.type !== 'message' ||
    !('message' in record)
  ) {
    return undefined;
  }
  const { message } = record;
  return typeof message === 'object' &&
    message !== null &&
    !Array.isArray(message)
    ? message
    : undefined;
}

/**
 * Where the message object sits in `text`, the JSON text of a transcript
 * record that `JSON.parse` reads, or that text's bytes read as latin1: the
 * value of the last top-level member whose key reads `message`, the one
 * `JSON.parse` keeps. `close` is the index of the object's closing brace,
 * and `lastComma` that of the comma before its last member, or -1 when it
 * has fewer than two. Undefined when the message is not an object. JSON's
 * structure is ASCII, and no byte of a multibyte UTF-8 character is, so in
 * latin1 text these indexes are byte offsets. The moved session authors
 * program carries this function as its source text, so it must not refer
 * to anything outside itself.
 */
function locateRecordMessage(
  text: string
): { close: number; lastComma: number } | undefined {
  let index = 0;
  const skipSpace = () => {
    while (index < text.length) {
      const code = text.charCodeAt(index);
      if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
        return;
      }
      index += 1;
    }
  };
  // Moves past the string whose opening quote is at the index.
  const skipString = () => {
    for (index += 1; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      if (code === 0x5c) {
        index += 1;
      } else if (code === 0x22) {
        index += 1;
        return true;
      }
    }
    return false;
  };
  // Moves through the value that starts at the index to the comma or
  // bracket after it, noting the bracket that closes the value and the last
  // comma between its own members.
  const skipValue = () => {
    let depth = 0;
    let close = -1;
    let lastComma = -1;
    while (index < text.length) {
      const code = text.charCodeAt(index);
      if (code === 0x22) {
        if (!skipString()) return undefined;
        continue;
      }
      if (code === 0x7b || code === 0x5b) {
        depth += 1;
      } else if (code === 0x2c || code === 0x5d || code === 0x7d) {
        if (depth === 0) return { close, lastComma };
        if (code === 0x2c) {
          if (depth === 1) lastComma = index;
        } else {
          depth -= 1;
          if (depth === 0) close = index;
        }
      }
      index += 1;
    }
    return undefined;
  };
  skipSpace();
  if (text.charCodeAt(index) !== 0x7b) return undefined;
  index += 1;
  let message: { close: number; lastComma: number } | undefined;
  for (;;) {
    skipSpace();
    const keyStart = index;
    if (text.charCodeAt(index) !== 0x22 || !skipString()) return undefined;
    const key = text.slice(keyStart, index);
    skipSpace();
    if (text.charCodeAt(index) !== 0x3a) return undefined;
    index += 1;
    skipSpace();
    const opensObject = text.charCodeAt(index) === 0x7b;
    const value = skipValue();
    if (value === undefined) return undefined;
    if (
      key === '"message"' ||
      (key.includes('\\') && JSON.parse(key) === 'message')
    ) {
      message = opensObject ? value : undefined;
    }
    if (text.charCodeAt(index) !== 0x2c) {
      return text.charCodeAt(index) === 0x7d ? message : undefined;
    }
    index += 1;
  }
}

/**
 * CommonJS that needs only Node's `fs` and `path`, so it runs on whatever
 * runtime the computer has, with none of this repository's modules. It
 * carries the session index's order of a session's copies, its reading of
 * a record's time, the message rows `PersistedMessageRowSchema` reads and
 * the place of a record's message as the source text of
 * `compareTranscriptCopies`, `readSessionEventTimestampMs`,
 * `readPersistedMessage` and `locateRecordMessage`; its owner-message rule
 * is a copy of `isUnattributedOwnerMessage`, held to the same decisions by
 * a property test. Picks out the messages Prem attributed in its copy of
 * each session: the transfer's SQL filter, then that rule, so a key Prem
 * selects as absent fails even when null. Prem attributes every message its
 * copy held when the session moved; here a message timed at or after the
 * move is taken as one it did not hold, so a computer clock ahead of Prem's
 * leaves those last moments unattributed. Every record keeps its bytes: an
 * attribution adds only the author, as the last member of the record's
 * message, which `withoutMovedSessionAuthor` takes back off to give back
 * the record as it read before, however its JSON was spelled. Every
 * copy of a session's transcript is attributed, since the CLI and the
 * session index each pick a copy by their own rule. Each one is streamed
 * into a temporary file beside it, which keeps the copy's times, and only
 * once all of them are written is each renamed over its copy. The session
 * index goes before each session's renames: its stored offsets would land
 * inside the records an attribution lengthened. A session with a copy the
 * daemon's user cannot read or replace is skipped whole and reported, since
 * every retry would fail on it the same way: the index picks the largest
 * copy, so attributing the others alone could lengthen a stale copy past
 * it. So is one whose attributions would move the index onto another copy,
 * as attributions that lengthen a stale copy more than the copy the index
 * picks can. A session a copy of whose transcript changed, went or appeared
 * while it was attributed is left as it is too, and reported apart, since a
 * retry can attribute it.
 */
const PROGRAM = String.raw`const fs = require('node:fs');
const path = require('node:path');

const OWNER_SOURCES = new Set(INPUT.ownerSources);
const MESSAGE_TYPE = Buffer.from('"message"');
const USER_ROLE = Buffer.from('"user"');
const UNICODE_ESCAPE = Buffer.from('\\u');
const NEWLINE = Buffer.from('\n');
const CHUNK_BYTES = 1 << 20;
const UNATTRIBUTABLE_CODES = new Set(['EACCES', 'EPERM', 'EROFS']);
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm'];

function lstatIfPresent(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
    throw error;
  }
}

function hasKey(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isAbsent(value) {
  return value === undefined || value === null;
}

function hasOwnerContent(content) {
  if (typeof content === 'string') return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  let hasWords = false;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'tool_result') return false;
    if (
      (block.type === 'text' &&
        typeof block.text === 'string' &&
        block.text.trim().length > 0) ||
      block.type === 'image' ||
      block.type === 'document'
    ) {
      hasWords = true;
    }
  }
  return hasWords;
}

// A record's time in epoch milliseconds, from an ISO string or a number, as
// the session index reads it; the CLI's loader agrees on every readable
// time. A message whose time is missing or unreadable counts as written
// before the move.
const readTimestampMs = ${readSessionEventTimestampMs.toString()};

// The message of a message row, as PersistedMessageRowSchema reads one.
const readMessage = ${readPersistedMessage.toString()};

function isOwnerMessage(record, movedAtMs) {
  const message = readMessage(record);
  if (message === undefined) return false;
  const timestampMs = readTimestampMs(record);
  if (timestampMs !== undefined && timestampMs >= movedAtMs) return false;
  if (
    hasKey(message, 'author') ||
    hasKey(message, 'sender') ||
    hasKey(message, 'hookEventName')
  ) {
    return false;
  }
  return (
    message.role === 'user' &&
    (isAbsent(message.hiddenFromUserViews) ||
      message.hiddenFromUserViews === false) &&
    message.isUserVisible !== false &&
    (isAbsent(message.visibility) || message.visibility === 'both') &&
    (isAbsent(message.userMessageSource) ||
      OWNER_SOURCES.has(message.userMessageSource)) &&
    hasOwnerContent(message.content)
  );
}

// Where a record's message object sits, as JSON.parse reads the record.
const locateMessage = ${locateRecordMessage.toString()};

// The record with the author added to its message, or undefined when it is
// not an owner message written before the move. The author goes into the
// record's own bytes, read as latin1 so that each byte is one character,
// rather than into the record written anew, so taking it back off gives
// back the record as it was, a trailing CR included.
function attributeRecord(record, authorMember, movedAtMs) {
  if (
    !record.includes(UNICODE_ESCAPE) &&
    (!record.includes(MESSAGE_TYPE) || !record.includes(USER_ROLE))
  ) {
    return undefined;
  }
  let value;
  try {
    value = JSON.parse(record.toString('utf8'));
  } catch {
    return undefined;
  }
  if (!isOwnerMessage(value, movedAtMs)) return undefined;
  const message = locateMessage(record.toString('latin1'));
  if (message === undefined) return undefined;
  return Buffer.concat([
    record.subarray(0, message.close),
    authorMember,
    record.subarray(message.close),
  ]);
}

// Read afresh each time, so that a copy that appears in a new project
// directory while a session is attributed is found.
function listProjectDirs(sessionsDir) {
  let entries = [];
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('-'))
    .map((entry) => path.join(sessionsDir, entry.name));
}

// Every path a copy of the session's transcript can have: the global,
// side-chat and project ones. The CLI reads the first that exists and the
// session index the largest, so every copy is attributed: attributing one
// alone could leave the other reader on the unattributed messages. A copy
// that is not a regular file is left alone.
function transcriptPaths(sessionsDir, sessionId) {
  const name = sessionId + '.jsonl';
  return [
    path.join(sessionsDir, name),
    path.join(sessionsDir, 'btw', name),
    ...listProjectDirs(sessionsDir).map((dir) => path.join(dir, name)),
  ];
}

// The copies of the session's transcript there are now.
function listCopies(sessionId) {
  return transcriptPaths(sessionsDir, sessionId).filter(
    (candidate) => lstatIfPresent(candidate)?.isFile() === true
  );
}

function writeAll(descriptor, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    offset += fs.writeSync(descriptor, buffer, offset, buffer.length - offset);
  }
}

// The index's own cache never unlinks the live database, since other
// processes hold it open. With the daemon stopped, one that still does keeps
// reading its unlinked copy, and the daemon builds a new one when it starts.
// The sidecars go first, then the database, then any sidecar that appeared
// meanwhile, as the index's quarantine moves them: an old log left beside a
// database created at the path is replayed onto it. Once a new database is
// there, the sidecars beside it are its own. It goes before every session's
// renames: an index a refresh built after an earlier session's renames would
// hold this session's old offsets.
function removeSessionIndex() {
  for (const suffix of [...SQLITE_SIDECAR_SUFFIXES, '']) {
    fs.rmSync(INPUT.indexPath + suffix, { force: true });
  }
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    if (lstatIfPresent(INPUT.indexPath) !== undefined) break;
    fs.rmSync(INPUT.indexPath + suffix, { force: true });
  }
}

// Streams the transcript, attributed, into a temporary file beside it,
// which takes the transcript's times, as the CLI keeps them when it
// rewrites a transcript's summary: the session index weighs a session's
// copies by them. No temporary file, and nothing left behind, when no
// record needs an attribution. A run killed partway leaves its temporary
// file for the next run to replace, which its fixed name allows; two runs
// at once would write over each other's.
function prepareAttributedCopy(transcriptPath, authorMember, movedAtMs) {
  const before = fs.statSync(transcriptPath);
  const copy = {
    transcriptPath,
    before,
    tempPath: undefined,
    after: undefined,
    renamed: false,
  };
  const tempPath = path.join(
    path.dirname(transcriptPath),
    '.' + path.basename(transcriptPath) + '.attribution.tmp'
  );
  fs.rmSync(tempPath, { force: true });
  const input = fs.openSync(transcriptPath, 'r');
  let output;
  let attributed = 0;
  try {
    output = fs.openSync(tempPath, 'wx', 0o600);
    fs.fchmodSync(output, before.mode & 0o7777);
    const writeRecord = (record, newline) => {
      const withAuthor = attributeRecord(record, authorMember, movedAtMs);
      if (withAuthor !== undefined) attributed += 1;
      writeAll(output, withAuthor === undefined ? record : withAuthor);
      if (newline) writeAll(output, NEWLINE);
    };
    const chunk = Buffer.alloc(CHUNK_BYTES);
    let pending = [];
    for (;;) {
      const read = fs.readSync(input, chunk, 0, CHUNK_BYTES, null);
      if (read === 0) break;
      const view = chunk.subarray(0, read);
      let start = 0;
      for (;;) {
        const newline = view.indexOf(0x0a, start);
        if (newline === -1) {
          pending.push(Buffer.from(view.subarray(start)));
          break;
        }
        pending.push(view.subarray(start, newline));
        writeRecord(Buffer.concat(pending), true);
        pending = [];
        start = newline + 1;
      }
    }
    const last = Buffer.concat(pending);
    if (last.length > 0) writeRecord(last, false);
    if (attributed === 0) return copy;
    // In seconds, which keep the fraction of a millisecond a Date drops.
    fs.futimesSync(output, before.atimeMs / 1000, before.mtimeMs / 1000);
    fs.fsyncSync(output);
    copy.after = fs.fstatSync(output);
    copy.tempPath = tempPath;
    return copy;
  } finally {
    fs.closeSync(input);
    if (output !== undefined) fs.closeSync(output);
    if (copy.tempPath === undefined) fs.rmSync(tempPath, { force: true });
  }
}

// What the session index weighs a copy of a session by, given the copy's
// stats.
function weight(copy, stats) {
  return {
    transcriptPath: copy.transcriptPath,
    transcriptSize: stats.size,
    transcriptMtimeMs: stats.mtimeMs,
  };
}

// The order in which the session index weighs a session's usable copies.
// An attribution leaves a copy as usable as it was, since it never
// rewrites a summary line.
const byIndexPreference = ${compareTranscriptCopies.toString()};

// Whether a session's copies, listed in the order the index weighs them,
// keep that order once each attributed copy replaces its transcript. Which
// copies the index can use is not known here, so every copy has to keep
// its place, not only the first. An attribution only lengthens a copy, so
// with the renames made in that order, the order also holds after each.
function keepsIndexOrder(order) {
  const weights = order.map((copy) => weight(copy, copy.after ?? copy.before));
  for (let next = 1; next < weights.length; next += 1) {
    if (byIndexPreference(weights[next - 1], weights[next]) > 0) return false;
  }
  return true;
}

// Renames each attributed copy of a session over its transcript. They go
// in the order the index weighs them, and only when that order holds after
// each rename, so a rename that fails partway leaves the index on the copy
// it picked before. Renames none, and says why, when a copy changed, went
// or appeared while the session was attributed, or when that order would
// not hold.
function replaceCopies(sessionId, copies) {
  if (copies.every((copy) => copy.tempPath === undefined)) return { ok: true };
  for (const { transcriptPath, before } of copies) {
    const current = lstatIfPresent(transcriptPath);
    if (
      current === undefined ||
      current.ino !== before.ino ||
      current.size !== before.size ||
      current.mtimeMs !== before.mtimeMs
    ) {
      return { ok: false, reason: 'TRANSCRIPT_CHANGED' };
    }
  }
  const listed = new Set(copies.map((copy) => copy.transcriptPath));
  if (listCopies(sessionId).some((copy) => !listed.has(copy))) {
    return { ok: false, reason: 'TRANSCRIPT_CHANGED' };
  }
  const order = [...copies].sort((left, right) =>
    byIndexPreference(weight(left, left.before), weight(right, right.before))
  );
  if (!keepsIndexOrder(order)) return { ok: false, reason: 'COPY_ORDER' };
  removeSessionIndex();
  for (const copy of order) {
    if (copy.tempPath === undefined) continue;
    fs.renameSync(copy.tempPath, copy.transcriptPath);
    copy.renamed = true;
  }
  return { ok: true };
}

const sessionsDir = path.join(INPUT.factoryDir, 'sessions');
let rewritten = 0;
const missing = [];
const skipped = [];
const changed = [];
function skipUnattributable(sessionId, error) {
  if (!error || !UNATTRIBUTABLE_CODES.has(error.code)) throw error;
  skipped.push({ sessionId, code: error.code });
}
for (const { sessionId, authorMember, movedAtMs } of INPUT.sessions) {
  const added = Buffer.from(authorMember);
  let found = false;
  const copies = [];
  try {
    for (const candidate of listCopies(sessionId)) {
      found = true;
      copies.push(prepareAttributedCopy(candidate, added, movedAtMs));
    }
    const replaced = replaceCopies(sessionId, copies);
    if (!replaced.ok) {
      if (replaced.reason === 'TRANSCRIPT_CHANGED') changed.push(sessionId);
      else skipped.push({ sessionId, code: replaced.reason });
    }
  } catch (error) {
    found = true;
    skipUnattributable(sessionId, error);
  } finally {
    for (const copy of copies) {
      if (copy.tempPath !== undefined && !copy.renamed) {
        fs.rmSync(copy.tempPath, { force: true });
      }
    }
  }
  if (copies.some((copy) => copy.renamed)) rewritten += 1;
  if (!found) missing.push(sessionId);
}
process.stdout.write(
  JSON.stringify({ rewritten, missing, skipped, changed }) + '\n'
);
`;

/**
 * Where the session index of the Factory directory `factoryDir` keeps its
 * database, joined with `/` as on a computer; `defaultCachePath` in
 * `@factory/runtime/session-index` opens it there, in the separators of the
 * platform it runs on. SQLite keeps its `-wal` and `-shm` logs beside it.
 */
export function getSessionIndexPath(factoryDir: string): string {
  return `${factoryDir}/cache/session-index/index.db`;
}

/**
 * The program that attributes to each moved session's former owner the
 * messages they wrote, for the computer's daemon user to run while no
 * daemon does. `factoryDir` is the daemon's Factory directory. It prints
 * its report as one line of JSON: `rewritten`, how many sessions had a copy
 * of their transcript attributed; `missing`, the sessions with no regular
 * transcript file; `skipped`, the sessions it left unattributed, each with
 * a code saying why; and `changed`, the sessions it left unattributed
 * because a copy of their transcript changed, went or appeared while it
 * was attributed, which a retry can attribute. It has no deadline of its own,
 * so a caller that stops waiting for it must stop it before the daemon
 * starts again or another run begins: two runs at once write each
 * transcript's attributed copy at the same temporary path.
 */
export function buildMovedSessionAuthorsProgram({
  factoryDir,
  movedAuthors,
}: {
  factoryDir: string;
  movedAuthors: readonly MovedSessionAttribution[];
}): string {
  const sessions = movedAuthors.map(({ sessionId, author, movedAt }) => {
    const movedAtMs = Date.parse(movedAt);
    // The session ID becomes a file name, and an unreadable time would
    // compare false and attribute every message.
    if (!SESSION_ID_PATTERN.test(sessionId) || Number.isNaN(movedAtMs)) {
      throw new MetaError('Unusable moved session attribution', {
        sessionId,
      });
    }
    return {
      sessionId,
      // What an attribution adds to a message: the author as its last
      // member, with line separators escaped as the CLI writes them.
      authorMember: `${AUTHOR_MEMBER_START}${escapeJsonLineSeparators(JSON.stringify(author))}`,
      movedAtMs,
    };
  });
  const input = {
    factoryDir,
    indexPath: getSessionIndexPath(factoryDir),
    ownerSources: [...OWNER_TYPED_USER_MESSAGE_SOURCES],
    sessions,
  };
  return `'use strict';\nconst INPUT = ${JSON.stringify(input)};\n${PROGRAM}`;
}

/**
 * `record`, a line of a transcript, as it read before the moved session
 * authors program attributed its message, or undefined when it is not a
 * message record whose message ends with an author as the program adds
 * one. The program adds the author to the record's own text, so this gives
 * back the record byte for byte, however its JSON was spelled.
 */
export function withoutMovedSessionAuthor(record: string): string | undefined {
  if (!record.includes(AUTHOR_MEMBER_START)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(record);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (!PersistedMessageRowSchema.safeParse(parsed).success) return undefined;
  const message = locateRecordMessage(record);
  if (
    message === undefined ||
    message.lastComma === -1 ||
    !record.startsWith(AUTHOR_MEMBER_START, message.lastComma)
  ) {
    return undefined;
  }
  return record.slice(0, message.lastComma) + record.slice(message.close);
}
