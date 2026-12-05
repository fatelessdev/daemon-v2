/**
 * Rules for editing files under an automation's `memory/` directory. Pure:
 * the disk store reads the current text, calls `applyAutomationMemoryEdit`,
 * and persists what it returns, so runs, users, and the daemon all resolve
 * concurrent writes the same way.
 *
 * The resolution rule is "one write path, last reader wins": an exact-text
 * `replace` applies when its old text still appears exactly once; a
 * whole-file `write` and a `delete` carry the sha256 of the text their
 * writer read and apply only while the file still has it. An edit that would
 * land on text the writer never saw is refused with the current text,
 * whoever the writer is, and the writer redoes its change on top of it.
 * Nothing is merged and nothing is displaced. A whole-file `write` onto a
 * file larger than one view is refused as well unless asked for by name,
 * since such a file is read in pages and a rewrite composed from one page
 * would drop the rest.
 */

import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

import {
  ATOMIC_TEMP_FILE_PATTERN,
  AUTOMATION_DAEMON_OWNED_MEMORY_FILES,
  AUTOMATION_MEMORY_FILE_VIEW_BYTES,
  AUTOMATION_FILE_EDIT_CONFLICT_REASONS,
  AUTOMATION_MEMORY_EDIT_CONFLICT_REASONS,
  AUTOMATION_SECRETS_FILE,
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_SKILLS_DIR,
  MAX_AUTOMATION_MEMORY_FILE_READ_BYTES,
  MAX_AUTOMATION_PATH_SEGMENT_BYTES,
  MAX_DESCRIBED_FILE_LIMIT_WARNINGS,
  MAX_SYNCED_FILE_BYTES,
} from '@factory/common/automations';

import { assertNever } from '../errors';
import { exceedsUtf8Bytes } from '../text/unicode';

import type {
  AutomationFileEditInput,
  AutomationMemoryEdit,
  AutomationMemoryEditApplied,
  AutomationMemoryEditConflict,
  AutomationMemoryEditOutcome,
  AutomationMemoryEditUnchanged,
  AutomationMemoryLimitWarning,
  AutomationSyncedFileAccounting,
} from './types';
import type {
  AutomationMemoryEditKnownResponse,
  AutomationMemoryEditResponse,
} from '@factory/common/api/v0/automations';
import type {
  AutomationFileEditConflictReason,
  AutomationMemoryEditConflictReason,
  AutomationMemoryPathAccess,
} from '@factory/common/automations';

const UNCHANGED: AutomationMemoryEditUnchanged = { kind: 'unchanged' };

function applied(content: string | undefined): AutomationMemoryEditApplied {
  return { kind: 'applied', content };
}

function conflict(
  reason: AutomationMemoryEditConflictReason,
  current: string | undefined,
  matches?: number
): AutomationMemoryEditConflict {
  return matches === undefined
    ? { kind: 'conflict', reason, current }
    : { kind: 'conflict', reason, matches, current };
}

/**
 * Lower-case hex sha256 of `text` as UTF-8: the fingerprint the store
 * reports for a memory file's text, which a whole-file write or a delete
 * names as its base. The one implementation, so what a read reports and what
 * the engine compares against can never disagree.
 */
export function textSha256(text: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(text)));
}

/** Whether `baseSha256` names `current` (in either case). */
function isBaseOf(current: string, baseSha256: string): boolean {
  return baseSha256.toLowerCase() === textSha256(current);
}

/**
 * How many times `needle` occurs in `text`, overlapping occurrences included:
 * `step\nstep\n` occurs twice in `step\nstep\nstep\n`, once at each line,
 * although the two occurrences share a line. `split` would count one and
 * let a stale writer replace the first two lines of a snippet that also
 * matches the last two.
 *
 * Two native searches settle the common zero and one cases. Beyond that the
 * count is taken in one Knuth-Morris-Pratt pass, linear in the text and the
 * needle: re-running `indexOf` from every match would compare the whole
 * needle again at each of them, which for a 512 KiB file of one repeated
 * character and a 256 KiB needle is a quarter of a million full comparisons
 * under the store's lock.
 */
