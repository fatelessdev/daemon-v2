import type { FileSuggestionDisplayParts, PathEndingIndex } from './types';

export type { FileSuggestionDisplayParts, PathEndingIndex } from './types';

// `\u00A0` is here because contentEditable inputs can insert a non-breaking
// space where a plain space was typed, and `\u3000` because IMEs insert the
// ideographic space when composing CJK text.
const WHITESPACE_CHARACTERS = new Set([
  ' ',
  '\t',
  '\n',
  '\r',
  '\u00A0',
  '\u3000',
]);

const MENTION_OPENERS = new Set([
  ...WHITESPACE_CHARACTERS,
  '(',
  '[',
  '{',
  '"',
  "'",
  '`',
]);

/**
 * Whether `index` holds an `@` that opens a file mention, rather than one
 * sitting inside a larger token such as an email address or
 * `git@github.com:org/repo`.
 */
export function isFileMentionStart(text: string, index: number): boolean {
  if (text[index] !== '@') {
    return false;
  }
  if (index === 0) {
    return true;
  }
  return MENTION_OPENERS.has(text.charAt(index - 1));
}

/**
 * Index of the `@` that opens the file mention containing `cursorPosition`, or
 * `-1` when the cursor is not inside one. Scans backward so an inner `@` cannot
 * shadow the real opener (`@node_modules/@types/node`).
 */
export function findFileMentionStart(
  text: string,
  cursorPosition: number
): number {
  for (let index = cursorPosition - 1; index >= 0; index--) {
    if (WHITESPACE_CHARACTERS.has(text.charAt(index))) {
      return -1;
    }
    if (isFileMentionStart(text, index)) {
      return index;
    }
  }
  return -1;
}

/**
 * Index one past the last character of the mention opened at `startIndex`.
 * Shares {@link WHITESPACE_CHARACTERS} with the opener check so a character
 * that can precede a mention always terminates one too.
 */
export function findFileMentionEnd(text: string, startIndex: number): number {
  let end = startIndex + 1;
  while (end < text.length && !WHITESPACE_CHARACTERS.has(text.charAt(end))) {
    end++;
  }
  return end;
}

// Listing paths are `/`-separated on every platform, so directory
// boundaries and display parts split on `/` alone; a backslash is a byte of
// a file name.
function extractDirectoriesFromFiles(filePaths: string[]): string[] {
  const dirSet = new Set<string>();

  for (const filePath of filePaths) {
    const pathParts = filePath.replace(/\/$/, '').split('/');

    for (let index = 1; index < pathParts.length; index++) {
      dirSet.add(pathParts.slice(0, index).join('/'));
    }
  }

  return Array.from(dirSet).sort((a, b) => {
    const aDepth = a.split('/').length;
    const bDepth = b.split('/').length;
    if (aDepth !== bDepth) {
      return aDepth - bDepth;
    }
    return a.localeCompare(b);
  });
}

export function getFileSuggestionCandidates(filePaths: string[]): string[] {
  const directories = extractDirectoriesFromFiles(filePaths).map(
    (directory) => `${directory}/`
  );
  return [...directories, ...filePaths];
}

export function getFileSuggestionDisplayParts(
  filePath: string
): FileSuggestionDisplayParts {
  const isDirectory = filePath.endsWith('/');
  const pathWithoutTrailingSlash = isDirectory
    ? filePath.slice(0, -1)
    : filePath;
  const lastSlashIndex = pathWithoutTrailingSlash.lastIndexOf('/');
  const basename =
    lastSlashIndex >= 0
      ? pathWithoutTrailingSlash.substring(lastSlashIndex + 1)
      : pathWithoutTrailingSlash;

  return {
    directory:
      lastSlashIndex >= 0
        ? pathWithoutTrailingSlash.substring(0, lastSlashIndex)
        : '',
    filename: isDirectory ? `${basename}/` : basename,
    isDirectory,
  };
}

function getPathBasename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function stripTrailingSlashes(path: string): string {
  return path.replace(/\/+$/, '');
}

function addToBasenameBucket(
  buckets: Map<string, string[]>,
  path: string
): void {
  const basename = getPathBasename(path);
  const bucket = buckets.get(basename);
  if (bucket) {
    bucket.push(path);
  } else {
    buckets.set(basename, [path]);
  }
}

/**
 * Indexes normalized POSIX paths relative to one root. A path ending in `/`
 * is a directory entry; `directoryPaths` adds directories reported apart
 * from the files.
 */
export function buildPathEndingIndex(
  filePaths: Iterable<string>,
  directoryPaths: Iterable<string> = []
): PathEndingIndex {
  const files = new Set<string>();
  const byBasename = new Map<string, string[]>();
  const directories = new Set<string>();
  const directoriesByBasename = new Map<string, string[]>();
  // Every added directory brings its ancestors, so the walk can stop at the
  // first one already indexed.
  const addDirectory = (directory: string) => {
    let current = directory;
    while (current && !directories.has(current)) {
      directories.add(current);
      addToBasenameBucket(directoriesByBasename, current);
      const slashIndex = current.lastIndexOf('/');
      current = slashIndex === -1 ? '' : current.slice(0, slashIndex);
    }
  };
  for (const directoryPath of directoryPaths) {
    addDirectory(stripTrailingSlashes(directoryPath));
  }
  for (const filePath of filePaths) {
    if (!filePath) continue;
    if (filePath.endsWith('/')) {
      addDirectory(stripTrailingSlashes(filePath));
      continue;
    }
    if (files.has(filePath)) continue;
    files.add(filePath);
    addToBasenameBucket(byBasename, filePath);
    const slashIndex = filePath.lastIndexOf('/');
    if (slashIndex > 0) addDirectory(filePath.slice(0, slashIndex));
  }
  return { files, byBasename, directories, directoriesByBasename };
}

/**
 * Whether no file link may name a POSIX path: an empty one, a network root,
 * or a parent traversal, whose target hangs on symlinks no lexical check
 * sees. The daemon refuses these, so the client renders them as plain text.
 */
export function isUnlinkablePath(path: string): boolean {
  return (
    path.trim() === '' ||
    path.startsWith('//') ||
    path.split('/').includes('..')
  );
}

function matchPathEnding(
  bucket: ReadonlyMap<string, readonly string[]>,
  lookupPath: string
): string[] {
  return (
    bucket
      .get(getPathBasename(lookupPath))
      ?.filter(
        (indexedPath) =>
          indexedPath === lookupPath || indexedPath.endsWith(`/${lookupPath}`)
      ) ?? []
  );
}

/**
 * Indexed paths equal to `path` or ending with `/` + `path`, directories
 * returned with a trailing `/`. A path ending in `/` matches directories
 * only; any other path matches files and directories alike, since folders
 * are usually written without the slash.
 */
export function findPathEndingMatches(
  path: string,
  index: PathEndingIndex
): string[] {
  const lookupPath = stripTrailingSlashes(path);
  const directories = matchPathEnding(
    index.directoriesByBasename,
    lookupPath
  ).map((match) => `${match}/`);
  return lookupPath === path
    ? [...matchPathEnding(index.byBasename, lookupPath), ...directories]
    : directories;
}
