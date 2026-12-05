import { TerminalStatus } from '@factory/droid-sdk-core/protocol/daemon';

import { logInfo } from '../../deps';

import type { TerminalMetadata, TerminalSerializedState } from '../types';
import type { SessionStore } from './SessionStore';
import type { TerminalExit } from './types';

/**
 * One session's terminals: their metadata and restore state, which the store
 * holds, and the write handlers of the ones mounted now.
 */
export class SessionTerminals {
  private readonly store: SessionStore;

  // Terminal registry: maps terminalId → write handler
  // When a terminal is mounted, it registers a handler
  // When unmounted, it unregisters and data gets buffered instead
  private terminalWriteHandlers: Map<string, (data: string) => void> =
    new Map();

  constructor(store: SessionStore) {
    this.store = store;
  }

  /**
   * Set the active terminal ID
   */
  setActiveTerminalId(terminalId: string | null): void {
    this.store.setActiveTerminalId(terminalId);
  }

  /**
   * Get the active terminal ID
   */
  getActiveTerminalId(): string | null {
    return this.store.getActiveTerminalId();
  }

  /**
   * Add a new terminal to the session
   */
  addTerminal(terminal: TerminalMetadata): void {
    this.store.addTerminal(terminal);
  }

  /**
   * Update terminal status
   */
  updateTerminalStatus(terminalId: string, status: TerminalStatus): void {
    this.store.updateTerminal(terminalId, { status });
  }

  /**
   * Mark terminal as exited
   */
  updateTerminalExit({ terminalId, exitCode, signal }: TerminalExit): void {
    this.store.updateTerminal(terminalId, {
      status: TerminalStatus.DISCONNECTED,
      exitCode,
      signal,
    });
  }

  /**
   * Remove a terminal from the session
   */
  removeTerminal(terminalId: string): void {
    this.store.removeTerminal(terminalId);
  }

  /**
   * Get terminal by ID
   */
  getTerminal(terminalId: string): TerminalMetadata | undefined {
    return this.store.getTerminal(terminalId);
  }

  /**
   * Get all terminals
   */
  getTerminals(): Map<string, TerminalMetadata> {
    return this.store.getTerminals();
  }

  /** See {@link SessionStore.isRestoringTerminals}. */
  isRestoringTerminals(): boolean {
    return this.store.isRestoringTerminals();
  }

  setRestoringTerminals(restoring: boolean): void {
    this.store.setRestoringTerminals(restoring);
  }

  /** DATA goes to the mounted terminal's handler, or is buffered while unmounted. */
  writeTerminalData(terminalId: string, data: string): void {
    const handler = this.terminalWriteHandlers.get(terminalId);
    if (handler) {
      handler(data);
    } else {
      this.store.appendTerminalBufferedData(terminalId, data);
    }
  }

  /**
   * Register a mounted terminal's write handler.
   * Also flushes any buffered data that arrived while unmounted.
   */
  registerTerminal(
    terminalId: string,
    writeHandler: (data: string) => void
  ): void {
    this.terminalWriteHandlers.set(terminalId, writeHandler);

    // If there's buffered data from previous unmount, flush it now
    const buffered = this.store.getTerminalBufferedData(terminalId);
    if (buffered) {
      logInfo('[Daemon] Flushing buffered terminal data', {
        terminalId,
      });
      writeHandler(buffered);

      // Clear the buffered data after flushing to prevent duplicate flushes
      // if multiple terminal instances register
      this.store.clearTerminalBufferedData(terminalId);
    }
  }

  /**
   * Unregister when terminal unmounts.
   * Future DATA notifications will be buffered.
   */
  unregisterTerminal(terminalId: string): void {
    this.terminalWriteHandlers.delete(terminalId);
    logInfo('[Daemon] Terminal unregistered', { terminalId });
  }

  /**
   * Store serialized terminal state (called on unmount)
   */
  storeTerminalState(terminalId: string, state: TerminalSerializedState): void {
    this.store.storeTerminalSerializedState(terminalId, state);
    logInfo('[Daemon] Terminal state serialized', {
      terminalId,
    });
  }

  /**
   * Get serialized state for restoration
   */
  getTerminalSerializedState(
    terminalId: string
  ): TerminalSerializedState | undefined {
    return this.store.getTerminalSerializedState(terminalId);
  }

  /**
   * Get buffered data for restoration
   */
  getTerminalBufferedData(terminalId: string): string | undefined {
    return this.store.getTerminalBufferedData(terminalId);
  }

  /**
   * Clear only buffered data (called when daemon state is restored)
   */
  clearTerminalBufferedData(terminalId: string): void {
    this.store.clearTerminalBufferedData(terminalId);
  }

  /**
   * Clear restoration state after terminal is restored
   */
  clearTerminalRestorationState(terminalId: string): void {
    this.store.clearTerminalRestorationState(terminalId);
    logInfo('[Daemon] Terminal restoration state cleared', {
      terminalId,
    });
  }
}
