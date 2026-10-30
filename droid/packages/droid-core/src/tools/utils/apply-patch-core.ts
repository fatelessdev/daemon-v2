import { MetaError } from '@factory/logging/errors';

import {
  PATCH_END_MARKER,
  UPDATE_FILE_MARKER,
  END_OF_FILE_MARKER,
  LINE_ADDITION_PREFIX,
  LINE_DELETION_PREFIX,
  CONTEXT_LINE_PREFIX,
  PATCH_START_MARKER,
  ADD_FILE_MARKER,
  DELETE_FILE_MARKER,
  MOVE_TO_MARKER,
} from './constants';
import { FileOperation } from './enums';
import { PatchApplicationError } from './errors';
import { FileAction, ChangeChunk, FileCommit, ParsedPatch } from './types';

/**
 * Where a hunk's context lines landed in the file. `lineIndices[i]` is the file
 * line matched by context line `i`, or `undefined` when fuzzy matching accepted
 * it as an unmatched wildcard.
 */
interface ContextMatch {
  found: true;
  start: number;
  lineIndices: Array<number | undefined>;
  fuzz: number;
}

type ContextSearch =
  | ContextMatch
  | { found: false; failedLine: string | undefined };

// Lines that end an update section: parseFileUpdateAction stops on or
// consumes each, so parseNextChangeSection must break on exactly these or the
// parser never advances.
const UPDATE_SECTION_TERMINATORS = [
  PATCH_END_MARKER,
  UPDATE_FILE_MARKER,
  ADD_FILE_MARKER,
  DELETE_FILE_MARKER,
  END_OF_FILE_MARKER,
];

/**
 * The nearest matched context line walking from context index `from` in
 * `step` direction, with the number of wildcard context lines passed on the
 * way. Each wildcard stands for at most one file line.
 */
function nearestMatchedContext(
  lineIndices: Array<number | undefined>,
  from: number,
  step: 1 | -1
): { fileIndex: number; wildcards: number } | undefined {
  let wildcards = 0;
  for (
    let index = from;
    index >= 0 && index < lineIndices.length;
    index += step
  ) {
    const fileIndex = lineIndices[index];
    if (fileIndex !== undefined) return { fileIndex, wildcards };
    wildcards += 1;
  }
  return undefined;
}

function withFuzz(search: ContextSearch, baseFuzz: number): ContextSearch {
  return search.found ? { ...search, fuzz: baseFuzz + search.fuzz } : search;
}

function contiguousMatch(
  start: number,
  length: number,
  fuzz: number
): ContextMatch {
  return {
    found: true,
    start,
    lineIndices: Array.from({ length }, (_, i) => start + i),
    fuzz,
  };
}

/**
 * First index at or after `from` where `pattern` occurs as consecutive
 * `canonical(fileLine)` values. Knuth-Morris-Pratt never revisits a file
 * line, so each line is canonicalized once and the leftmost occurrence wins,
 * as in a window-by-window scan.
 */
function findContiguousLines(
  fileLines: Array<string>,
  pattern: Array<string>,
  from: number,
  canonical: (line: string) => string
): number | undefined {
  const fallback = new Array<number>(pattern.length).fill(0);
  for (let i = 1, j = 0; i < pattern.length; i++) {
    while (j > 0 && pattern[i] !== pattern[j]) j = fallback[j - 1]!;
    if (pattern[i] === pattern[j]) j += 1;
    fallback[i] = j;
  }
  for (let i = from, j = 0; i < fileLines.length; i++) {
    const line = canonical(fileLines[i]!);
    while (j > 0 && line !== pattern[j]) j = fallback[j - 1]!;
    if (line === pattern[j]) j += 1;
    if (j === pattern.length) return i - j + 1;
  }
  return undefined;
}

/**
 * Parser class responsible for converting patch text into structured patch data
 */
class PatchTextParser {
  private readonly originalFileContents: Record<string, string>;

  private readonly patchLines: Array<string>;

  currentLineIndex = 0;

  parsedPatch: ParsedPatch = { actions: {} };

  fuzzyMatchScore = 0;

  constructor(
    originalFiles: Record<string, string>,
    patchLines: Array<string>
  ) {
    this.originalFileContents = originalFiles;
    this.patchLines = patchLines;
  }

