/**
 * Hook for managing bash mode in the chat interface
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { MODEL_RESULT_BUDGET_BYTES } from '@factory/droid-core/tools/utils/constants';
import { boundFile } from '@factory/droid-core/tools/utils/large-output';

import {
  BashCommandResult,
  BashModeState,
  UseBashModeResult,
} from '@/hooks/types';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getSessionService } from '@/services/SessionService';
import { getTerminalService } from '@/services/TerminalService';
import {
  detectInteractiveWaitFromOutput,
  detectPreflightInteractiveCommand,
  formatInteractiveCommandBlockedMessage,
  formatInteractiveWaitMessage,
} from '@/tools/executors/client/shell/non-interactive-command-guard';
import { prepareBashResultForStorage } from '@/utils/bash-formatting';

const BASH_COMMAND_POLL_INTERVAL_MS = 50;
/** Polls read this much of the output's tail for the interactive-wait check. */
const BASH_OUTPUT_TAIL_BYTES = 8 * 1024;
const BASH_CANCELLED_EXIT_CODE = 130;
const BASH_FAILURE_EXIT_CODE = 1;

/**
 * Custom hook for bash mode functionality
 */
export function useBashMode(): UseBashModeResult {
  const [bashMode, setBashMode] = useState<BashModeState>({
    isActive: false,
    isExecuting: false,
  });
  const activeTerminalIdRef = useRef<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const cancelPromiseRef = useRef<Promise<void> | null>(null);
  const mountedRef = useRef(true);

  const updateBashMode = useCallback(
    (updater: BashModeState | ((prev: BashModeState) => BashModeState)) => {
      if (!mountedRef.current) {
        return;
      }
      setBashMode(updater);
    },
    []
  );

  const activateBashMode = useCallback(() => {
    updateBashMode((prev) => ({ ...prev, isActive: true }));
  }, [updateBashMode]);

  const deactivateBashMode = useCallback(() => {
    updateBashMode((prev) => ({ ...prev, isActive: false }));
  }, [updateBashMode]);

  const toggleBashMode = useCallback(() => {
    updateBashMode((prev) => ({ ...prev, isActive: !prev.isActive }));
  }, [updateBashMode]);

  const cancelBashCommand = useCallback(async (): Promise<void> => {
    const terminalId = activeTerminalIdRef.current;
    const controller = abortControllerRef.current;

    if (!terminalId && !controller) {
      return;
    }

    if (cancelPromiseRef.current) {
      await cancelPromiseRef.current;
      return;
    }

    controller?.abort();

    if (!terminalId) {
      return;
    }

    const terminalService = getTerminalService();
    let cancellationPromise: Promise<void> | null = null;
    cancellationPromise = (async () => {
      try {
        await terminalService.kill(terminalId);
        await terminalService.waitForExit(terminalId).catch(() => {});
      } finally {
        if (cancelPromiseRef.current === cancellationPromise) {
          cancelPromiseRef.current = null;
        }
      }
    })();

    cancelPromiseRef.current = cancellationPromise;
    await cancellationPromise;
  }, []);

  useEffect(
    () => () => {
      mountedRef.current = false;
      void cancelBashCommand();
    },
    [cancelBashCommand]
  );

  const executeBashCommand = useCallback(
    async (command: string): Promise<BashCommandResult> => {
      const trimmedCommand = command.trim();
      const interactiveMatch =
        detectPreflightInteractiveCommand(trimmedCommand);
      if (interactiveMatch) {
        return {
          command,
          stdout: '',
          stderr: formatInteractiveCommandBlockedMessage(interactiveMatch),
          exitCode: BASH_FAILURE_EXIT_CODE,
        };
      }

      updateBashMode((prev) => ({ ...prev, isExecuting: true }));

      const terminalService = getTerminalService();
      const abortController = new AbortController();
      abortControllerRef.current = abortController;
      cancelPromiseRef.current = null;

      let terminalId: string | null = null;
      let outputTail = '';
      let exitCode: number | null = null;
      let exitSignal: string | null = null;
      let autoStoppedMessage: string | null = null;
      // The log outlives the terminal when the model's copy of the output was cut.
      let keepOutputFile = false;

      try {
        const cwd =
          getSessionService().getCurrentSessionCwd() ??
          getAgentWorkingDirectory();
        const createdTerminal = await terminalService.create({
          command: trimmedCommand,
          cwd,
          agentSessionId:
            getSessionService().getCurrentSessionId() ?? undefined,
        });
        terminalId = createdTerminal.terminalId;
        activeTerminalIdRef.current = terminalId;

        if (abortController.signal.aborted) {
          await terminalService.kill(terminalId).catch(() => {});
          await terminalService.waitForExit(terminalId).catch(() => {});
          return {
            command,
            stdout: '',
            stderr: 'Command cancelled by user.',
            exitCode: BASH_CANCELLED_EXIT_CODE,
          };
        }

        while (!abortController.signal.aborted) {
          const outputResult = await terminalService.getOutput(terminalId, {
            tailBytes: BASH_OUTPUT_TAIL_BYTES,
          });
          outputTail = outputResult.output;

          if (outputResult.exitStatus) {
            exitCode = outputResult.exitStatus.exitCode ?? null;
            exitSignal = outputResult.exitStatus.signal ?? null;
            break;
          }

          const interactiveWaitMatch =
            detectInteractiveWaitFromOutput(outputTail);
          if (interactiveWaitMatch) {
            autoStoppedMessage =
              formatInteractiveWaitMessage(interactiveWaitMatch);
            await terminalService.kill(terminalId);
            const exitStatus = await terminalService
              .waitForExit(terminalId)
              .catch(() => ({
                exitCode: null,
                signal: 'SIGTERM',
              }));
            exitCode = exitStatus.exitCode ?? null;
            exitSignal = exitStatus.signal ?? null;
            break;
          }

          await new Promise<void>((resolve) => {
            setTimeout(resolve, BASH_COMMAND_POLL_INTERVAL_MS);
          });
        }

        // The result is read by the model, so it takes the Execute result's
        // bound; the whole output stays in the terminal log the notice names.
        const log = await terminalService.getOutputFile(terminalId);
        const bounded = await boundFile(
          log.path,
          MODEL_RESULT_BUDGET_BYTES,
          log.path
        );
        keepOutputFile = bounded.cutBytes > 0;

        if (abortController.signal.aborted) {
          return {
            command,
            stdout: bounded.text,
            stderr: 'Command cancelled by user.',
            exitCode: BASH_CANCELLED_EXIT_CODE,
          };
        }

        return {
          command,
          stdout: bounded.text,
          stderr:
            autoStoppedMessage ??
            (exitSignal ? `Process terminated with signal: ${exitSignal}` : ''),
          exitCode:
            autoStoppedMessage !== null
              ? BASH_FAILURE_EXIT_CODE
              : (exitCode ?? 0),
        };
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : 'Command failed';
        return {
          command,
          stdout: outputTail,
          stderr: errorMessage,
          exitCode: BASH_FAILURE_EXIT_CODE,
        };
      } finally {
        activeTerminalIdRef.current = null;
        abortControllerRef.current = null;
        cancelPromiseRef.current = null;

        if (terminalId) {
          await terminalService
            .release(terminalId, { keepOutputFile })
            .catch(() => {});
        }

        updateBashMode((prev) => ({ ...prev, isExecuting: false }));
      }
    },
    [updateBashMode]
  );

  return {
    bashMode,
    activateBashMode,
    deactivateBashMode,
    toggleBashMode,
    cancelBashCommand,
    executeBashCommand,
  };
}

/**
 * Format bash command result for display
 */
export function formatBashCommandMessage(result: BashCommandResult): string {
  const preparedResult = prepareBashResultForStorage(
    result.command,
    result.stdout || '',
    result.stderr || '',
    result.exitCode || 0,
    {
      truncateCommand: false,
      truncateOutput: false,
    }
  );

  // Return a JSON string that can be parsed by the display component
  return JSON.stringify(preparedResult);
}
