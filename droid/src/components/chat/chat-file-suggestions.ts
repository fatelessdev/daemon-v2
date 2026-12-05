/**
 * File suggestion system for chat with @path/to/file syntax
 *
 * The shared daemon-core search operation owns indexing, ranking, filtering,
 * native lifecycle, and ripgrep fallback. This TUI layer only translates the
 * returned paths into renderable and selectable suggestions.
 */

import { resolve } from 'path';

import { searchFiles } from '@factory/daemon-core/file-search';
import { logException } from '@factory/logging';
import {
  findFileMentionEnd,
  findFileMentionStart,
  getFileSuggestionDisplayParts,
} from '@factory/utils/file-suggestions';

import { DEFAULTS } from '@/components/chat/constants';
import type {
  ChatFileSearch,
  FileSuggestion,
  MentionDraft,
  PathQuery,
} from '@/components/chat/types';
import { toDraftRange, toSentIndex } from '@/hooks/composerStore';
import type { SentComposerText } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import {
  displayWidth as getDisplayWidth,
  padEndByDisplayWidth,
} from '@/utils/displayWidth';
import {
  findTaggedFileSpans,
  taggedPathFormatter,
} from '@/utils/extractTaggedFiles';
import { truncateMiddle } from '@/utils/truncate';

const getDefaultFileDescription = () =>
  getI18n().t('common:fileSuggestions.file');

const MAX_SEARCH_RESULTS = 100;

/**
 * How the composer spells a picked path: a draft read for @ tags gets a tag
 * spelling that reads back whole in the draft around it, while one read as
 * typed (a shell command, a built-in command's arguments) gets the path
 * itself, since tag quotes would become part of it.
 */
const pickedPathSpeller = (
  readsTags: boolean,
  draft: MentionDraft
): ((filePath: string) => string | undefined) =>
  readsTags ? taggedPathFormatter(draft) : (filePath) => filePath;

export class ChatFileSuggestions {
  private readonly workingDirectory: string;

  private readonly search: ChatFileSearch | undefined;

  constructor(workingDirectory?: string, search?: ChatFileSearch) {
    this.workingDirectory = workingDirectory ?? getAgentWorkingDirectory();
    this.search = search;
  }

  private static async resolveRipgrepPath(): Promise<string> {
    const { requireRipgrepPath } = await import('@/utils/grep-utils');
    return requireRipgrepPath();
  }

  private createFileSuggestion(filePath: string): FileSuggestion {
    const isDirectory = filePath.endsWith('/');
    const absolutePath = resolve(this.workingDirectory, filePath);

    return {
      label: filePath,
      value: filePath,
      description: isDirectory
        ? getI18n().t('common:fileSuggestions.directory')
        : getDefaultFileDescription(),
      isDirectory,
      fullPath: absolutePath,
    };
  }

  /**
   * Format suggestions with aligned columns and labels.
   *
   * @param suggestions - Array of FileSuggestion objects to format
   * @returns Formatted suggestions with labels and fileDisplay
   */
  private static formatSuggestions(
    suggestions: FileSuggestion[]
  ): FileSuggestion[] {
    // Calculate dynamic column width based on actual filenames
    const MIN_COLUMN_WIDTH = 15; // Minimum width for very short filenames
    const MAX_COLUMN_WIDTH = 40; // Maximum width to prevent excessive padding
    const PADDING_BUFFER = 2; // Extra padding for visual separation

    // Pre-process to find the optimal column width
    let dynamicColumnWidth = MIN_COLUMN_WIDTH;

    // First pass: determine the longest filename (after potential truncation)
    // Uses display width to account for CJK double-width characters
    for (const suggestion of suggestions) {
      const { filename: displayName } = getFileSuggestionDisplayParts(
        suggestion.value
      );

      // If the filename display width would exceed max, we'll use MAX_COLUMN_WIDTH
      if (getDisplayWidth(displayName) > MAX_COLUMN_WIDTH) {
        dynamicColumnWidth = MAX_COLUMN_WIDTH;
        break; // No need to check further
      }

      // Track the widest actual filename by display width
      dynamicColumnWidth = Math.max(
        dynamicColumnWidth,
        getDisplayWidth(displayName) + PADDING_BUFFER
      );
    }

    // Cap at MAX_COLUMN_WIDTH
    dynamicColumnWidth = Math.min(dynamicColumnWidth, MAX_COLUMN_WIDTH);

    // Update labels to have aligned columns with truncation
    return suggestions.map((suggestion) => {
      const { directory, filename: displayName } =
        getFileSuggestionDisplayParts(suggestion.value);

      // Truncate long filenames to fit within column width
      const truncatedDisplayName = truncateMiddle(
        displayName,
        dynamicColumnWidth
      );

      // Pad the filename to align the directory paths (only if showing path)
      // Uses display-width-aware padding to handle CJK double-width characters
      const paddedFileName =
        directory === ''
          ? truncatedDisplayName
          : padEndByDisplayWidth(truncatedDisplayName, dynamicColumnWidth);

      // If file is in root directory, don't show path.
      const label =
        directory === ''
          ? truncatedDisplayName
          : `${paddedFileName}  ${directory}`;

      // Create structured fileDisplay for robust rendering
      const fileDisplay = {
        filename: paddedFileName,
        path: directory === '' ? undefined : directory,
      };

      return {
        ...suggestion,
        label,
        fileDisplay,
      };
    });
  }