function countOccurrences(text: string, needle: string): number {
  const first = text.indexOf(needle);
  if (first === -1) return 0;
  if (text.indexOf(needle, first + 1) === -1) return 1;
  const border = new Int32Array(needle.length);
  for (let i = 1, k = 0; i < needle.length; i += 1) {
    while (k > 0 && needle.charCodeAt(i) !== needle.charCodeAt(k)) {
      k = border[k - 1] ?? 0;
    }
    if (needle.charCodeAt(i) === needle.charCodeAt(k)) k += 1;
    border[i] = k;
  }
  let count = 0;
  for (let i = first, k = 0; i < text.length; i += 1) {
    while (k > 0 && text.charCodeAt(i) !== needle.charCodeAt(k)) {
      k = border[k - 1] ?? 0;
    }
    if (text.charCodeAt(i) === needle.charCodeAt(k)) k += 1;
    if (k === needle.length) {
      count += 1;
      k = border[k - 1] ?? 0;
    }
  }
  return count;
}

function applyReplace(
  current: string | undefined,
  edit: Extract<AutomationMemoryEdit, { kind: 'replace' }>
): AutomationMemoryEditOutcome {
  const text = current ?? '';
  if (edit.oldText === '') return conflict('text_not_found', current, 0);
  const matches = countOccurrences(text, edit.oldText);
  if (matches === 0) return conflict('text_not_found', current, 0);
  if (matches > 1 && !edit.replaceAll) {
    return conflict('text_ambiguous', current, matches);
  }
  // `replaceAll` replaces the non-overlapping occurrences, left to right.
  const pieces = text.split(edit.oldText);
  const replacements = edit.replaceAll ? pieces.length - 1 : 1;
  // Sized from the lengths before the text is built: with `replaceAll` the
  // expansion is replacements × the growth, which a short snippet replaced by
  // a long one in a large file can take far past anything a memory file holds.
  // A UTF-16 length is a lower bound on the UTF-8 bytes, so a result longer
  // than the byte bound in code units is over it; the final check below
  // measures the rest. Only growth is refused, so a file already over the
  // bound can still shrink.
  const nextLength =
    text.length + replacements * (edit.newText.length - edit.oldText.length);
  if (
    nextLength > text.length &&
    nextLength > MAX_AUTOMATION_MEMORY_FILE_READ_BYTES
  ) {
    return conflict('too_large', current);
  }
  const next = edit.replaceAll
    ? pieces.join(edit.newText)
    : // The function form keeps `$` sequences in newText literal.
      text.replace(edit.oldText, () => edit.newText);
  return next === text ? UNCHANGED : applied(next);
}

/**
 * A whole-file write lands only on the text its writer read: `baseSha256`
 * must be the current file's. A file that does not exist yet needs no base;
 * a base for a file that no longer exists names text that is gone, which is
 * a change since the read like any other. A file larger than one view is
 * refused before the base is checked, unless `rewriteLargeFile` asks for the
 * rewrite: every read of such a file reports the whole file's sha256, so a
 * writer holding one page and the right base could otherwise replace the
 * file with that page.
 */
function applyWrite(
  current: string | undefined,
  edit: Extract<AutomationMemoryEdit, { kind: 'write' }>
): AutomationMemoryEditOutcome {
  const { content, baseSha256 } = edit;
  if (content === current) return UNCHANGED;
  if (current === undefined) {
    return baseSha256 === undefined
      ? applied(content)
      : conflict('changed_since_read', current);
  }
  if (
    edit.rewriteLargeFile !== true &&
    exceedsUtf8Bytes(current, AUTOMATION_MEMORY_FILE_VIEW_BYTES)
  ) {
    return conflict('larger_than_one_view', current);
  }
  if (baseSha256 === undefined || !isBaseOf(current, baseSha256)) {
    return conflict('changed_since_read', current);
  }
  return applied(content);
}

/**
 * A delete removes only the text its deleter read: a file that changed
 * since is kept and answered with its current text, like a stale write. A
 * file that is already gone is unchanged, whatever the base names.
 */
function applyDelete(
  current: string | undefined,
  edit: Extract<AutomationMemoryEdit, { kind: 'delete' }>
): AutomationMemoryEditOutcome {
  if (current === undefined) return UNCHANGED;
  if (!isBaseOf(current, edit.baseSha256)) {
    return conflict('changed_since_read', current);
  }
  return applied(undefined);
}