  /**
   * Checks if parsing is complete or if we've encountered a stopping condition
   */
  private isParsingComplete(stopMarkers?: Array<string>): boolean {
    if (this.currentLineIndex >= this.patchLines.length) {
      return true;
    }

    if (stopMarkers) {
      const currentLine = this.patchLines[this.currentLineIndex]!;
      return stopMarkers.some((marker) =>
        currentLine.startsWith(marker.trim())
      );
    }

    return false;
  }

  /**
   * Checks if the current line starts with any of the given prefixes
   */
  private currentLineStartsWith(prefixes: string | Array<string>): boolean {
    const prefixArray = Array.isArray(prefixes) ? prefixes : [prefixes];
    const currentLine = this.patchLines[this.currentLineIndex]!;
    return prefixArray.some((prefix) => currentLine.startsWith(prefix));
  }

  /**
   * Reads a line with the specified prefix and advances the parser index
   */
  private readLineWithPrefix(
    expectedPrefix = '',
    includePrefix = false
  ): string {
    if (this.currentLineIndex >= this.patchLines.length) {
      throw new PatchApplicationError('Parser index exceeds patch length', {
        index: this.currentLineIndex,
        length: this.patchLines.length,
      });
    }

    const currentLine = this.patchLines[this.currentLineIndex]!;
    if (currentLine.startsWith(expectedPrefix)) {
      const extractedText = includePrefix
        ? currentLine
        : currentLine.slice(expectedPrefix.length);
      this.currentLineIndex += 1;
      return extractedText ?? '';
    }

    return '';
  }

  /**
   * Main parsing method that processes the patch text
   */
  public parsePatch(): void {
    while (!this.isParsingComplete([PATCH_END_MARKER])) {
      let filePath = this.readLineWithPrefix(UPDATE_FILE_MARKER);

      if (filePath) {
        this.validateFilePathForProcessing({ filePath });

        const moveTo = this.readLineWithPrefix(MOVE_TO_MARKER).trim();

        const originalFileContent = this.originalFileContents[filePath];
        const fileAction = this.parseFileUpdateAction(
          originalFileContent ?? ''
        );

        this.parsedPatch.actions[filePath] = moveTo
          ? { ...fileAction, moveTo }
          : fileAction;
        continue;
      }

      filePath = this.readLineWithPrefix(ADD_FILE_MARKER);

      if (filePath) {
        this.validateFilePathForProcessing({ filePath, isAddAction: true });

        const fileAction = this.parseFileAddAction();

        this.parsedPatch.actions[filePath] = fileAction;
        continue;
      }

      filePath = this.readLineWithPrefix(DELETE_FILE_MARKER);

      if (filePath) {
        this.validateFilePathForProcessing({ filePath });

        this.parsedPatch.actions[filePath] = {
          type: FileOperation.Delete,
          chunks: [],
        };
        continue;
      }

      throw new PatchApplicationError('Unexpected line encountered', {
        line: this.patchLines[this.currentLineIndex],
      });
    }

    this.validatePatchEnd();
  }

  /**
   * Validates that a file path can be processed
   */
  private validateFilePathForProcessing({
    filePath,
    isAddAction = false,
  }: {
    filePath: string;
    isAddAction?: boolean;
  }): void {
    if (this.parsedPatch.actions[filePath]) {
      throw new PatchApplicationError('Duplicate file path in patch', {
        path: filePath,
      });
    }

    if (!isAddAction && !(filePath in this.originalFileContents)) {
      throw new PatchApplicationError('File not found in original files', {
        path: filePath,
      });
    }
  }

  /**
   * Validates that the patch ends correctly
   */
  private validatePatchEnd(): void {
    if (!this.currentLineStartsWith(PATCH_END_MARKER.trim())) {
      throw new PatchApplicationError('Patch missing end marker');
    }
    this.currentLineIndex += 1;
  }

