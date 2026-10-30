/**
 * KeypressProvider: the app's owner of stdin. Every read goes through the
 * one terminal input decoder (`keyboard/terminalInputDecoder.ts`); this
 * provider owns the decoder's lifecycle, dispatches its key events to layered
 * subscribers, mirrors its focus reports, and services its clipboard packets.
 *
 * ## IME (Input Method Editor) Compatibility
 *
 * This provider works correctly when the system IME is active (e.g., Japanese,
 * Chinese, or Korean input). Key behaviors:
 *
 * - **Ctrl+key shortcuts** (Ctrl+C, Ctrl+L, Ctrl+N, Ctrl+O, Ctrl+P, Ctrl+T, Ctrl+X):
 *   These produce ASCII control characters (0x01–0x1A) that are sent by the
 *   terminal emulator BEFORE any IME processing. They always work regardless
 *   of IME state.
 *
 * - **Escape key**: When IME is composing text, the first Esc dismisses the
 *   IME composition window (consumed by IME, not received by the app). The
 *   next Esc is received normally, so repeated-Esc handling still works.
 *
 * - **Shift+Enter**: Produces terminal-specific escape sequences (\\\r\n in
 *   older Droid configs, ESC[13;2u in Kitty protocol, ESC[27;2;13~ in
 *   Ghostty/iTerm2) that bypass IME.
 *
 * - **Tab / Shift+Tab**: Tab (0x09) and Shift+Tab (ESC[Z) bypass IME.
 *
 * - **Pre-edit composition**: Ink does not receive IME composition events.
 *   The terminal handles the IME overlay. Only the final confirmed text is
 *   sent as regular input to this provider.
 */

import { useStdin } from 'ink';
import React, {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useCallback,
  useMemo,
  useState,
} from 'react';

import { logException } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { assertNever } from '@factory/utils/errors';

import { ANSI } from '@/components/chat/constants';
import type { EarlyInputParserTransfer } from '@/components/types';
import { KeypressLayer } from '@/contexts/enums';
import {
  getTerminalFocusState,
  setTerminalFocusState,
} from '@/contexts/terminalFocusState';
import type {
  KeypressHandler,
  KeypressContextValue,
  KeypressSubscribeOptions,
} from '@/contexts/types';
import {
  KeyEventKind,
  NamedKey,
  TerminalInputOutputKind,
} from '@/keyboard/enums';
import {
  createTerminalInputDecoder,
  createTerminalInputDriver,
} from '@/keyboard/terminalInputDecoder';
import type {
  KeyEvent,
  TerminalInputDecoder,
  TerminalInputDriver,
  TerminalInputStep,
} from '@/keyboard/types';
import {
  detachEarlyInputShellListener,
  forwardEarlyInputRead,
} from '@/utils/earlyInput';
import {
  classifyKeyEvent,
  recordInputLatency,
} from '@/utils/inputLatencyMetrics';
import {
  isProcessHandoffInProgress,
  restoreInteractiveTerminalState,
} from '@/utils/interactiveTerminalState';
import { deferStartupBackgroundWorkForInput } from '@/utils/startupLatency';
import { disableKittyProtocol } from '@/utils/terminalCapabilityProbe';
import {
  processTerminalClipboardPacket,
  rejectPendingTerminalClipboardRequests,
} from '@/utils/terminalClipboardProtocol';

const LINE_FEED = 0x0a;
const TERMINAL_SHUTDOWN_QUIET_MS = 30;
const TERMINAL_SHUTDOWN_TIMEOUT_MS = 100;
const KEYPRESS_LAYER_ORDER = [
  KeypressLayer.System,
  KeypressLayer.Overlay,
  KeypressLayer.Navigation,
  KeypressLayer.Input,
  KeypressLayer.AgentControl,
  KeypressLayer.Observer,
] as const;

type EventListener = Parameters<NodeJS.EventEmitter['on']>[1];

class EffectResourceOwner {
  private readonly pending = new Set<NodeJS.Timeout>();

  private cleanups: Array<() => void> = [];

  schedule(callback: () => void, delayMs: number): NodeJS.Timeout {
    const timer = setTimeout(() => {
      this.pending.delete(timer);
      callback();
    }, delayMs);
    timer.unref?.();
    this.pending.add(timer);
    return timer;
  }

  clear(timer: NodeJS.Timeout | null): void {
    if (!timer) return;
    clearTimeout(timer);
    this.pending.delete(timer);
  }