function applyAppend(
  current: string | undefined,
  edit: Extract<AutomationMemoryEdit, { kind: 'append' }>
): AutomationMemoryEditOutcome {
  if (edit.content === '') return UNCHANGED;
  const text = current ?? '';
  const separator = text !== '' && !text.endsWith('\n') ? '\n' : '';
  return applied(text + separator + edit.content);
}

/**
 * The texts an edit carries. Each is refused before the edit applies unless
 * a store can persist it and read it back unchanged: Postgres `text` columns
 * cannot hold a NUL character, and a lone surrogate is written to UTF-8 as
 * U+FFFD, so a store that silently replaced either would persist text that
 * disagrees with the content and fingerprint it acknowledged.
 */
function isStorableText(text: string): boolean {
  return !text.includes('\u0000') && text.isWellFormed();
}

/** The texts an edit carries, each checked with `isStorableText` before the edit applies. */
function editTexts(edit: AutomationMemoryEdit): string[] {
  switch (edit.kind) {
    case 'replace':
      return [edit.oldText, edit.newText];
    case 'write':
      return [edit.content];
    case 'append':
      return [edit.content];
    case 'delete':
      return [];
    default:
      return assertNever(edit);
  }
}

function applyEdit(
  current: string | undefined,
  edit: AutomationMemoryEdit
): AutomationMemoryEditOutcome {
  if (!editTexts(edit).every(isStorableText)) {
    return conflict('binary_file', current);
  }
  switch (edit.kind) {
    case 'replace':
      return applyReplace(current, edit);
    case 'write':
      return applyWrite(current, edit);
    case 'append':
      return applyAppend(current, edit);
    case 'delete':
      return applyDelete(current, edit);
    default:
      return assertNever(edit);
  }
}

/**
 * The spelling under which a filesystem may alias a protected name, and
 * under which two names may be one file: lowercased, without the trailing
 * periods and spaces Windows drops from a name.
 */
export function protectedNameKey(segment: string): string {
  return segment.toLowerCase().replace(/[. ]+$/, '');
}

/** Matched like a protected name, so a Windows alias (`config.json.`) is still checked. */
function isJsonPath(path: string): boolean {
  return protectedNameKey(path).endsWith('.json');
}

function parsesAsJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

function applyJsonRule(
  path: string,
  current: string | undefined,
  edit: AutomationMemoryEdit,
  outcome: AutomationMemoryEditOutcome
): AutomationMemoryEditOutcome {
  if (
    outcome.kind !== 'applied' ||
    outcome.content === undefined ||
    !isJsonPath(path) ||
    parsesAsJson(outcome.content)
  ) {
    return outcome;
  }
  if (edit.kind === 'write') {
    return conflict('invalid_json', current);
  }
  const brokeParsingFile = current === undefined || parsesAsJson(current);
  return brokeParsingFile ? conflict('invalid_json', current) : outcome;
}

/**
 * Apply one edit to the current text of a mirrored content file (`current`
 * is `undefined` when the file does not exist) and return what the store
 * should persist. Never throws for an edit that cannot apply; those come
 * back as a conflict carrying the current text. An edit whose own text
 * carries a NUL character or a lone surrogate is refused as `binary_file`;
 * an edit whose result would be more than
 * MAX_AUTOMATION_MEMORY_FILE_READ_BYTES of UTF-8 as `too_large` (a
 * `replace` from its lengths, without building the result): no store reads
 * a file past that bound, so a store that wrote one could never edit it
 * again, not even to shrink or delete it. A whole-file `write` onto a file
 * larger than AUTOMATION_MEMORY_FILE_VIEW_BYTES is refused as
 * `larger_than_one_view` unless the edit carries `rewriteLargeFile`; a
 * `write` or `delete` whose `baseSha256` is not the current text's as
 * `changed_since_read`. The text rule of every section: the file engine
 * (`./fileEdits.ts`) adds its SKILL.md rule on top.
 *
 * A `*.json` file must still parse after the edit. Only an edit that would
 * break a file which parses today (or create one that does not) is refused.
 */
export function applyAutomationMemoryEdit(
  input: Omit<AutomationFileEditInput, 'section'>
): AutomationMemoryEditOutcome {
  const { path, current, edit } = input;
  const outcome = applyJsonRule(path, current, edit, applyEdit(current, edit));
  if (
    outcome.kind === 'applied' &&
    outcome.content !== undefined &&
    exceedsUtf8Bytes(outcome.content, MAX_AUTOMATION_MEMORY_FILE_READ_BYTES)
  ) {
    return conflict('too_large', current);
  }
  return outcome;
}