  /**
   * Parses the add action for a new file
   */
  private parseFileAddAction(): FileAction {
    const lines: Array<string> = [];

    while (
      !this.isParsingComplete([
        PATCH_END_MARKER,
        UPDATE_FILE_MARKER,
        DELETE_FILE_MARKER,
        ADD_FILE_MARKER,
      ])
    ) {
      if (this.currentLineIndex >= this.patchLines.length) {
        throw new PatchApplicationError('Parser index exceeds patch length', {
          index: this.currentLineIndex,
          length: this.patchLines.length,
        });
      }

      const line = this.patchLines[this.currentLineIndex]!;

      if (!line.startsWith(LINE_ADDITION_PREFIX)) {
        throw new PatchApplicationError(
          `Invalid Add File line (missing '+'):`,
          { line }
        );
      }

      lines.push(line.slice(1)); // Strip leading '+'
      this.currentLineIndex += 1;
    }

    return {
      type: FileOperation.Create,
      chunks: [
        { originalLineIndex: 0, linesToDelete: [], linesToInsert: lines },
      ],
    };
  }

  /**
   * Parses the update action for a specific file
   */
  private parseFileUpdateAction(fileContent: string): FileAction {
    const action: FileAction = {
      type: FileOperation.Update,
      chunks: [],
    };

    const fileLines = fileContent.split('\n');
    let currentFileLineIndex = 0;

    while (!this.isParsingComplete(UPDATE_SECTION_TERMINATORS)) {
      const contextDefinition = this.readLineWithPrefix('@@ ');
      let sectionMarker = '';

      // Handle special case where @@ appears alone
      if (
        !contextDefinition &&
        this.patchLines[this.currentLineIndex] === '@@'
      ) {
        sectionMarker = this.patchLines[this.currentLineIndex]!;
        this.currentLineIndex += 1;
      }

      // Validate that we have a valid section start
      if (!(contextDefinition || sectionMarker || currentFileLineIndex === 0)) {
        throw new PatchApplicationError('Invalid section start', {
          line: this.patchLines[this.currentLineIndex],
        });
      }

      // Find the context line in the file if specified
      if (contextDefinition.trim()) {
        currentFileLineIndex = this.findContextLineInFile(
          fileLines,
          contextDefinition,
          currentFileLineIndex
        );
      }

      // Parse the next section of changes
      const [contextLines, changeChunks, nextIndex, isEndOfFile] =
        PatchTextParser.parseNextChangeSection(
          this.patchLines,
          this.currentLineIndex
        );

      // Find where these changes should be applied
      const match = PatchTextParser.findContextInFile(
        fileLines,
        contextLines,
        changeChunks,
        currentFileLineIndex,
        isEndOfFile
      );

      if (!match.found) {
        const contextText = contextLines.join('\n');
        const errorMessage = isEndOfFile
          ? 'Invalid end-of-file context'
          : 'Invalid context';

        // Include information about which specific line failed if available
        const errorDetails: Record<string, unknown> = {
          index: currentFileLineIndex,
          line: contextText,
        };

        if (match.failedLine !== undefined) {
          errorDetails.failedLine = match.failedLine;
          errorDetails.message = `Could not find context line: "${match.failedLine}"`;
        }

        throw new PatchApplicationError(errorMessage, errorDetails);
      }

      this.fuzzyMatchScore += match.fuzz;

      for (const chunk of changeChunks) {
        const originalLineIndex = PatchTextParser.placeChunk(chunk, match);
        if (originalLineIndex === undefined) {
          throw PatchTextParser.unplaceableChunkError(chunk);
        }
        action.chunks.push({ ...chunk, originalLineIndex });
      }

      const lastMatchedLine = match.lineIndices.findLast(
        (index) => index !== undefined
      );
      currentFileLineIndex =
        lastMatchedLine === undefined ? match.start : lastMatchedLine + 1;
      this.currentLineIndex = nextIndex;
    }

    return action;
  }