  /**
   * The @ mention around the cursor: the path to search for and the range a
   * pick replaces. In a draft read for @ tags, typing extends a closed quoted
   * tag only just before its closing quote, so that is the one place in it
   * with a query (`closedTag`), and a pick there replaces the whole tag.
   * Anywhere else in it the mention is finished: Enter sends, and nothing is
   * spliced into it.
   */
  private static findPathQuery(
    text: string,
    cursorPosition: number,
    readsTags: boolean
  ): Omit<PathQuery, 'draft'> | null {
    const quotedTag = readsTags
      ? findTaggedFileSpans(text).find(
          ({ start, end }) =>
            start < cursorPosition &&
            cursorPosition < end &&
            (text[start + 1] === '"' || text[start + 1] === "'")
        )
      : undefined;
    if (quotedTag) {
      const { start, end } = quotedTag;
      return cursorPosition === end - 1
        ? {
            pathQuery: text.substring(start + 2, end - 1),
            startIndex: start,
            endIndex: end,
            closedTag: true,
          }
        : null;
    }

    const atIndex = findFileMentionStart(text, cursorPosition);

    if (atIndex === -1) {
      return null;
    }

    const pathEndIndex = findFileMentionEnd(text, atIndex);

    // Only consider it a path query if cursor is within the path
    if (cursorPosition > pathEndIndex) {
      return null;
    }

    return {
      pathQuery: text.substring(atIndex + 1, pathEndIndex),
      startIndex: atIndex,
      endIndex: pathEndIndex,
      closedTag: false,
    };
  }

  /**
   * The path query around the cursor in a composer draft, found in the text
   * submission sends, where a quote inside a collapsed paste opens or closes
   * a tag. A pick never rewrites a paste, so a mention that reaches into one
   * has no query.
   */
  static extractPathQuery({
    sent,
    cursorPosition,
    readsTags,
  }: {
    sent: SentComposerText;
    cursorPosition: number;
    readsTags: boolean;
  }): PathQuery | null {
    const sentCursor = toSentIndex(sent, cursorPosition);
    if (sentCursor === undefined) return null;

    const query = ChatFileSuggestions.findPathQuery(
      sent.text,
      sentCursor,
      readsTags
    );
    if (!query) return null;
    const { startIndex, endIndex } = query;
    const shown = toDraftRange(sent, { start: startIndex, end: endIndex });
    return shown &&
      sent.draft.substring(shown.start, shown.end) ===
        sent.text.substring(startIndex, endIndex)
      ? {
          ...query,
          startIndex: shown.start,
          endIndex: shown.end,
          draft: {
            before: sent.text.substring(0, startIndex),
            after: ` ${sent.text.substring(endIndex)}`,
          },
        }
      : null;
  }

  async getSuggestions(
    pathQuery: string,
    readsTags: boolean,
    draft: MentionDraft
  ): Promise<FileSuggestion[]> {
    try {
      const files = this.search
        ? await this.search({
            query: pathQuery,
            maxResults: MAX_SEARCH_RESULTS,
            showHidden: DEFAULTS.SHOW_HIDDEN_FILES,
          })
        : (
            await searchFiles({
              cwd: this.workingDirectory,
              query: pathQuery,
              maxResults: MAX_SEARCH_RESULTS,
              showHidden: DEFAULTS.SHOW_HIDDEN_FILES,
              resolveRipgrepPath: ChatFileSuggestions.resolveRipgrepPath,
            })
          ).files;
      const spell = pickedPathSpeller(readsTags, draft);
      return ChatFileSuggestions.formatSuggestions(
        files
          // Only paths a pick can spell in this draft: any other tag would
          // attach nothing, or a different file.
          .filter((filePath) => spell(filePath) !== undefined)
          .map((filePath) => this.createFileSuggestion(filePath))
      );
    } catch (error) {
      logException(error, 'Error occurred while fetching file suggestions');
      return [];
    }
  }

  /**
   * Complete a file path by replacing the query with the selected suggestion
   */
  static completeFilePath({
    sent,
    cursorPosition,
    selectedSuggestion,
    readsTags,
  }: {
    sent: SentComposerText;
    cursorPosition: number;
    selectedSuggestion: FileSuggestion;
    readsTags: boolean;
  }): { newText: string; newCursorPosition: number } {
    const text = sent.draft;
    const extraction = ChatFileSuggestions.extractPathQuery({
      sent,
      cursorPosition,
      readsTags,
    });

    if (!extraction) {
      return { newText: text, newCursorPosition: cursorPosition };
    }

    // Spelled in place: a quote that reads back whole on its own can still
    // close an earlier unclosed quoted tag, which would attach another file.
    const pickedPath = pickedPathSpeller(
      readsTags,
      extraction.draft
    )(selectedSuggestion.value);
    if (pickedPath === undefined) {
      return { newText: text, newCursorPosition: cursorPosition };
    }

    const newText = `${text.substring(0, extraction.startIndex)}@${pickedPath} ${text.substring(extraction.endIndex)}`;
    const newCursorPosition = extraction.startIndex + 1 + pickedPath.length + 1;

    return { newText, newCursorPosition };
  }
}