// =============================================================================
// Answers from another store or server
// =============================================================================

/**
 * Whether a conflict reason a store or server answered is one this release
 * knows. A reason it does not know came from a newer peer and cannot be
 * acted on, so readers fail rather than mistake it for a reason it is not.
 */
export function isAutomationMemoryEditConflictReason(
  value: string
): value is AutomationMemoryEditConflictReason {
  return AUTOMATION_MEMORY_EDIT_CONFLICT_REASONS.some(
    (reason) => reason === value
  );
}

/** {@link isAutomationMemoryEditConflictReason} for the file engine's reasons, the skill directory ones included. */
export function isAutomationFileEditConflictReason(
  value: string
): value is AutomationFileEditConflictReason {
  return AUTOMATION_FILE_EDIT_CONFLICT_REASONS.some(
    (reason) => reason === value
  );
}

/**
 * Whether a memory edit response is one this release interprets (see
 * `AutomationMemoryEditResponseSchema`): an `unknown` one is a newer
 * server's answer to an edit that may have landed, which the reader reports
 * as an outcome it cannot interpret.
 */
export function isKnownAutomationMemoryEditResponse(
  response: AutomationMemoryEditResponse
): response is AutomationMemoryEditKnownResponse {
  return response.kind !== 'unknown';
}

// =============================================================================
// Path classification
// =============================================================================

const READ_ONLY_ROOT_FILES: ReadonlySet<string> = new Set(
  AUTOMATION_DAEMON_OWNED_MEMORY_FILES.map((name) => name.toLowerCase())
);

/**
 * C0 controls (U+0000–U+001F) and DEL. No filesystem the mirror is restored
 * to takes a NUL in a name, and the rest only make a name that cannot be
 * typed or shown, so the whole range is refused rather than stored and lost
 * on the next run. Shared with the skill classifier (`./fileEdits.ts`).
 */