  /**
   * Maps a chunk's context-relative position to a file line through the
   * matched context, or undefined when the match cannot vouch for one.
   *
   * A chunk is positioned by the nearest matched context line before it, else
   * the one after it. File lines between that anchor and the chunk must be
   * accounted for by the wildcard context lines in between, so a fuzzy match
   * that skipped file lines to reach a deleted line (possibly a duplicate
   * elsewhere) cannot edit it. Deleted lines must also have matched
   * consecutive file lines. When wildcards before an insertion leave its
   * position open, the matched context after it must settle it.
   */
  private static placeChunk(
    chunk: ChangeChunk,
    match: ContextMatch
  ): number | undefined {
    const { lineIndices } = match;
    const relativeIndex = chunk.originalLineIndex;
    const deleteCount = chunk.linesToDelete.length;
    const before = nearestMatchedContext(lineIndices, relativeIndex - 1, -1);
    const after = nearestMatchedContext(
      lineIndices,
      relativeIndex + deleteCount,
      1
    );

    if (deleteCount === 0) {
      if (before === undefined) {
        if (after === undefined) return match.start;
        // Above the first file line, wildcards cannot stand for file lines.
        return after.wildcards === 0 || after.fileIndex === 0
          ? after.fileIndex
          : undefined;
      }
      const earliest = before.fileIndex + 1;
      const latest = earliest + before.wildcards;
      if (earliest === latest) return earliest;
      if (after === undefined) return undefined;
      const low = Math.max(earliest, after.fileIndex - after.wildcards);
      const high = Math.min(latest, after.fileIndex);
      return low === high ? low : undefined;
    }

    const first = lineIndices[relativeIndex];
    if (
      first === undefined ||
      !chunk.linesToDelete.every(
        (_, offset) => lineIndices[relativeIndex + offset] === first + offset
      )
    ) {
      return undefined;
    }
    if (before !== undefined) {
      return first - (before.fileIndex + 1) <= before.wildcards
        ? first
        : undefined;
    }
    if (after !== undefined) {
      return after.fileIndex - (first + deleteCount) <= after.wildcards
        ? first
        : undefined;
    }
    return first;
  }

  private static unplaceableChunkError(
    chunk: ChangeChunk
  ): PatchApplicationError {
    if (chunk.linesToDelete.length > 0) {
      const lines = chunk.linesToDelete.join('\n');
      return new PatchApplicationError(
        'Lines to delete do not match the file',
        {
          line: lines,
          message: `Could not find lines to delete: "${lines}"`,
        }
      );
    }
    const lines = chunk.linesToInsert.join('\n');
    return new PatchApplicationError(
      'Context around inserted lines does not match the file',
      {
        line: lines,
        message: `Could not find the context lines next to the inserted lines: "${lines}"`,
      }
    );
  }

  private static placesEveryChunk(
    search: ContextSearch,
    chunks: Array<ChangeChunk>
  ): search is ContextMatch {
    return (
      search.found &&
      chunks.every(
        (chunk) => PatchTextParser.placeChunk(chunk, search) !== undefined
      )
    );
  }

  /**
   * Finds a context line in the file using fuzzy matching
   */
  private findContextLineInFile(
    fileLines: Array<string>,
    contextLine: string,
    startIndex: number
  ): number {
    let contextFound = false;

    // Try exact match first
    if (
      !fileLines
        .slice(0, startIndex)
        .some(
          (line) =>
            PatchTextParser.normalizeTextForComparison(line) ===
            PatchTextParser.normalizeTextForComparison(contextLine)
        )
    ) {
      for (let i = startIndex; i < fileLines.length; i++) {
        if (
          PatchTextParser.normalizeTextForComparison(fileLines[i]!) ===
          PatchTextParser.normalizeTextForComparison(contextLine)
        ) {
          startIndex = i + 1; // eslint-disable-line no-param-reassign
          contextFound = true;
          break;
        }
      }
    }

    // Try fuzzy match if exact match failed
    if (
      !contextFound &&
      !fileLines
        .slice(0, startIndex)
        .some(
          (line) =>
            PatchTextParser.normalizeTextForComparison(line.trim()) ===
            PatchTextParser.normalizeTextForComparison(contextLine.trim())
        )
    ) {
      for (let i = startIndex; i < fileLines.length; i++) {
        if (
          PatchTextParser.normalizeTextForComparison(fileLines[i]!.trim()) ===
          PatchTextParser.normalizeTextForComparison(contextLine.trim())
        ) {
          startIndex = i + 1; // eslint-disable-line no-param-reassign
          this.fuzzyMatchScore += 1;
          break;
        }
      }
    }

    return startIndex;
  }

