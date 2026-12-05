import fs from 'node:fs';
import path from 'node:path';

import { isPathInsideDirectory } from '@/tools/executors/client/file-tools/utils';
import { TAG_WORD_CHAR } from '@/utils/constants';
import type { TagRead, TaggedFileRef, TaggedFileSpan } from '@/utils/types';

function isWordChar(c: string): boolean {
  return TAG_WORD_CHAR.test(c);
}

const UNQUOTED_PATH = /[^\s)\]}:,;>]*/y;

// Only this platform's separator: on POSIX a backslash is part of a filename,
// and rewriting it would name a different file.
function normalizePosix(p: string): string {
  return p.split(path.sep).join('/');
}

const isQuote = (c: string | undefined): c is '"' | "'" =>
  c === '"' || c === "'";

// `/\/+$/` retries from every slash in a run: quadratic in the run's length.
function withoutTrailingSlashes(p: string): string {
  let end = p.length;
  while (p[end - 1] === '/') end--;
  return p.slice(0, end);
}

/**
 * Every tag the scan reads, valid or not, with the input it consumes: an `@`
 * not preceded by a word character, then a quoted path or a path up to the
 * first stop character. `path` is unset where submission attaches nothing,
 * and an unclosed quote reads past the input and ends the scan.
 */
export function readTags(input: string): TagRead[] {
  const reads: TagRead[] = [];

  for (let i = input.indexOf('@'); i !== -1; i = input.indexOf('@', i + 1)) {
    const prev = i > 0 ? input[i - 1] : undefined;
    if (prev && isWordChar(prev)) continue;

    const next = input[i + 1];
    if (!next) continue;

    const start = i;
    let relativePath: string;

    if (isQuote(next)) {
      const close = input.indexOf(next, i + 2);
      if (close === -1) {
        reads.push({ start, end: Infinity });
        break;
      }
      relativePath = input.slice(i + 2, close);
      i = close;
    } else {
      UNQUOTED_PATH.lastIndex = i + 1;
      UNQUOTED_PATH.exec(input);
      i = UNQUOTED_PATH.lastIndex - 1;
      relativePath = input.slice(start + 1, i + 1);
    }

    // Strip trailing slashes to normalize directory paths
    const normalizedPath = withoutTrailingSlashes(relativePath);
    const attaches =
      normalizedPath !== '' &&
      !relativePath.includes('\n') &&
      !isQuote(relativePath[0]);
    reads.push({
      start,
      end: i + 1,
      ...(attaches && { path: normalizedPath }),
    });
  }

  return reads;
}

/**
 * Every `@path` tag in `input` that submission attaches. Lexical only;
 * nothing here checks that the path exists.
 */
export function findTaggedFileSpans(input: string): TaggedFileSpan[] {
  return readTags(input).flatMap(({ start, end, path: readPath }) =>
    readPath === undefined ? [] : [{ start, end, path: readPath }]
  );
}

/**
 * The shortest text after which the tag scan stands where it does after
 * `text`: between tags, just after a word character or not; at an `@` whose
 * tag the next character decides; or inside an unquoted or quoted tag.
 */
export function tagScanContext(text: string): string {
  const last = readTags(text).at(-1);
  if (last?.end === Infinity) return ` @${text[last.start + 1]}`;
  if (last?.end === text.length && !isQuote(text[last.start + 1])) {
    return ' @x';
  }
  const [beforeLast, lastChar] = [text.at(-2), text.at(-1)];
  if (lastChar === '@' && !(beforeLast && isWordChar(beforeLast))) return ' @';
  return lastChar && isWordChar(lastChar) ? 'a' : ' ';
}

/**
 * Spells paths as tags for an `@` placed between `before` and `after`: the
 * first spelling of a path that {@link findTaggedFileSpans} reads back whole,
 * as that same path, or `undefined` when none does. The grammar has no
 * escapes, so a path that needs quotes yet holds both quote characters, or
 * starts with one, has no tag; and after an unclosed quoted tag nothing does,
 * since a new quote would close that tag.
 *
 * Whether the scan reaches that `@` depends on `before` alone, and a tag that
 * ends where it should reads back the same whatever follows the first
 * character of `after`, so one scan of the draft serves every path.
 */
export function taggedPathFormatter({
  before = '',
  after = '',
}: {
  before?: string;
  after?: string;
} = {}): (relativePath: string) => string | undefined {
  // Any one-character path stands in for the tag: the scan either starts a
  // tag at this `@` or has already consumed it.
  if (findTaggedFileSpans(`${before}@_`).at(-1)?.start !== before.length) {
    return () => undefined;
  }
  const next = after.slice(0, 1);
  return (relativePath) => {
    const normalizedPath = withoutTrailingSlashes(relativePath);
    return [relativePath, `"${relativePath}"`, `'${relativePath}'`].find(
      (tag) =>
        findTaggedFileSpans(`@${tag}${next}`).some(
          ({ start, end, path: readPath }) =>
            start === 0 && end === 1 + tag.length && readPath === normalizedPath
        )
    );
  };
}

export function extractTaggedFiles(
  input: string,
  cwd: string
): TaggedFileRef[] {
  const results: TaggedFileRef[] = [];
  const seenAbs = new Set<string>();

  for (const { path: relativePath } of findTaggedFileSpans(input)) {
    try {
      const absolutePath = path.resolve(cwd, relativePath);
      if (
        !isPathInsideDirectory({ targetPath: absolutePath, directory: cwd })
      ) {
        continue;
      }
      if (!fs.existsSync(absolutePath)) continue;
      const stats = fs.statSync(absolutePath);

      // Accept both files and directories
      const isDirectory = stats.isDirectory();
      const isFile = stats.isFile();
      if (!isFile && !isDirectory) continue;

      const absNorm = normalizePosix(absolutePath);
      if (seenAbs.has(absNorm)) continue;
      seenAbs.add(absNorm);

      results.push({
        relativePath: normalizePosix(relativePath),
        absolutePath: absNorm,
        isDirectory,
      });
    } catch {
      continue;
    }
  }

  return results;
}