function hasControlCharacter(segment: string): boolean {
  for (const char of segment) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * An empty segment, or one that ends in a period or a space. Windows strips
 * trailing periods and spaces from a name, so `runs.json.` opens `runs.json`
 * there while every spelling-based check (a store's protected-name rule, the
 * backend's run-record filter) sees another name; `..` and its aliases
 * (`. `, `.. `, `...`) are refused by the same rule.
 */
const EMPTY_OR_WINDOWS_TRIMMED = /^$|[. ]$/;

/**
 * A segment that starts or ends in whitespace (`\s`, what `String#trim`
 * strips). The tools trim the paths they are given, so such a name, once
 * created or listed, could not be addressed through them: the trimmed
 * spelling reaches another file. Refused at creation, so every listed name
 * is one the tools reach.
 */
const WHITESPACE_EDGED = /^\s|\s$/;

/**
 * The characters Windows refuses in a name, other than the colon and the
 * backslash, which the whole path is checked for first. A name holding one
 * can be created and synced from a Linux host but never restored on a
 * Windows one, so that machine's copy of the memory would be incomplete.
 */
const WINDOWS_INVALID_CHARACTERS = /[<>"|?*]/;

/**
 * The device names Windows reserves, in any case and with any extension:
 * `CON.txt` and `nul.tar.gz` open the device there, not a file, and so do
 * the superscript spellings `COM¹`–`COM³` and `LPT¹`–`LPT³` (U+00B9,
 * U+00B2, U+00B3). Windows reads the name up to the first period and
 * drops the spaces before it, so `con .txt` and `NUL  .md` open the device
 * too. `COM0`, `COM10`, `CON1` and `con x` are ordinary names.
 */
const WINDOWS_RESERVED_DEVICE_NAME =
  /^(?:CON|PRN|AUX|NUL|COM[1-9\u00B9\u00B2\u00B3]|LPT[1-9\u00B9\u00B2\u00B3]) *(?:\..*)?$/i;

/**
 * Whether no file under an automation's `memory/` or `skills/` may have
 * `segment` as a path component: empty or ending in a period or a space
 * (`EMPTY_OR_WINDOWS_TRIMMED`), starting or ending in whitespace
 * (`WHITESPACE_EDGED`), a Windows device name (`con`, `nul.md`),
 * holding a character Windows allows in no name (`what?.md`, `a*b`) or a
 * control character, not well-formed UTF-16 (a lone surrogate becomes
 * U+FFFD in a URL or a file name, so the name would address another file
 * than the one given), longer than `MAX_AUTOMATION_PATH_SEGMENT_BYTES`, or
 * named as the disk store's atomic write names its temp files
 * (`ATOMIC_TEMP_FILE_PATTERN`), which every walk skips as a leftover.
 * Both classifiers refuse such a segment, so every store, disk or cloud,
 * refuses a name the next Computer could not restore or list.
 */
export function isInvalidAutomationPathSegment(segment: string): boolean {
  return (
    EMPTY_OR_WINDOWS_TRIMMED.test(segment) ||
    WHITESPACE_EDGED.test(segment) ||
    hasControlCharacter(segment) ||
    WINDOWS_INVALID_CHARACTERS.test(segment) ||
    WINDOWS_RESERVED_DEVICE_NAME.test(segment) ||
    ATOMIC_TEMP_FILE_PATTERN.test(segment) ||
    !segment.isWellFormed() ||
    exceedsUtf8Bytes(segment, MAX_AUTOMATION_PATH_SEGMENT_BYTES)
  );
}

/**
 * The segments of a path a caller gives under an automation directory:
 * split on `/`, `./` segments dropped. `undefined` for a path that names
 * no file: the empty path, an absolute one, one with a backslash or a colon
 * in it (on NTFS `secrets.json::$DATA` names the default data stream of
 * `secrets.json` itself and `notes.md:stream` an alternate stream, so a
 * colon could reach a protected file under a basename the protected-name
 * check does not see), and one with a segment the next Computer could not
 * restore (`isInvalidAutomationPathSegment`).
 */
export function splitAutomationPath(input: string): string[] | undefined {
  if (
    input === '' ||
    input.includes('\\') ||
    input.includes(':') ||
    input.startsWith('/')
  ) {
    return undefined;
  }
  const segments = input.split('/').filter((segment) => segment !== '.');
  if (segments.some(isInvalidAutomationPathSegment)) return undefined;
  return segments;
}

/**
 * The segments of a path a caller gives for a file of a section, relative
 * to `prefix` (the section directory, with the skill directory for a skill
 * file): {@link splitAutomationPath}, with the automation-relative spelling
 * (`prefix.join('/')/...`) stripped once. `undefined` for a path that
 * names no file of the section, and for one that still starts with the
 * prefix once it is stripped (`memory/memory/...`), which is refused rather
 * than silently redirected.
 */
export function splitAutomationRelativePath(
  input: string,
  prefix: readonly string[]
): string[] | undefined {
  const segments = splitAutomationPath(input);
  if (segments === undefined) return undefined;
  const hasPrefix = (parts: readonly string[]): boolean =>
    parts.length > prefix.length &&
    prefix.every((segment, index) => parts[index] === segment);
  if (hasPrefix(segments)) segments.splice(0, prefix.length);
  if (segments.length === 0 || hasPrefix(segments)) return undefined;
  return segments;
}

/**
 * The section-relative path a stored file id spells, or `undefined` for an
 * id that does not decode: the sync stores a memory file, and a skill's
 * supporting file, under the URL encoding of its path within the section,
 * and every cloud store reads the path back through this one rule (the id
 * contract checks safety, not encoding).
 */
export function decodeAutomationFileId(fileId: string): string | undefined {
  try {
    return decodeURIComponent(fileId);
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
}

/** The paths the stored ids that decode spell, in the ids' order; one that does not decode is left out. */
export function decodeAutomationFilePaths(fileIds: Iterable<string>): string[] {
  return [...fileIds].flatMap((fileId) => {
    const path = decodeAutomationFileId(fileId);
    return path === undefined ? [] : [path];
  });
}

/**
 * Normalize a path a caller gives for a memory file and say what may be done
 * with it. Accepts the memory-relative form (`notes.md`, `sub/dir/file.md`)
 * and the automation-relative form (`memory/notes.md`, `./memory/notes.md`);
 * `path` is always the posix memory-relative form, and feeding it back in
 * either form addresses the same file. A memory-relative path whose own
 * first directory is named `memory` would be read as the automation-relative
 * form, so the only spelling that could reach such a file
 * (`memory/memory/...`) is `invalid` rather than silently redirected.
 *
 * Protected names are matched case-insensitively and without trailing
 * periods or spaces, so a case-insensitive filesystem or Windows name
 * normalization cannot reach them under another spelling; a path with a
 * colon in it is `invalid`, so an NTFS alternate data stream cannot either.
 * `hidden` covers
 * `secrets.json` at any depth, matching the sync, which excludes it by
 * basename everywhere so that host credentials are never mirrored.
 * `read_only` covers the daemon-owned `state.json` and `runs.json` at the
 * memory root; a path that uses one of them as a directory
 * (`state.json/notes.md`) is `invalid`, since that file can never be a
 * directory. A segment with a control character (U+0000–U+001F, U+007F) is
 * `invalid` too, and so is a segment that ends in a period or a space:
 * Windows strips trailing periods and spaces from a name, so `runs.json.`
 * would open `runs.json` (and `. ` or `.. ` resolve as `.` or `..`) after the
 * classifier and every spelling-based check had read it as another name.
 * A segment with a character Windows refuses in a name (`< > " | ? *`, the
 * colon and backslash being refused already) or that is a device name it
 * reserves (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, their
 * superscript spellings `COM¹`–`COM³` and `LPT¹`–`LPT³`, in any case and
 * with any extension) is `invalid` for the same reason as one
 * longer than 200 UTF-8 bytes: every store, disk or cloud, refuses a name
 * the next Computer could not restore, and a Windows one cannot create
 * these. A segment that is not well-formed Unicode is `invalid` as well: a
 * lone surrogate is written to the filesystem as U+FFFD, so the file
 * created or changed would not be the one the caller named.
 */
export function classifyAutomationMemoryPath(input: string): {
  path: string;
  access: AutomationMemoryPathAccess;
} {
  const invalid = { path: input, access: 'invalid' as const };
  const segments = splitAutomationRelativePath(input, [AUTOMATION_MEMORY_DIR]);
  if (segments === undefined) return invalid;
  const path = segments.join('/');
  const lowerSegments = segments.map(protectedNameKey);
  if (lowerSegments.includes(protectedNameKey(AUTOMATION_SECRETS_FILE))) {
    return { path, access: 'hidden' };
  }
  const [rootName] = lowerSegments;
  if (rootName !== undefined && READ_ONLY_ROOT_FILES.has(rootName)) {
    return segments.length === 1
      ? { path, access: 'read_only' }
      : { path: input, access: 'invalid' };
  }
  return { path, access: 'editable' };
}

/**
 * The path among `paths` (the files a store holds) that `path` cannot be a
 * file next to: an ancestor that is itself a file (`notes.md` for
 * `notes.md/today.md`), a file under it (`notes.md/today.md` for
 * `notes.md`), the same name spelled otherwise (`notes.md` for
 * `Notes.md`), or a file in a directory spelled otherwise than one of this
 * path's (`Notes/a.md` for `notes/b.md`). A disk cannot hold both, so a
 * store with no directories of its own refuses the second before the next
 * run tries to restore them. Compared ignoring case, since the disk may
 * (Windows, a default macOS volume): `Notes` and `notes/today.md` cannot
 * both be restored there either, and `Notes.md` restored over `notes.md`
 * would replace one writer's file with the other's. The path itself,
 * spelled as held, is the file and not a collision. Undefined when there is
 * none.
 */
export function findAutomationMemoryPathCollision(
  path: string,
  paths: Iterable<string>
): string | undefined {
  const segments = path.split('/');
  for (const other of paths) {
    if (other === path) continue;
    const otherSegments = other.split('/');
    const shared = Math.min(segments.length, otherSegments.length);
    let index = 0;
    while (index < shared && segments[index] === otherSegments[index]) {
      index += 1;
    }
    // Spelled alike down to the shorter path's end: one is under the other.
    // Otherwise the first level spelled differently decides: a level that
    // differs only in case is one entry on such a volume, whether it is the
    // file or a directory on the way to it.
    if (
      index === shared ||
      (segments[index] ?? '').toLowerCase() ===
        (otherSegments[index] ?? '').toLowerCase()
    ) {
      return other;
    }
  }
  return undefined;
}

// =============================================================================
// Sync limit warnings
// =============================================================================

/**
 * The inline bytes the sync charges to the content budget for `files`:
 * every file it carries with content, which leaves out the ones past the
 * per-file cap and the binary ones.
 */
export function sumAutomationMemoryInlineBytes(
  files: ReadonlyArray<
    Pick<AutomationSyncedFileAccounting, 'sizeBytes' | 'binary'>
  >
): number {
  return files.reduce(
    (sum, file) =>
      file.sizeBytes > MAX_SYNCED_FILE_BYTES || file.binary === true
        ? sum
        : sum + file.sizeBytes,
    0
  );
}

function formatKiB(bytes: number): string {
  return `${Math.ceil(bytes / 1024)} KiB`;
}

/**
 * One plain sentence saying what the cloud mirror will leave out. A warning
 * without a `section` is about `memory/`; the skills section's carry
 * `section: 'skills'`.
 */
export function describeAutomationMemoryLimitWarning(
  warning: AutomationMemoryLimitWarning
): string {
  const dir = warning.section ?? AUTOMATION_MEMORY_DIR;
  switch (warning.kind) {
    case 'file_too_large':
      return `${dir}/${warning.path} is ${formatKiB(warning.bytes)}, over the ${formatKiB(warning.limitBytes)} per-file limit, so only its name and size will sync to the cloud, not its content.`;
    case 'too_many_files':
      return `${dir}/ holds ${warning.count} files, over the limit of ${warning.limit}, so none of them will sync to the cloud until files are removed.`;
    case 'content_budget_exceeded':
      // The skills section is charged after memory, so its figure is both
      // sections together and its files are the ones the sync leaves out.
      return warning.section === AUTOMATION_SKILLS_DIR
        ? `${AUTOMATION_MEMORY_DIR}/ and ${dir}/ together hold ${formatKiB(warning.bytes)} of content, over the ${formatKiB(warning.limitBytes)} budget per automation, which memory is charged to first, so some skill files will sync to the cloud without their content.`
        : `${dir}/ holds ${formatKiB(warning.bytes)} of content, over the ${formatKiB(warning.limitBytes)} budget per automation, so some files will sync to the cloud without their content.`;
    default:
      return assertNever(warning);
  }
}

/**
 * The sync warnings an answer carries, described: the section-wide ones
 * whole, the per-file ones up to `MAX_DESCRIBED_FILE_LIMIT_WARNINGS` with
 * the rest counted in one line, so a tree of thousands of oversized files
 * cannot grow an answer past what a relay carries.
 */
export function describeAutomationLimitWarningsBounded(
  warnings: readonly AutomationMemoryLimitWarning[]
): string[] {
  const perFile = warnings.filter(
    (warning) => warning.kind === 'file_too_large'
  );
  const sectionWide = warnings.filter(
    (warning) => warning.kind !== 'file_too_large'
  );
  const omitted = perFile.slice(MAX_DESCRIBED_FILE_LIMIT_WARNINGS);
  const dir = omitted[0]?.section ?? AUTOMATION_MEMORY_DIR;
  return [
    ...perFile
      .slice(0, MAX_DESCRIBED_FILE_LIMIT_WARNINGS)
      .map(describeAutomationMemoryLimitWarning),
    ...(omitted.length > 0
      ? [
          `${omitted.length} more files under ${dir}/ are over the per-file limit, so only their names and sizes will sync to the cloud, not their content.`,
        ]
      : []),
    ...sectionWide.map(describeAutomationMemoryLimitWarning),
  ];
}
// =============================================================================
// Run records
// =============================================================================

/**
 * The key a record in the daemon-owned `runs.json` is stored under: its own
 * `runId` for a run in a shared session (several runs share that session),
 * its session id for every other run. Every writer of the file, the daemon's
 * and the backend's merge of an uploaded copy, identifies a record by this
 * key, so the same run is never stored twice. A name for one record, by its
 * run id alone or by its session, keys the same way.
 */
export function automationRunRecordKey(
  record: { sessionId: string; runId?: string } | { runId: string }
): string {
  if (!('sessionId' in record)) {
    return record.runId;
  }
  return record.runId ?? record.sessionId;
}