  /**
   * Normalizes text for comparison by handling Unicode variants
   */
  private static normalizeTextForComparison(text: string): string {
    return text.normalize('NFC').replace(/./gu, (char) => {
      const unicodeEquivalents: Record<string, string> = {
        '-': '-',
        '\u2010': '-',
        '\u2011': '-',
        '\u2012': '-',
        '\u2013': '-',
        '\u2014': '-',
        '\u2212': '-',
        '\u0022': '"',
        '\u201C': '"',
        '\u201D': '"',
        '\u201E': '"',
        '\u00AB': '"',
        '\u00BB': '"',
        '\u0027': "'",
        '\u2018': "'",
        '\u2019': "'",
        '\u201B': "'",
        '\u00A0': ' ',
        '\u202F': ' ',
      };
      return unicodeEquivalents[char] ?? char;
    });
  }

  /**
   * Gets the parsed patch and fuzzy match score
   */
  public getParseResult(): [ParsedPatch, number] {
    return [this.parsedPatch, this.fuzzyMatchScore];
  }

  /**
   * Parses the next section of changes in the patch
   */
  private static parseNextChangeSection(
    patchLines: Array<string>,
    startIndex: number
  ): [Array<string>, Array<ChangeChunk>, number, boolean] {
    let currentIndex = startIndex;
    const contextLines: Array<string> = [];
    let linesToDelete: Array<string> = [];
    let linesToInsert: Array<string> = [];
    const chunks: Array<ChangeChunk> = [];
    let currentMode: 'context' | 'addition' | 'deletion' = 'context';

    while (currentIndex < patchLines.length) {
      const currentLine = patchLines[currentIndex]!;

      if (
        currentLine === '@@' ||
        currentLine.startsWith('@@ ') ||
        UPDATE_SECTION_TERMINATORS.some((terminator) =>
          currentLine.startsWith(terminator.trim())
        )
      ) {
        break;
      }

      if (currentLine.startsWith('***') || currentLine.startsWith('@@')) {
        throw new PatchApplicationError('Invalid line format', {
          line: currentLine,
        });
      }

      currentIndex += 1;
      const previousMode: 'context' | 'addition' | 'deletion' = currentMode;
      let processedLine = currentLine;

      // Determine line type and mode
      if (processedLine[0] === LINE_ADDITION_PREFIX) {
        currentMode = 'addition';
      } else if (processedLine[0] === LINE_DELETION_PREFIX) {
        currentMode = 'deletion';
      } else if (processedLine[0] === CONTEXT_LINE_PREFIX) {
        currentMode = 'context';
      } else {
        // Handle lines missing leading whitespace (model sometimes omits it)
        currentMode = 'context';
        processedLine = CONTEXT_LINE_PREFIX + processedLine;
      }

      // Remove the line prefix
      const lineContent = processedLine.slice(1);

      // Create chunk when transitioning from modifications back to context
      if (currentMode === 'context' && previousMode !== currentMode) {
        if (linesToInsert.length || linesToDelete.length) {
          chunks.push({
            originalLineIndex: contextLines.length - linesToDelete.length,
            linesToDelete,
            linesToInsert,
          });
        }
        linesToDelete = [];
        linesToInsert = [];
      }

      // Process line based on its type
      if (currentMode === 'deletion') {
        linesToDelete.push(lineContent);
        contextLines.push(lineContent);
      } else if (currentMode === 'addition') {
        linesToInsert.push(lineContent);
      } else {
        contextLines.push(lineContent);
      }
    }

    // Create final chunk if there are pending changes
    if (linesToInsert.length || linesToDelete.length) {
      chunks.push({
        originalLineIndex: contextLines.length - linesToDelete.length,
        linesToDelete,
        linesToInsert,
      });
    }

    // Check for end-of-file marker
    const isEndOfFile =
      currentIndex < patchLines.length &&
      patchLines[currentIndex] === END_OF_FILE_MARKER;

    if (isEndOfFile) {
      currentIndex += 1;
    }

    return [contextLines, chunks, currentIndex, isEndOfFile];
  }