  listen(
    emitter: NodeJS.EventEmitter,
    eventName: string,
    listener: EventListener
  ): void {
    emitter.on(eventName, listener);
    this.cleanups.push(() => emitter.removeListener(eventName, listener));
  }

  dispose(): void {
    for (const cleanup of this.cleanups.reverse()) {
      cleanup();
    }
    this.cleanups = [];
    for (const timer of this.pending) {
      clearTimeout(timer);
    }
    this.pending.clear();
  }
}

async function writeTerminalSequence(sequence: string): Promise<void> {
  if (!process.stdout.isTTY) {
    return;
  }

  await new Promise<void>((resolve) => {
    const timeout = setTimeout(resolve, TERMINAL_SHUTDOWN_QUIET_MS);
    timeout.unref?.();

    process.stdout.write(sequence, () => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

interface KeypressSubscription {
  layer: KeypressLayer;
  renderBetweenEvents: boolean;
}

interface QueuedKeyEvent {
  event: KeyEvent;
  receivedAtMs: number;
}

interface EarlyInputParserTransferContextValue {
  adoptEarlyInputParserTransfer: (transfer: EarlyInputParserTransfer) => void;
}

export const KeypressContext = createContext<KeypressContextValue | undefined>(
  undefined
);
const EarlyInputParserTransferContext = createContext<
  EarlyInputParserTransferContextValue | undefined
>(undefined);
const MISSING_EARLY_INPUT_PARSER_TRANSFER_CONTEXT = {
  adoptEarlyInputParserTransfer: () => {
    throw new MetaError(
      'Cannot adopt an early input parser transfer without KeypressProvider'
    );
  },
} satisfies EarlyInputParserTransferContextValue;

// Module-level state for terminal focus lives in @/contexts/terminalFocusState
// to keep this file (and ink) out of non-TUI import graphs.
let lastActualScrollInputAt = 0;
let keypressProviderShutdownPromise: Promise<void> = Promise.resolve();
let nextKeypressProviderInstanceId = 1;
let activeKeypressProviderInstanceId = 0;

function setKeypressProviderShutdownPromise(promise: Promise<void>): void {
  keypressProviderShutdownPromise = promise.catch((error) => {
    logException(error, 'KeypressProvider shutdown failed');
  });
}

export function waitForKeypressProviderShutdown(): Promise<void> {
  return keypressProviderShutdownPromise;
}

export function getLastActualScrollInputAt(): number {
  return lastActualScrollInputAt;
}

const SCROLL_INPUT_KEYS: ReadonlySet<NamedKey> = new Set([
  NamedKey.UpArrow,
  NamedKey.DownArrow,
  NamedKey.PageUp,
  NamedKey.PageDown,
  NamedKey.Home,
  NamedKey.End,
]);

export function isActualScrollInputEvent(event: KeyEvent): boolean {
  return event.kind === KeyEventKind.Named && SCROLL_INPUT_KEYS.has(event.key);
}

export function useKeypressProvider() {
  const context = useContext(KeypressContext);
  // In NonInteractiveCLI (exec) we render without the full TUI provider tree.
  // Some hooks read keypress state opportunistically; provide a safe no-op context.
  if (!context) {
    return {
      isEnabled: false,
      subscribe: () => {},
      unsubscribe: () => {},
      setEnabled: () => {},
      setEnabledAndWait: async () => {},
      isTerminalFocused: true,
      getExitSpecModeComment: () => undefined,
      setExitSpecModeComment: () => {},
      getMissionProposalComment: () => undefined,
      setMissionProposalComment: () => {},
    } satisfies KeypressContextValue;
  }
  return context;
}

export function useEarlyInputParserTransferAdoption(): EarlyInputParserTransferContextValue {
  return (
    useContext(EarlyInputParserTransferContext) ??
    MISSING_EARLY_INPUT_PARSER_TRANSFER_CONTEXT
  );
}

interface KeypressProviderProps {
  children: React.ReactNode;
  enabled?: boolean;
}

export function KeypressProvider({
  children,
  enabled = true,
}: KeypressProviderProps) {
  const [isEnabled, setIsEnabled] = useState(enabled);
  const { stdin, setRawMode } = useStdin();
  const subscribers = useRef<Map<KeypressHandler, KeypressSubscription>>(
    new Map()
  ).current;
  const [isTerminalFocused, setIsTerminalFocused] = useState(true);
  const isUnmountingRef = useRef(false);
  const instanceIdRef = useRef<number>(nextKeypressProviderInstanceId++);
  const currentEnabledRef = useRef(enabled);
  const transitionWaitersRef = useRef<
    Array<{ targetEnabled: boolean; resolve: () => void }>
  >([]);
  const transitionChainRef = useRef(Promise.resolve());
  const exitSpecModeCommentRef = useRef<string | undefined>(undefined);
  const missionProposalCommentRef = useRef<string | undefined>(undefined);

  // Undrained keypresses survive effect re-runs: the effect re-runs whenever
  // its deps change (stdin context identity, subscriber churn), and keeping
  // the queue inside it discarded whatever was still queued at that instant,
  // a real, observed keystroke drop for anyone typing across an
  // input-surface remount.
  const keypressQueueRef = useRef<QueuedKeyEvent[]>([]);
  const drainScheduledRef = useRef(false);
  const kickDrainRef = useRef<() => void>(() => {});
  const drainOwnerRef = useRef(0);

  // The one decoder this provider instance owns. It outlives the stdin effect
  // (disable/re-enable keeps held bytes and their deadline) and dies with the
  // instance; a remount starts with none.
  const decoderRef = useRef<TerminalInputDecoder | null>(null);
  const skipLineFeedRef = useRef(false);
  const attachDecoderRef = useRef<(decoder: TerminalInputDecoder) => void>(
    () => {}
  );

  const adoptEarlyInputParserTransfer = useCallback(
    (transfer: EarlyInputParserTransfer): void => {
      if (decoderRef.current) {
        throw new MetaError(
          'KeypressProvider already owns a terminal input decoder'
        );
      }
      decoderRef.current = transfer.decoder;
      skipLineFeedRef.current = transfer.skipLineFeed;
      // Latency accounting starts when this provider could first see them.
      const receivedAtMs = performance.now();
      for (const event of transfer.declined) {
        keypressQueueRef.current.push({ event, receivedAtMs });
      }
      // Focus reports decoded under startup ownership reached only the module
      // state; bring the React mirror up to date with it.
      setIsTerminalFocused(getTerminalFocusState());
      attachDecoderRef.current(transfer.decoder);
      kickDrainRef.current();
    },
    []
  );

  // Keep this declared above the stdin layout effect below: React runs layout
  // unmount cleanups in hook declaration order, so this marker flips
  // before the stdin cleanup branches between re-render teardown and real
  // unmount quarantine.
  useLayoutEffect(() => {
    isUnmountingRef.current = false;
    activeKeypressProviderInstanceId = instanceIdRef.current;

    return () => {
      isUnmountingRef.current = true;
    };
  }, []);

  // Helper to update both React state and module-level state
  const updateTerminalFocusState = useCallback((focused: boolean) => {
    setTerminalFocusState(focused);
    setIsTerminalFocused(focused);
  }, []);

  const subscribe = useCallback(
    (handler: KeypressHandler, options: KeypressSubscribeOptions = {}) => {
      subscribers.set(handler, {
        layer: options.layer ?? KeypressLayer.Overlay,
        renderBetweenEvents: options.renderBetweenEvents !== false,
      });
      // Deliver any keypresses held while no subscriber existed (typed
      // across an input-surface remount); the drain is a macrotask, so the
      // subscribing component's commit finishes first.
      kickDrainRef.current();
    },
    [subscribers]
  );

  const unsubscribe = useCallback(
    (handler: KeypressHandler) => {
      subscribers.delete(handler);
    },
    [subscribers]
  );

  const resolveTransitionWaiters = useCallback((targetEnabled: boolean) => {
    const waitersToResolve = transitionWaitersRef.current.filter(
      (waiter) => waiter.targetEnabled === targetEnabled
    );
    transitionWaitersRef.current = transitionWaitersRef.current.filter(
      (waiter) => waiter.targetEnabled !== targetEnabled
    );

    for (const waiter of waitersToResolve) {
      waiter.resolve();
    }
  }, []);

  const waitForEnabledState = useCallback((targetEnabled: boolean) => {
    if (currentEnabledRef.current === targetEnabled) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      transitionWaitersRef.current.push({ targetEnabled, resolve });
    });
  }, []);

  const setEnabledAndWait = useCallback(
    (targetEnabled: boolean): Promise<void> => {
      const transition = transitionChainRef.current.then(async () => {
        if (currentEnabledRef.current === targetEnabled) {
          return;
        }

        const waitForTransition = waitForEnabledState(targetEnabled);
        setIsEnabled(targetEnabled);
        await waitForTransition;
      });

      transitionChainRef.current = transition.catch(() => undefined);
      return transition;
    },
    [waitForEnabledState]
  );

  // Install stdin ownership in the layout phase so App can detach the early
  // listener and this provider can attach the replacement within one
  // uninterrupted commit task.
  // react-doctor-disable-next-line react-doctor/effect-needs-cleanup -- EffectResourceOwner.dispose() owns every listener and timer allocated below.
  useLayoutEffect(() => {
    // Skip broadcasting if provider is disabled
    if (!isEnabled) {
      stdin.pause();
      currentEnabledRef.current = false;
      resolveTransitionWaiters(false);
      return () => {
        if (!isUnmountingRef.current) {
          stdin.resume();
        }
      };
    }

    restoreInteractiveTerminalState({ setRawMode });
    lastActualScrollInputAt = 0;
    const drainOwner = ++drainOwnerRef.current;

    let terminalShutdownQuietTimer: NodeJS.Timeout | null = null;
    let terminalShutdownTimeout: NodeJS.Timeout | null = null;
    const resources = new EffectResourceOwner();
    let isShuttingDown = false;
    let lastShutdownInputAt = 0;
    let driver: TerminalInputDriver | null = null;
    let pasteOpen = false;

    const clearTerminalShutdownTimers = () => {
      if (terminalShutdownQuietTimer) {
        resources.clear(terminalShutdownQuietTimer);
        terminalShutdownQuietTimer = null;
      }
      if (terminalShutdownTimeout) {
        resources.clear(terminalShutdownTimeout);
        terminalShutdownTimeout = null;
      }
    };

    // Returns the subscription that consumed the event, if any.
    const broadcastImmediate = ({
      event,
      receivedAtMs,
    }: QueuedKeyEvent): KeypressSubscription | undefined => {
      if (isShuttingDown) {
        return undefined;
      }

      recordInputLatency(
        Metric.CLI_TUI_KEYPRESS_QUEUE_LATENCY,
        performance.now() - receivedAtMs,
        { inputKind: classifyKeyEvent(event) }
      );

      for (const layer of KEYPRESS_LAYER_ORDER) {
        for (const [handler, subscription] of subscribers) {
          if (subscription.layer !== layer) {
            continue;
          }

          try {
            const result = handler(event);
            if (result === true || result === 'handled') {
              return subscription;
            }
          } catch (error) {
            // Swallow subscriber errors to keep input pipeline alive
            logException(error, 'KeypressProvider subscriber error');
          }
        }
      }
      return undefined;
    };

    // Most handlers close over their component's latest render, so a second
    // event in the same turn would read pre-first-event state. After such a
    // handler consumes an event (or nobody does), the rest of the queue waits
    // for a setTimeout(0), which fires after React's MessageChannel render and
    // gives that keypress its own commit. A subscriber that opts out with
    // `renderBetweenEvents: false` reads live refs instead, so a burst it
    // consumes is delivered in one turn and React batches it into one commit.
    const keypressQueue = keypressQueueRef.current;

    const consumedSameTurnSafe = (
      consumer: KeypressSubscription | undefined
    ): boolean => consumer !== undefined && !consumer.renderBetweenEvents;

    const scheduleDrainQueue = (): void => {
      drainScheduledRef.current = true;
      resources.schedule(() => {
        if (drainOwnerRef.current !== drainOwner) {
          return;
        }
        if (isShuttingDown) {
          keypressQueue.length = 0;
          drainScheduledRef.current = false;
          return;
        }

        while (keypressQueue.length > 0) {
          // Input that arrived during a zero-subscriber window stays queued
          // until subscribe() installs a consumer and kicks the drain.
          if (subscribers.size === 0) {
            break;
          }
          const consumer = broadcastImmediate(keypressQueue.shift()!);
          if (!consumedSameTurnSafe(consumer)) {
            // Let React commit before the next event reaches that handler.
            scheduleDrainQueue();
            return;
          }
        }
        drainScheduledRef.current = false;
      }, 0);
    };

    const broadcast = (event: KeyEvent) => {
      if (isShuttingDown) {
        return;
      }

      const queued: QueuedKeyEvent = { event, receivedAtMs: performance.now() };

      if (isActualScrollInputEvent(event)) {
        lastActualScrollInputAt = Date.now();
      }

      // Preserve input across a zero-subscriber mount gap. Once any subscriber
      // exists, normal dispatch semantics apply even if every handler passes.
      if (subscribers.size === 0) {
        keypressQueue.push(queued);
        return;
      }

      // Anything already queued (declined startup keys included) must be
      // delivered first to keep byte order.
      if (drainScheduledRef.current || keypressQueue.length > 0) {
        keypressQueue.push(queued);
        if (!drainScheduledRef.current) scheduleDrainQueue();
        return;
      }

      const consumer = broadcastImmediate(queued);
      if (!consumedSameTurnSafe(consumer)) {
        // Later events in this turn queue behind React's commit of this one.
        scheduleDrainQueue();
      }
    };

    const applyStep = (step: TerminalInputStep, read: Uint8Array): void => {
      let focused = getTerminalFocusState();
      let activity = read.length > 0 && !step.idle;
      for (const output of step.outputs) {
        switch (output.kind) {
          case TerminalInputOutputKind.Key:
            broadcast(output.event);
            activity = true;
            break;
          case TerminalInputOutputKind.Focus:
            // Each report is a transition against the current state, in byte
            // order: a terminal that echoes CSI I to the focus-reporting
            // enable (Ghostty) must not re-trigger that enable, and a
            // blur+refocus coalesced into one read must end focused.
            if (output.focused === focused) break;
            focused = output.focused;
            updateTerminalFocusState(focused);
            if (focused) restoreInteractiveTerminalState({ setRawMode });
            break;
          case TerminalInputOutputKind.Clipboard:
            processTerminalClipboardPacket(output.packet);
            break;
          default:
            assertNever(output);
        }
      }
      // Typing while marked unfocused means the focus-in was missed; restore
      // it so the soft cursor reappears without a manual click cycle. A paste
      // body is not typing, so a paste already open suppresses the recovery.
      if (!focused && !pasteOpen && activity) updateTerminalFocusState(true);
      pasteOpen = step.pasteOpen;
    };

    const attachDecoder = (
      decoder: TerminalInputDecoder
    ): TerminalInputDriver => {
      decoderRef.current = decoder;
      driver = createTerminalInputDriver(decoder, applyStep);
      driver.resume();
      return driver;
    };
    attachDecoderRef.current = attachDecoder;

    const feed = (bytes: Buffer): void => {
      const active = driver ?? attachDecoder(createTerminalInputDecoder());
      let read = bytes;
      if (skipLineFeedRef.current) {
        if (read[0] === LINE_FEED) read = read.subarray(1);
        skipLineFeedRef.current = false;
      }
      active.feed(read);
    };

    const disableTmuxExtendedKeyMode = (): Promise<void> =>
      process.env.TMUX
        ? writeTerminalSequence(ANSI.DISABLE_XTERM_MODIFY_OTHER_KEYS)
        : Promise.resolve();

    const dropDecoder = () => {
      drainScheduledRef.current = false;
      keypressQueue.length = 0;
      driver?.pause();
      driver = null;
      decoderRef.current = null;
      skipLineFeedRef.current = false;
    };

    const finalizeInputCleanup = ({
      keepDecoder = false,
    }: {
      keepDecoder?: boolean;
    } = {}) => {
      clearTerminalShutdownTimers();
      resources.dispose();
      stdin.pause();
      setRawMode(false);
      if (keepDecoder) {
        driver?.pause();
        drainScheduledRef.current = false;
      } else {
        dropDecoder();
      }
      rejectPendingTerminalClipboardRequests(
        'KeypressProvider unmounted before clipboard response arrived'
      );
      if (activeKeypressProviderInstanceId === instanceIdRef.current) {
        setTerminalFocusState(true);
        lastActualScrollInputAt = 0;
      }
    };

    const waitForTerminalQuietPeriod = () =>
      new Promise<void>((resolve) => {
        const maybeResolve = () => {
          const elapsed = Date.now() - lastShutdownInputAt;
          if (elapsed >= TERMINAL_SHUTDOWN_QUIET_MS) {
            clearTerminalShutdownTimers();
            resolve();
            return;
          }

          terminalShutdownQuietTimer = resources.schedule(
            maybeResolve,
            TERMINAL_SHUTDOWN_QUIET_MS - elapsed
          );
        };

        terminalShutdownQuietTimer = resources.schedule(
          maybeResolve,
          TERMINAL_SHUTDOWN_QUIET_MS
        );

        terminalShutdownTimeout = resources.schedule(() => {
          clearTerminalShutdownTimers();
          resolve();
        }, TERMINAL_SHUTDOWN_TIMEOUT_MS);
      });

    const startTerminalShutdownQuarantine = async () => {
      isShuttingDown = true;
      lastShutdownInputAt = Date.now();
      if (activeKeypressProviderInstanceId === instanceIdRef.current) {
        setTerminalFocusState(true);
        lastActualScrollInputAt = 0;
      }
      dropDecoder();

      await Promise.allSettled([
        disableKittyProtocol({ force: true }),
        disableTmuxExtendedKeyMode(),
        writeTerminalSequence(ANSI.DISABLE_FOCUS_REPORTING),
        writeTerminalSequence(ANSI.DISABLE_BRACKETED_PASTE),
      ]);

      await waitForTerminalQuietPeriod();
      finalizeInputCleanup();
    };

    const handleRawData = (data: Buffer | string) => {
      if (isShuttingDown) {
        lastShutdownInputAt = Date.now();
        return;
      }

      // Startup composer echo: until the app claims the early-input handoff,
      // the shell's decoder is the SINGLE owner of every raw read. The
      // provider is the one byte source guaranteed to keep receiving input
      // while Ink manages stdin's mode, so it routes reads there to keep
      // typing live through the auth-check window, and must NOT also decode
      // them (a second copy either duplicates keystrokes or drains to a
      // non-composer subscriber and vanishes). The claim hands that decoder
      // to this provider and the forwarding ends.
      if (forwardEarlyInputRead(data)) {
        return;
      }

      if (data.length > 0) deferStartupBackgroundWorkForInput();
      feed(Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'));
    };

    // The provider owns the 'data' listener from here on; drop the early
    // shell's raw listener (double-feeding would duplicate keystrokes) and
    // force the stream back into flowing mode: a pause left behind by the
    // startup handoff would otherwise buffer keystrokes invisibly until the
    // next raw-mode toggle.
    detachEarlyInputShellListener();
    resources.listen(stdin, 'data', handleRawData);
    stdin.resume();
    // Events preserved from a previous effect run still need a drain, and
    // subscribe() needs a way to release events held while nobody listened.
    kickDrainRef.current = () => {
      if (drainOwnerRef.current !== drainOwner) {
        return;
      }
      if (keypressQueue.length > 0 && !drainScheduledRef.current) {
        scheduleDrainQueue();
      }
    };
    if (decoderRef.current) attachDecoder(decoderRef.current);
    kickDrainRef.current();
    currentEnabledRef.current = true;
    resolveTransitionWaiters(true);

    return () => {
      attachDecoderRef.current = () => {};
      if (drainOwnerRef.current === drainOwner) {
        drainOwnerRef.current += 1;
      }
      if (isUnmountingRef.current) {
        if (isProcessHandoffInProgress()) {
          // The replacement TUI is the next stdin consumer. Bypass the normal
          // quiet-period quarantine so the parked parent releases input
          // immediately; the handoff preparer owns terminal-mode restoration.
          isShuttingDown = true;
          finalizeInputCleanup();
          return;
        }
        setKeypressProviderShutdownPromise(startTerminalShutdownQuarantine());
        return;
      }

      void Promise.allSettled([
        disableKittyProtocol(),
        disableTmuxExtendedKeyMode(),
        writeTerminalSequence(ANSI.DISABLE_FOCUS_REPORTING),
        writeTerminalSequence(ANSI.DISABLE_BRACKETED_PASTE),
      ]);
      finalizeInputCleanup({ keepDecoder: true });
    };
  }, [stdin, setRawMode, subscribers, updateTerminalFocusState, isEnabled]);

  const contextValue = useMemo(
    () => ({
      subscribe,
      unsubscribe,
      isTerminalFocused,
      setEnabled: setIsEnabled,
      setEnabledAndWait,
      isEnabled,
      setExitSpecModeComment: (comment: string | undefined) => {
        exitSpecModeCommentRef.current = comment;
      },
      getExitSpecModeComment: () => exitSpecModeCommentRef.current,
      setMissionProposalComment: (comment: string | undefined) => {
        missionProposalCommentRef.current = comment;
      },
      getMissionProposalComment: () => missionProposalCommentRef.current,
    }),
    [subscribe, unsubscribe, isTerminalFocused, setEnabledAndWait, isEnabled]
  );
  const earlyInputParserTransferContextValue = useMemo(
    () => ({ adoptEarlyInputParserTransfer }),
    [adoptEarlyInputParserTransfer]
  );

  return (
    <EarlyInputParserTransferContext.Provider
      value={earlyInputParserTransferContextValue}
    >
      <KeypressContext.Provider value={contextValue}>
        {children}
      </KeypressContext.Provider>
    </EarlyInputParserTransferContext.Provider>
  );
}
