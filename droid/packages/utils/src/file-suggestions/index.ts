import type { FileSuggestionDisplayParts } from './types';

export type { FileSuggestionDisplayParts } from './types';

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