  /**
   * Performs an ordered subsequence match that allows gaps between context lines.
   * Allows unmatched context lines as wildcards, but requires >= 75% of lines to match.
   * This handles cases where lines were inserted or some context is imperfect.
   *
   * Each context line records the file line it matched, so callers place
   * chunks through the actual matches rather than assuming the context is
   * contiguous from the first match.
   */
  private static findOrderedSubsequenceMatch(
    fileLines: Array<string>,
    contextLines: Array<string>,
    startPosition: number,
    normalizeFunc: (s: string) => string,
    maxGap = 100, // Safety limit to prevent excessive scanning
    minMatchRatio = 0.75 // Minimum ratio of context lines that must match (inclusive)
  ): ContextSearch {
    const lineIndices: Array<number | undefined> = [];
    let skippedLines = 0;
    let fileIndex = startPosition;

    for (const contextLine of contextLines) {
      const target = normalizeFunc(contextLine);
      const searchEnd = Math.min(fileIndex + maxGap, fileLines.length);
      let matchPosition: number | undefined;
      for (let i = fileIndex; i < searchEnd; i++) {
        if (normalizeFunc(fileLines[i]!) === target) {
          matchPosition = i;
          break;
        }
      }

      // An unmatched line is a wildcard: the next context line searches from
      // the same position.
      if (matchPosition !== undefined) {
        if (lineIndices.some((index) => index !== undefined)) {
          skippedLines += matchPosition - fileIndex;
        }
        fileIndex = matchPosition + 1;
      }
      lineIndices.push(matchPosition);
    }

    const matchedLines = lineIndices.filter((index) => index !== undefined);
    const start = matchedLines[0];
    if (
      start === undefined ||
      matchedLines.length / contextLines.length < minMatchRatio
    ) {
      return {
        found: false,
        failedLine:
          contextLines[lineIndices.indexOf(undefined)] ?? contextLines[0],
      };
    }

    const wildcardPenalty = (contextLines.length - matchedLines.length) * 50;
    return {
      found: true,
      start,
      lineIndices,
      fuzz: skippedLines * 5 + wildcardPenalty,
    };
  }

  /**
   * Finds the context location in the file with fuzzy matching support
   */
  private static findContextInFile(
    fileLines: Array<string>,
    contextLines: Array<string>,
    chunks: Array<ChangeChunk>,
    startPosition: number,
    isEndOfFile: boolean
  ): ContextSearch {
    if (isEndOfFile) {
      // For end-of-file contexts, try matching from the end first
      const fromEnd = PatchTextParser.findExactContextMatch(
        fileLines,
        contextLines,
        chunks,
        Math.max(0, fileLines.length - contextLines.length)
      );

      if (fromEnd.found) {
        return fromEnd;
      }

      // Fallback to normal search with high fuzziness penalty
      const fallback = PatchTextParser.findExactContextMatch(
        fileLines,
        contextLines,
        chunks,
        startPosition
      );
      return withFuzz(fallback, 10000);
    }

    return PatchTextParser.findExactContextMatch(
      fileLines,
      contextLines,
      chunks,
      startPosition
    );
  }

  /**
   * Core context matching algorithm with multiple fuzzy matching passes
   */
  private static findExactContextMatch(
    fileLines: Array<string>,
    contextLines: Array<string>,
    chunks: Array<ChangeChunk>,
    startPosition: number
  ): ContextSearch {
    const contextLength = contextLines.length;
    if (contextLength === 0) {
      return contiguousMatch(startPosition, 0, 0);
    }

    const normalizeText = PatchTextParser.normalizeTextForComparison;

    // Passes 1-3: contiguous match after Unicode normalization, then
    // ignoring trailing, then surrounding whitespace. Normalization never
    // joins across a line break, so comparing line by line is the same test
    // as comparing the newline-joined window.
    const contiguousPasses: Array<[(line: string) => string, number]> = [
      [(line) => normalizeText(line), 0],
      [(line) => normalizeText(line.trimEnd()), 1],
      [(line) => normalizeText(line.trim()), 100],
    ];
    for (const [canonical, fuzz] of contiguousPasses) {
      const start = findContiguousLines(
        fileLines,
        contextLines.map(canonical),
        startPosition,
        canonical
      );
      if (start !== undefined) {
        return contiguousMatch(start, contextLength, fuzz);
      }
    }

    // Passes 4 and 5: ordered subsequence matching with exact, then trimmed,
    // text. A subsequence can leave a chunk's lines unmatched, so the trimmed
    // pass also gets a chance when the exact one matched but cannot place
    // every chunk. An unplaceable match is still returned so the caller
    // reports which chunk failed.
    const subsequence = withFuzz(
      PatchTextParser.findOrderedSubsequenceMatch(
        fileLines,
        contextLines,
        startPosition,
        normalizeText
      ),
      200
    );
    if (PatchTextParser.placesEveryChunk(subsequence, chunks)) {
      return subsequence;
    }

    const trimmed = withFuzz(
      PatchTextParser.findOrderedSubsequenceMatch(
        fileLines,
        contextLines,
        startPosition,
        (s) => normalizeText(s.trim())
      ),
      500
    );
    if (PatchTextParser.placesEveryChunk(trimmed, chunks)) {
      return trimmed;
    }

    if (subsequence.found) return subsequence;
    if (trimmed.found) return trimmed;
    return {
      found: false,
      failedLine: trimmed.failedLine ?? subsequence.failedLine,
    };
  }
}

