import { normalizeChangeLineEndings } from './normalize-line-endings';
import { FileEditChange, FileEditResult } from './types';

/**
 * Preserves the newline ending convention of the original file content.
 * If the original had a trailing newline and the new doesn't, adds it.
 * If the original didn't have a trailing newline and the new does, removes it.
 *
 * @param originalContent The original file content
 * @param newContent The new content to be written
 * @returns The new content with preserved newline ending
 */
export function preserveNewlineEnding(
  originalContent: string,
  newContent: string
): string {
  const originalHasNewline = originalContent.endsWith('\n');
  const newHasNewline = newContent.endsWith('\n');

  if (originalHasNewline && !newHasNewline) {
    return `${newContent}\n`;
  }
  if (!originalHasNewline && newHasNewline) {
    return newContent.slice(0, -1);
  }
  return newContent;
}

export function validateChange(
  content: string,
  change: FileEditChange,
  changeIndex?: number
): FileEditResult {
  const prefix = changeIndex !== undefined ? `Change ${changeIndex + 1}: ` : '';
  const normalizedChange = normalizeChangeLineEndings(content, change);

  // Special case: if old_str is empty and file is empty, this is creating a new file
  if (normalizedChange.old_str === '' && content === '') {
    return {
      success: true,
      message: '',
      changesApplied: 1,
    };
  }

  // Every string includes '', so the occurrence checks below would accept
  // an empty old_str against a non-empty file and splice new_str between
  // every character.
  if (normalizedChange.old_str === '') {
    return {
      success: false,
      message: `${prefix}Error: old_str is empty, but the file is not empty. Provide the exact text to replace; an empty old_str only writes content into an empty file.`,
    };
  }

  if (!content.includes(normalizedChange.old_str)) {
    return {
      success: false,
      message: `${prefix}Error: The text to replace was not found in the file. Please ensure the old_str parameter matches the exact text in the file, including whitespace and line breaks.`,
    };
  }

  const occurrences = content.split(normalizedChange.old_str).length - 1;

  if (occurrences > 1 && !normalizedChange.change_all) {
    return {
      success: false,
      message: `${prefix}Error: Found ${occurrences} occurrences of the specified text, but change_all is false. Either:\n1. Provide more context in old_str to make it unique\n2. Set change_all to true if you want to replace all ${occurrences} occurrences`,
    };
  }

  // Replacing whole lines with text that lacks the final line break glues
  // the next line onto the replacement's last line. In a Python file that
  // can turn a statement into the tail of a comment and still parse, so the
  // loss surfaces only as wrong behavior. A join the author means is still
  // expressible by extending both strings over the joined text.
  const { old_str: oldStr, new_str: newStr } = normalizedChange;
  if (
    oldStr.endsWith('\n') &&
    newStr !== '' &&
    !newStr.endsWith('\n') &&
    content.indexOf(oldStr) + oldStr.length < content.length
  ) {
    return {
      success: false,
      message: `${prefix}Error: old_str ends with a line break but new_str does not, so the line after the match would be joined onto the last line of new_str. End new_str with a line break (in a Script input block, leave an empty line before the tag line), or extend both strings over the text you mean to join.`,
    };
  }

  return {
    success: true,
    message: '',
    changesApplied: normalizedChange.change_all ? occurrences : 1,
  };
}

export function applyChange(content: string, change: FileEditChange): string {
  const normalizedChange = normalizeChangeLineEndings(content, change);

  // ''.split('') is [], so an empty old_str must take the single-replace
  // path to write new_str into an empty file.
  if (normalizedChange.change_all && normalizedChange.old_str !== '') {
    return content
      .split(normalizedChange.old_str)
      .join(normalizedChange.new_str);
  }
  return content.replace(
    normalizedChange.old_str,
    () => normalizedChange.new_str
  );
}

/**
 * Like `applyChange`, but locates `old_str` in `matching` while splicing the
 * replacement into `original`. Used when the caller saw a length-preserving
 * transformed view of the file (e.g. via a secret scrubber) but writes must
 * land in the untransformed bytes on disk.
 *
 * Falls back to `applyChange(original, change)` when length parity is broken
 * or `old_str` is empty.
 */
export function applyChangeByOffset(
  original: string,
  matching: string,
  change: FileEditChange
): string {
  if (original.length !== matching.length) {
    return applyChange(original, change);
  }

  const normalizedChange = normalizeChangeLineEndings(matching, change);
  const oldStr = normalizedChange.old_str;
  const newStr = normalizedChange.new_str;

  if (oldStr === '') {
    return applyChange(original, change);
  }

  let result = '';
  let cursor = 0;
  let pos = matching.indexOf(oldStr);
  while (pos !== -1) {
    result += original.slice(cursor, pos) + newStr;
    cursor = pos + oldStr.length;
    if (!normalizedChange.change_all) break;
    pos = matching.indexOf(oldStr, cursor);
  }
  return result + original.slice(cursor);
}
