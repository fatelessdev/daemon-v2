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
import type { ChatFileSearch, FileSuggestion } from '@/components/chat/types';
import { getI18n } from '@/i18n';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import {
  displayWidth as getDisplayWidth,
  padEndByDisplayWidth,
} from '@/utils/displayWidth';
import { truncateMiddle } from '@/utils/truncate';

const getDefaultFileDescription = () =>
  getI18n().t('common:fileSuggestions.file');

const MAX_SEARCH_RESULTS = 100;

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
   * Extract @path syntax from text and return the path part
   */
  static extractPathQuery({
    text,
    cursorPosition,
  }: {
    text: string;
    cursorPosition: number;
  }): {
    pathQuery: string;
    startIndex: number;
    endIndex: number;
  } | null {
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
    };
  }

  async getSuggestions(pathQuery: string): Promise<FileSuggestion[]> {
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
      return ChatFileSuggestions.formatSuggestions(
        files.map((filePath) => this.createFileSuggestion(filePath))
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
    text,
    cursorPosition,
    selectedSuggestion,
  }: {
    text: string;
    cursorPosition: number;
    selectedSuggestion: FileSuggestion;
  }): { newText: string; newCursorPosition: number } {
    const extraction = ChatFileSuggestions.extractPathQuery({
      text,
      cursorPosition,
    });

    if (!extraction) {
      return { newText: text, newCursorPosition: cursorPosition };
    }

    const { startIndex, endIndex } = extraction;
    const beforePath = text.substring(0, startIndex + 1); // Include the @
    const afterPath = text.substring(endIndex);

    // Add trailing space when user selects a suggestion (like Claude Code)
    const newText = `${beforePath}${selectedSuggestion.value} ${afterPath}`;
    const newCursorPosition =
      startIndex + 1 + selectedSuggestion.value.length + 1;

    return { newText, newCursorPosition };
  }

  /**
   * Check if cursor is currently in a @path context
   */
  static isInPathContext({
    text,
    cursorPosition,
  }: {
    text: string;
    cursorPosition: number;
  }): boolean {
    return (
      ChatFileSuggestions.extractPathQuery({ text, cursorPosition }) !== null
    );
  }
}
