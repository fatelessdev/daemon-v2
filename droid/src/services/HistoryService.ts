import fs from 'fs';
import path from 'path';

import { logException } from '@factory/logging';
import {
  getFactoryHome,
  getFactoryHomeOperationalPath,
} from '@factory/runtime/cli/home';
import { getFactoryDirName } from '@factory/utils/environment';

import type { HistoryEntry } from '@/services/types';
import {
  setSecureDirectoryPermissionsSync,
  setSecureFilePermissions,
} from '@/utils/filePermissions';

const HISTORY_FILE_NAME = 'history.json';

function getHistoryPath(): string {
  return getFactoryHomeOperationalPath('state', HISTORY_FILE_NAME);
}

/**
 * History used to live at the Factory-dir root, which the whole-process
 * sandbox keeps read-only. Moves an existing root file into the state dir
 * once. The whole-process supervisor runs this before sealing so the child
 * finds the moved file and never attempts the rename itself.
 */
export function adoptRootHistoryFile(): void {
  const historyPath = getHistoryPath();
  const rootHistoryPath = path.join(
    getFactoryHome(),
    getFactoryDirName(),
    HISTORY_FILE_NAME
  );
  if (fs.existsSync(historyPath) || !fs.existsSync(rootHistoryPath)) {
    return;
  }
  try {
    const stateDir = path.dirname(historyPath);
    fs.mkdirSync(stateDir, { recursive: true });
    setSecureDirectoryPermissionsSync(stateDir);
    fs.renameSync(rootHistoryPath, historyPath);
  } catch (error) {
    logException(error, 'Failed to move command history into the state dir');
  }
}

/**
 * HistoryService manages command history for the Factory CLI.
 *
 * This service handles:
 * - Persisting command history to disk
 * - Loading history on startup
 * - Managing history size (rotation)
 * - Providing navigation through history
 */
export class HistoryService {
  private history: HistoryEntry[] = [];

  private readonly historyPath: string;

  private readonly maxHistorySize = 1000;

  private currentPosition = -1;

  private tempInput: string | null = null;

  constructor() {
    this.historyPath = getHistoryPath();
    adoptRootHistoryFile();
    this.loadHistory();
  }

  private loadHistory(): void {
    try {
      if (fs.existsSync(this.historyPath)) {
        const data = fs.readFileSync(this.historyPath, 'utf-8');
        const parsed = JSON.parse(data) as Array<{
          command: string;
          timestamp: string;
          type: HistoryEntry['type'];
        }>;
        // Convert timestamp strings back to Date objects
        this.history = parsed.map((entry) => ({
          ...entry,
          timestamp: new Date(entry.timestamp),
        }));
      }
    } catch (error) {
      logException(error, 'Failed to load command history');
      this.history = [];
    }
  }

  private async saveHistory(): Promise<void> {
    try {
      await fs.promises.mkdir(path.dirname(this.historyPath), {
        recursive: true,
      });
      await fs.promises.writeFile(
        this.historyPath,
        JSON.stringify(this.history, null, 2)
      );
      await setSecureFilePermissions(this.historyPath);
    } catch (error) {
      logException(error, 'Failed to save command history');
    }
  }

  /**
   * Adds a command to the history.
   * Automatically manages history size and persists to disk.
   */
  public addCommand(
    command: string,
    type: HistoryEntry['type'] = 'message',
    mode: HistoryEntry['mode'] = 'chat'
  ): void {
    // Don't add empty commands or duplicates of the last command
    if (!command.trim()) return;

    // Check if this is a duplicate of the last entry
    if (this.history.length > 0) {
      const lastEntry = this.history[this.history.length - 1];
      if (lastEntry.command === command) {
        // Update timestamp of existing entry and move to end
        lastEntry.timestamp = new Date();
        void this.saveHistory();
        return;
      }
    }

    const entry: HistoryEntry = {
      command,
      timestamp: new Date(),
      type,
      mode,
    };

    this.history.push(entry);

    // Rotate history if it exceeds max size
    if (this.history.length > this.maxHistorySize) {
      this.history = this.history.slice(-this.maxHistorySize);
    }

    void this.saveHistory();
    this.resetPosition();
  }

  /**
   * Resets the navigation position.
   * Called after a command is submitted or when starting fresh navigation.
   */
  public resetPosition(): void {
    this.currentPosition = -1;
    this.tempInput = null;
  }

  /**
   * The draft that navigating past the newest entry restores, or null when
   * history navigation is not in progress.
   */
  public getSavedDraft(): string | null {
    return this.tempInput;
  }

  /**
   * Navigates to the previous command in history.
   * Returns the history entry or null if at the beginning.
   */
  public navigatePrevious(currentInput: string): HistoryEntry | null {
    if (this.history.length === 0) return null;

    // If we're at the start of navigation, save the current input
    if (this.currentPosition === -1) {
      this.tempInput = currentInput;
      this.currentPosition = this.history.length - 1;
      return this.history[this.currentPosition];
    }

    // Navigate to previous item
    if (this.currentPosition > 0) {
      this.currentPosition--;
      return this.history[this.currentPosition];
    }

    // Already at the oldest item
    return null;
  }

  /**
   * Navigates to the next command in history.
   * Returns the history entry, or the original input if at the end.
   */
  public navigateNext(): {
    command: string;
    mode?: HistoryEntry['mode'];
  } | null {
    if (this.history.length === 0 || this.currentPosition === -1) {
      return null;
    }

    // Navigate to next item
    if (this.currentPosition < this.history.length - 1) {
      this.currentPosition++;
      return this.history[this.currentPosition];
    }

    // We're at the end, return to the original input
    const temp = this.tempInput;
    this.resetPosition();
    // Always return the saved draft, even if it's an empty string
    return { command: temp || '' };
  }

  /**
   * Gets the current history for display or debugging.
   */
  public getHistory(): HistoryEntry[] {
    return [...this.history];
  }

  /**
   * Clears all history.
   */
  public clearHistory(): void {
    this.history = [];
    this.resetPosition();
    void this.saveHistory();
  }

  /**
   * Searches history for commands matching a pattern.
   */
  public searchHistory(pattern: string): HistoryEntry[] {
    const lowerPattern = pattern.toLowerCase();
    return this.history.filter((entry) =>
      entry.command.toLowerCase().includes(lowerPattern)
    );
  }
}

let historyServiceInstance: HistoryService | null = null;

/**
 * Gets the singleton HistoryService instance.
 */
export function getHistoryService(): HistoryService {
  if (!historyServiceInstance) {
    historyServiceInstance = new HistoryService();
  }
  return historyServiceInstance;
}
