import { PassThrough } from 'node:stream';

import ansiEscapes from 'ansi-escapes';

import { ANSI } from '@/components/chat/constants';
import { pickRandomPlaceholder } from '@/components/chat/randomPlaceholder';
import {
  renderStartupComposerLines,
  serializeRawStartupShell,
  serializeStyledLines,
} from '@/components/startupShellFrame';
import type { EarlyInputHandoff } from '@/components/types';
import type { EarlyInputShellHandle } from '@/entrypoints/tui/types';
import { getThemeEngine } from '@/theme/ThemeEngine';
import {
  createStartupInput,
  detachEarlyInputShellForProcessHandoff,
  registerEarlyInputHandoffUnregister,
  registerEarlyInputOwner,
  stripTerminalResponses,
} from '@/utils/earlyInput';
import { exitByUser } from '@/utils/exitWithCode';
import {
  registerTerminalProcessHandoffPreparer,
  restoreShellTerminalState,
  writeUpdateRestartNotice,
} from '@/utils/interactiveTerminalState';
import { isWindowsLike } from '@/utils/isWsl';
import { deferStartupWarning } from '@/utils/startupTrace';

const CTRL_C = 0x03;
const STARTUP_INPUT_IDLE_MS = 100;
// A steady typist repaints faster than the idle window; the cap keeps the
// entrypoint's `inputIdle` waiter from being held open indefinitely.
const STARTUP_INPUT_IDLE_CAP_MS = 500;

