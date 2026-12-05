import * as diffLib from 'diff';
import { diff3Merge } from 'node-diff3';

import { logException } from '@factory/logging';

import type {
  TextMergeConflict,
  TextMergeInput,
  TextMergeResult,
} from './types';

/** A replacement is the minimal line diff only when no lines can match. */
export function hasNoCommonDiffLines(
  originalContent: string,
  editedContent: string,
  ignoreWhitespace: boolean = false
): boolean {
  if (!originalContent || !editedContent) return true;
  const key = (line: string): string => (ignoreWhitespace ? line.trim() : line);
  const firstLine = (content: string): string => {
    const end = content.indexOf('\n');
    return end === -1 ? content : content.slice(0, end + 1);
  };
  const lastLine = (content: string): string =>
    content.slice(content.lastIndexOf('\n', content.length - 2) + 1);
  // Ordinary edits usually retain either boundary; avoid allocating a set.
  if (
    key(firstLine(originalContent)) === key(firstLine(editedContent)) ||
    key(lastLine(originalContent)) === key(lastLine(editedContent))
  )
    return false;

  const [smaller, larger] =
    originalContent.length <= editedContent.length
      ? [originalContent, editedContent]
      : [editedContent, originalContent];
  // Retain line terminators, including a missing final newline, exactly as
  // jsdiff's default line tokenizer does. Bare CR is not a separator.
  const lines = (content: string): string[] =>
    content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const keys = new Set(lines(smaller).map(key));
  return !lines(larger).some((line) => keys.has(key(line)));
}

function disjointPatch(originalContent: string, editedContent: string): string {
  const lines: string[] = [];
  const counts = { '-': 0, '+': 0 };
  for (const [prefix, content] of [
    ['-', originalContent],
    ['+', editedContent],
  ] as const) {
    const contentLines = content ? content.split('\n') : [];
    if (content.endsWith('\n')) contentLines.pop();
    counts[prefix] = contentLines.length;
    for (const line of contentLines) lines.push(`${prefix}${line}`);
    if (content && !content.endsWith('\n')) {
      lines.push('\\ No newline at end of file');
    }
  }
  return diffLib.formatPatch({
    oldFileName: 'previous',
    newFileName: 'current',
    oldHeader: '',
    newHeader: '',
    hunks: [
      {
        oldStart: 1,
        oldLines: counts['-'],
        newStart: 1,
        newLines: counts['+'],
        lines,
      },
    ],
  });
}

const NO_CHANGE_DIFF_PLACEHOLDER = '<file contents unchanged>';
const REMOVED_DIFF_PLACEHOLDER = '<user has removed this diff>';
const USER_DELETED_CONTENT_PLACEHOLDER =
  '<user has removed the result of this tool call>';

interface GetDiffParams {
  originalContent: string;
  editedContent: string;
  contextLines?: number;
  ignoreWhitespace?: boolean;
}

export function getDiff({
  originalContent,
  editedContent,
  contextLines = 3,
  ignoreWhitespace = true,
}: GetDiffParams): string {
  if (
    originalContent === USER_DELETED_CONTENT_PLACEHOLDER ||
    editedContent === USER_DELETED_CONTENT_PLACEHOLDER
  ) {
    return REMOVED_DIFF_PLACEHOLDER;
  }
  if (originalContent === editedContent) {
    return NO_CHANGE_DIFF_PLACEHOLDER;
  }

  try {
    let patch = hasNoCommonDiffLines(
      originalContent,
      editedContent,
      ignoreWhitespace
    )
      ? disjointPatch(originalContent, editedContent)
      : diffLib.createTwoFilesPatch(
          'previous',
          'current',
          originalContent,
          editedContent,
          '',
          '',
          { context: contextLines, ignoreWhitespace }
        );

    // Remove the first line if it only contains ===
    const lines = patch.split('\n');
    if (lines[0]?.match(/^=+$/)) {
      patch = lines.slice(1).join('\n');
    }

    // Retain the historical formatting contract, including terminal trimming.
    return patch.trim();
  } catch (error) {
    logException(error, 'Error generating diff');
    return '(diff unavailable)';
  }
}

/** Merge text without normalizing line endings or returning a partial conflict result. */
export function mergeText({
  base,
  local,
  remote,
  maxLines,
  maxLinePairs,
  preferOnConflict,
  acceptIdenticalChanges = false,
}: TextMergeInput): TextMergeResult {
  if (
    !Number.isSafeInteger(maxLines) ||
    maxLines < 0 ||
    !Number.isSafeInteger(maxLinePairs) ||
    maxLinePairs < 0
  ) {
    return { kind: 'limit', work: 0 };
  }
  if (local === remote || remote === base)
    return { kind: 'clean', text: local, work: 0 };
  if (local === base) return { kind: 'clean', text: remote, work: 0 };

  // Tokens retain CRLF, lone CR, final newlines, and a missing final newline.
  const tokenize = (text: string): string[] =>
    text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
  const baseLines = tokenize(base);
  const localLines = tokenize(local);
  const remoteLines = tokenize(remote);
  const work = baseLines.length * (localLines.length + remoteLines.length);
  if (
    work > maxLinePairs ||
    [baseLines, localLines, remoteLines].some(
      (lines) => lines.length > maxLines
    )
  ) {
    return { kind: 'limit', work: 0 };
  }
  const regions = diff3Merge(localLines, baseLines, remoteLines, {
    // Identical conflict regions can hide distinct deletions among repeated lines.
    excludeFalseConflicts: false,
  });
  const parts: string[] = [];
  const conflicts: TextMergeConflict[] = [];
  for (const region of regions) {
    if (region.conflict === undefined) {
      parts.push((region.ok ?? []).join(''));
      continue;
    }
    const localText = region.conflict.a.join('');
    const remoteText = region.conflict.b.join('');
    if (preferOnConflict === undefined) {
      if (
        acceptIdenticalChanges &&
        localText !== '' &&
        localText === remoteText
      ) {
        parts.push(localText);
        continue;
      }
      return { kind: 'conflict', work };
    }
    // With false conflicts kept, a region both sides changed identically is
    // still reported as a conflict; taking the preferred side displaces
    // nothing there, so it is not listed.
    if (localText !== remoteText) {
      conflicts.push({
        base: region.conflict.o.join(''),
        local: localText,
        remote: remoteText,
      });
    }
    parts.push(localText);
  }
  const text = parts.join('');
  return conflicts.length > 0
    ? { kind: 'clean', text, work, conflicts }
    : { kind: 'clean', text, work };
}