/**
 * Applies changes to a file based on the parsed patch action
 */
function applyChangesToFile(
  originalFileContent: string,
  fileAction: FileAction,
  filePath: string
): string {
  if (fileAction.type !== FileOperation.Update) {
    throw new MetaError('Unsupported action type', { type: fileAction.type });
  }

  const originalLines = originalFileContent.split('\n');
  // Unchanged runs and insertions are collected whole rather than spread into
  // push(): a spread passes every line as a call argument, which overflows
  // the stack on files with hundreds of thousands of lines.
  const segments: Array<Array<string>> = [];
  let currentOriginalIndex = 0;

  for (const chunk of fileAction.chunks) {
    // Validate chunk position
    if (chunk.originalLineIndex > originalLines.length) {
      throw new PatchApplicationError('chunk position exceeds file length', {
        path: filePath,
        index: chunk.originalLineIndex,
        length: originalLines.length,
      });
    }

    if (currentOriginalIndex > chunk.originalLineIndex) {
      throw new PatchApplicationError('chunks out of order', {
        path: filePath,
        index: chunk.originalLineIndex,
        currentIndex: currentOriginalIndex,
      });
    }

    segments.push(
      originalLines.slice(currentOriginalIndex, chunk.originalLineIndex),
      chunk.linesToInsert
    );
    currentOriginalIndex = chunk.originalLineIndex + chunk.linesToDelete.length;
  }

  segments.push(originalLines.slice(currentOriginalIndex));

  return segments.flat().join('\n');
}

/**
 * Public API Functions
 */

/**
 * Parses patch text and converts it to a structured patch object
 *
 * @param patchText - The patch text to parse
 * @param originalFiles - Map of file paths to their original content
 * @returns Tuple of [parsed patch, fuzzy match score]
 */
export function convertTextToPatch(
  patchText: string,
  originalFiles: Record<string, string>
): [ParsedPatch, number] {
  const patchLines = patchText.trim().split('\n');

  // Validate patch format
  if (
    patchLines.length < 2 ||
    !(patchLines[0] ?? '').startsWith(PATCH_START_MARKER.trim()) ||
    patchLines[patchLines.length - 1] !== PATCH_END_MARKER.trim()
  ) {
    throw new PatchApplicationError(
      'Invalid patch format - missing start or end markers'
    );
  }

  const parser = new PatchTextParser(originalFiles, patchLines);
  parser.currentLineIndex = 1; // Skip the start marker
  parser.parsePatch();

  return parser.getParseResult();
}

/**
 * Applies a parsed patch to the original files and returns the commit
 *
 * @param patch - The parsed patch to apply
 * @param originalFiles - Map of file paths to their original content
 * @returns Commit object containing the file changes
 */
export function applyPatchToFiles(
  patch: ParsedPatch,
  originalFiles: Record<string, string>
): FileCommit {
  const commit: FileCommit = { changes: {} };

  for (const [filePath, fileAction] of Object.entries(patch.actions)) {
    if (fileAction.type === FileOperation.Update) {
      const modifiedContent = applyChangesToFile(
        originalFiles[filePath]!,
        fileAction,
        filePath
      );

      commit.changes[filePath] = {
        type: FileOperation.Update,
        oldContent: originalFiles[filePath],
        newContent: modifiedContent,
        ...(fileAction.moveTo ? { moveTo: fileAction.moveTo } : {}),
      };
    } else if (fileAction.type === FileOperation.Delete) {
      commit.changes[filePath] = {
        type: FileOperation.Delete,
        oldContent: originalFiles[filePath],
        newContent: null,
      };
    }
  }

  return commit;
}