export async function startEarlyInputShell(options?: {
  queuedChunks?: readonly Buffer[];
  terminalNudgeText?: string;
  tuiDebug?: boolean;
}): Promise<EarlyInputShellHandle> {
  const rollbackChunks = (options?.queuedChunks ?? []).map((chunk) =>
    Buffer.from(chunk)
  );
  const stdin = process.stdin;
  const initialRawMode = stdin.isRaw === true;
  const stdout = process.stdout;
  const windowsLike = isWindowsLike();
  // Rows the shell painted and still owns. They are erased with
  // `ansiEscapes.eraseLines(frameRows)`, one row at a time from the cursor
  // row upward, never with a cursor-up plus `ESC[J`: the shell frame fills
  // the viewport on short terminals, so that erase would run from row 1, and
  // tmux answers an erase-below from row 1 by pushing the whole viewport into
  // scrollback (a duplicate header on every launch).
  let frameRows = 0;
  let composerStartRow = 0;
  let composerRows = 0;
  let rawFrameOwned = false;
  let appRenderVisible = false;
  let appInputClaimed = false;
  let pendingAppRenderCommitted = false;
  let pendingAppRenderHandoff: Readonly<EarlyInputHandoff> | undefined;
  let pendingAppRenderCloseCount: number | undefined;
  let partialAppRender = '';
  let latestCompleteAppRender = '';
  let appRenderCloseCount = 0;
  const handoffListeners = new Set<() => void>();
  let rawRendererStopped = false;
  let resizeListenerRegistered = false;
  let resolveInputIdle!: () => void;
  const inputIdle = new Promise<void>((resolve) => {
    resolveInputIdle = resolve;
  });
  let inputIdleTimer: ReturnType<typeof setTimeout> | undefined;
  let inputIdleDeadline: number | undefined;
  let inputIdleResolved = false;
  let resolveAppFrameVisible!: () => void;
  const appFrameVisible = new Promise<void>((resolve) => {
    resolveAppFrameVisible = resolve;
  });
  let shellDetach: (() => void) | null = null;
  let earlyInputOwnerUnregister: (() => void) | null = null;
  let shellHandoffUnregister: (() => void) | null = null;
  let shellHandoffStateUnregister: (() => void) | null = null;
  let disposePromise: Promise<void> | null = null;
  let bootInputCommitted = false;

  const scheduleInputIdle = (): void => {
    if (inputIdleResolved) return;
    const now = Date.now();
    inputIdleDeadline ??= now + STARTUP_INPUT_IDLE_CAP_MS;
    clearTimeout(inputIdleTimer);
    inputIdleTimer = setTimeout(
      () => {
        inputIdleResolved = true;
        inputIdleTimer = undefined;
        resolveInputIdle();
      },
      Math.max(0, Math.min(STARTUP_INPUT_IDLE_MS, inputIdleDeadline - now))
    );
  };
  const markRenderCommitted = (): void => {
    scheduleInputIdle();
  };
  const paintRawFrame = (handoff: EarlyInputHandoff): void => {
    if (rawRendererStopped) return;
    const next = serializeRawStartupShell({
      handoff,
      width: Math.max(1, stdout.columns ?? 80),
      height: Math.max(1, stdout.rows ?? 36),
      tuiDebug: options?.tuiDebug,
      windowsLike,
    });
    const erase = rawFrameOwned
      ? ansiEscapes.eraseLines(frameRows)
      : `${ANSI.HIDE_CURSOR}\u001b[J`;
    stdout.write(`${erase}${next.output}`);
    frameRows = next.rows;
    composerStartRow = next.composerStartRow;
    composerRows = next.composerRows;
    rawFrameOwned = true;
    markRenderCommitted();
  };
  const paintRawComposerFrame = (handoff: EarlyInputHandoff): void => {
    if (rawRendererStopped) return;
    if (!rawFrameOwned) {
      paintRawFrame(handoff);
      return;
    }
    const lines = renderStartupComposerLines({
      handoff,
      width: Math.max(1, stdout.columns ?? 80),
      windowsLike,
    });
    const footerRows = Math.max(0, frameRows - composerStartRow - composerRows);
    stdout.write(
      `${ansiEscapes.eraseLines(frameRows - composerStartRow)}${serializeStyledLines(
        lines,
        true
      )}${'\n'.repeat(footerRows)}`
    );
    composerRows = lines.length;
    frameRows = composerStartRow + composerRows + footerRows;
    markRenderCommitted();
  };
  const eraseRawFrame = (): void => {
    if (!rawFrameOwned) return;
    stdout.write(ansiEscapes.eraseLines(frameRows));
    rawFrameOwned = false;
    frameRows = 0;
  };
  const startup = createStartupInput(
    {
      draft: '',
      cursor: 0,
      placeholder: pickRandomPlaceholder(),
      terminalNudgeText: options?.terminalNudgeText,
    },
    () => {
      if (rawFrameOwned) paintRawComposerFrame(startup.handoff);
      for (const listener of handoffListeners) listener();
    }
  );
  for (const chunk of rollbackChunks) startup.feed(chunk);
  const appStdout = new PassThrough() as PassThrough & NodeJS.WriteStream;
  Object.defineProperties(appStdout, {
    columns: {
      configurable: true,
      get: () => stdout.columns,
    },
    rows: {
      configurable: true,
      get: () => stdout.rows,
    },
    isTTY: {
      configurable: true,
      get: () => stdout.isTTY,
    },
  });
  const captureCompleteAppRenders = (data: string): void => {
    partialAppRender += data;
    let closeIndex = partialAppRender.indexOf(ANSI.SYNC_OUTPUT_END);
    while (closeIndex >= 0) {
      const renderEnd = closeIndex + ANSI.SYNC_OUTPUT_END.length;
      latestCompleteAppRender = partialAppRender.slice(0, renderEnd);
      partialAppRender = partialAppRender.slice(renderEnd);
      appRenderCloseCount += 1;
      closeIndex = partialAppRender.indexOf(ANSI.SYNC_OUTPUT_END);
    }
  };
  const flushFirstAppFrame = (): boolean | undefined => {
    if (appRenderVisible || latestCompleteAppRender.length === 0) {
      return undefined;
    }
    if (
      !appInputClaimed ||
      pendingAppRenderHandoff !== startup.handoff ||
      pendingAppRenderCloseCount === undefined ||
      appRenderCloseCount <= pendingAppRenderCloseCount
    ) {
      return undefined;
    }
    const output = latestCompleteAppRender
      .replaceAll(ANSI.SYNC_OUTPUT_START, '')
      .replaceAll(ANSI.SYNC_OUTPUT_END, '');
    latestCompleteAppRender = '';
    partialAppRender = '';
    const erase = rawFrameOwned
      ? ansiEscapes.eraseLines(frameRows)
      : '\u001b[J';
    const canContinue = stdout.write(
      `${ANSI.SYNC_OUTPUT_START}${erase}${output}${ANSI.SYNC_OUTPUT_END}`
    );
    rawFrameOwned = false;
    frameRows = 0;
    appRenderVisible = true;
    resolveAppFrameVisible();
    if (pendingAppRenderCommitted) {
      pendingAppRenderCommitted = false;
      pendingAppRenderHandoff = undefined;
      pendingAppRenderCloseCount = undefined;
      markRenderCommitted();
    }
    return canContinue;
  };
  appStdout._write = (chunk, encoding, callback) => {
    const data = Buffer.isBuffer(chunk)
      ? chunk.toString()
      : Buffer.from(chunk, encoding).toString();
    if (rawRendererStopped) {
      callback();
      return;
    }
    if (appRenderVisible) {
      appRenderCloseCount += data.split(ANSI.SYNC_OUTPUT_END).length - 1;
      const canContinue = stdout.write(data);
      if (data.includes(ANSI.SYNC_OUTPUT_END) && pendingAppRenderCommitted) {
        pendingAppRenderCommitted = false;
        pendingAppRenderHandoff = undefined;
        pendingAppRenderCloseCount = undefined;
        markRenderCommitted();
      }
      if (canContinue) callback();
      else stdout.once('drain', callback);
      return;
    }
    captureCompleteAppRenders(data);
    const canContinue = flushFirstAppFrame();
    if (canContinue !== false) callback();
    else stdout.once('drain', callback);
  };
  const onStdoutResize = () => {
    if (!appRenderVisible && !rawRendererStopped) {
      paintRawFrame(startup.handoff);
    }
    appStdout.emit('resize');
  };
  const stopRawRenderer = (): void => {
    if (rawRendererStopped) return;
    rawRendererStopped = true;
    if (resizeListenerRegistered) {
      stdout.off('resize', onStdoutResize);
      resizeListenerRegistered = false;
    }
    partialAppRender = '';
    latestCompleteAppRender = '';
  };
  const commitBootInput = (): void => {
    if (bootInputCommitted) return;
    bootInputCommitted = true;
    rollbackChunks.length = 0;
  };
  const dispose = (rawMode = false): Promise<void> => {
    disposePromise ??= (async () => {
      clearTimeout(inputIdleTimer);
      inputIdleTimer = undefined;
      startup.dispose();
      stopRawRenderer();
      handoffListeners.clear();
      if (!inputIdleResolved) {
        inputIdleResolved = true;
        resolveInputIdle();
      }
      shellHandoffStateUnregister?.();
      shellHandoffStateUnregister = null;
      shellHandoffUnregister?.();
      shellHandoffUnregister = null;
      earlyInputOwnerUnregister?.();
      earlyInputOwnerUnregister = null;
      shellDetach?.();
      shellDetach = null;
      eraseRawFrame();
      getThemeEngine().restoreTheme();
      stdin.pause();
      if (!bootInputCommitted && rollbackChunks.length > 0) {
        const keystrokes = stripTerminalResponses(
          Buffer.concat(rollbackChunks)
        );
        rollbackChunks.length = 0;
        if (keystrokes.length > 0) stdin.unshift(keystrokes);
      }
      await restoreShellTerminalState({
        stdout,
        setRawMode: () => {
          try {
            stdin.setRawMode?.(rawMode);
          } catch (error) {
            deferStartupWarning((warn) =>
              warn(
                '[RawEarlyInputShell] Failed to restore raw mode during disposal',
                { cause: error }
              )
            );
          }
        },
      });
    })();
    return disposePromise;
  };
  const onData = (chunk: Buffer) => {
    if (chunk.includes(CTRL_C)) {
      // A break-glass recovery install can run before the app mounts, and the
      // exit drain must still hold the process through its binary swap.
      void dispose().finally(() => exitByUser(130));
      return;
    }
    if (!bootInputCommitted) rollbackChunks.push(Buffer.from(chunk));
    startup.feed(chunk);
  };

  try {
    paintRawFrame(startup.handoff);
    stdout.on('resize', onStdoutResize);
    resizeListenerRegistered = true;
    if (stdin.isTTY) {
      stdin.setRawMode?.(true);
      stdin.resume();
      stdin.on('data', onData);
      shellDetach = () => {
        stdin.removeListener('data', onData);
      };
      earlyInputOwnerUnregister = registerEarlyInputOwner({
        detach: shellDetach,
        stop: () => {
          shellDetach?.();
          startup.dispose();
        },
        feed: (data) => {
          onData(Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'));
        },
        onClaim: () => {
          appInputClaimed = true;
          pendingAppRenderCommitted = false;
          pendingAppRenderHandoff = undefined;
          pendingAppRenderCloseCount = undefined;
        },
        claimParserTransfer: startup.claim,
        commitBootInput,
      });
    }

    shellHandoffUnregister = registerTerminalProcessHandoffPreparer(
      async () => {
        detachEarlyInputShellForProcessHandoff();
        stopRawRenderer();
        eraseRawFrame();
        getThemeEngine().restoreTheme();
        try {
          stdin.setRawMode?.(false);
        } catch (error) {
          deferStartupWarning((warn) =>
            warn(
              '[RawEarlyInputShell] Failed to disable raw mode during process handoff',
              { cause: error }
            )
          );
        }
        await restoreShellTerminalState({ stdout });
        await writeUpdateRestartNotice();
      }
    );
    shellHandoffStateUnregister = registerEarlyInputHandoffUnregister(
      shellHandoffUnregister
    );
  } catch (error) {
    await dispose(initialRawMode);
    throw error;
  }

  // Keep the raw renderer live while Ink mounts behind this bridge. Erasing
  // or freezing here exposes the cold-import gap to the user. The bridge
  // retains only Ink's latest complete hidden render, then publishes it in one
  // synchronized swap after input is claimed. Raw/Ink composer parity and the
  // shared input notifications keep that diff's starting frame authoritative.
  const prepareForAppRender = (): NodeJS.WriteStream => appStdout;

  return {
    ready: Promise.resolve(),
    inputIdle,
    appFrameVisible,
    handoff: {
      getSnapshot: () => startup.handoff,
      subscribe: (listener) => {
        handoffListeners.add(listener);
        return () => {
          handoffListeners.delete(listener);
        };
      },
    },
    prepareForAppRender,
    markAppRenderCommitted: () => {
      pendingAppRenderCommitted = true;
      pendingAppRenderHandoff = startup.handoff;
      pendingAppRenderCloseCount = appRenderCloseCount;
    },
    commitBootInput,
    dispose,
  };
}
