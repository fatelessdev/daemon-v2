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

import { useApp, useStdin } from 'ink';
import React, {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useCallback,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';

import { logException } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { assertNever } from '@factory/utils/errors';

import { isFocusClick } from '@/components/mouse/utils';
import type { EarlyInputParserTransfer } from '@/components/types';
import { KEYPRESS_LAYER_ORDER } from '@/contexts/constants';
import { KeypressLayer } from '@/contexts/enums';
import {
  getTerminalFocusedAt,
  getTerminalFocusState,
  setTerminalFocusState,
} from '@/contexts/terminalFocusState';
import type {
  KeyArrival,
  KeypressHandler,
  KeypressHandlerResult,
  KeypressContextValue,
  KeypressSubscribeOptions,
} from '@/contexts/types';
import {
  KeyEventKind,
  MouseAction,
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
import { getThemeEngine } from '@/theme/ThemeEngine';
import {
  detachEarlyInputShellListener,
  forwardEarlyInputRead,
} from '@/utils/earlyInput';
import {
  classifyKeyEvent,
  recordInputLatency,
} from '@/utils/inputLatencyMetrics';
import {
  getInputModesOff,
  isMouseHoverReporting,
  isProcessHandoffInProgress,
  restoreInteractiveTerminalState,
  takeKeyboardProtocolOff,
} from '@/utils/interactiveTerminalState';
import { deferStartupBackgroundWorkForInput } from '@/utils/startupLatency';
import { OSC_11_QUERY } from '@/utils/terminalAppearanceDetector/constants';
import { writeProtocolSequence } from '@/utils/terminalCapabilityProbe';
import {
  processTerminalClipboardPacket,
  rejectPendingTerminalClipboardRequests,
} from '@/utils/terminalClipboardProtocol';

const LINE_FEED = 0x0a;
const TERMINAL_SHUTDOWN_QUIET_MS = 30;
const TERMINAL_SHUTDOWN_TIMEOUT_MS = 100;

type EventListener = Parameters<NodeJS.EventEmitter['on']>[1];

class EffectResourceOwner {
  private readonly pending = new Set<NodeJS.Timeout>();

  private cleanups: Array<() => void> = [];

  schedule(callback: () => void, delayMs: number): NodeJS.Timeout {
    const timer = setTimeout(callback, delayMs);
    timer.unref?.();
    this.pending.add(timer);
    return timer;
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

interface KeypressSubscription {
  layer: KeypressLayer;
  renderBetweenEvents: boolean;
  receivesMouse: boolean;
  fresh?: () => boolean;
}

interface QueuedKeyEvent {
  event: KeyEvent;
  arrival: KeyArrival;
  read: number;
}

/** What an event reaching the provider at `receivedAtMs` finds. */
export function readArrival(receivedAtMs: number): KeyArrival {
  const unfocused = !getTerminalFocusState();
  return {
    focusClick: unfocused || isFocusClick(receivedAtMs, getTerminalFocusedAt()),
    unfocused,
    receivedAtMs,
  };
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
interface PromptInput {
  /** Terminal reads counted as they arrive. */
  received: number;
  /** The read whose key is being delivered. */
  delivering: number;
  /**
   * What the user has seen: by the place prompts are answered in, each
   * request shown there since that place's last answer, with the reads
   * received when the first frame that drew it was flushed.
   */
  shown: Map<string | undefined, Map<string, number>>;
  /** Called when an answer empties a place. */
  emptied: Set<() => void>;
}

const PromptInputContext = createContext<PromptInput | undefined>(undefined);

/** The requests shown in `place` since its last answer. */
function shownIn(
  input: PromptInput,
  place: string | undefined
): Map<string, number> {
  let requests = input.shown.get(place);
  if (!requests) {
    requests = new Map();
    input.shown.set(place, requests);
  }
  return requests;
}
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

/**
 * A hover report: one per cell the pointer crosses, so it records no latency
 * and isn't typing.
 */
function isPointerMove(event: KeyEvent): boolean {
  return event.kind === KeyEventKind.Mouse && event.action === MouseAction.Move;
}

/** Whether a subscriber's result owns the event, so no later one sees it. */
export function isKeypressHandled(result: KeypressHandlerResult): boolean {
  return result === true || result === 'handled' || result === 'commit';
}

export function useKeypressProvider(): KeypressContextValue {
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
      deliverPaste: () => {},
      deliverKey: () => {},
      getArrival: () => ({
        focusClick: false,
        unfocused: false,
        receivedAtMs: performance.now(),
      }),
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
  const input = useRef<PromptInput>({
    received: 0,
    delivering: 0,
    shown: new Map(),
    emptied: new Set(),
  }).current;
  const awaitingCommitRef = useRef(false);
  const deliveringArrivalRef = useRef<KeyArrival>({
    focusClick: false,
    unfocused: false,
    receivedAtMs: 0,
  });
  const [commitRequest, requestCommit] = useReducer(
    (count: number) => count + 1,
    0
  );

  const awaitCommit = useCallback(() => {
    if (awaitingCommitRef.current) return;
    awaitingCommitRef.current = true;
    requestCommit();
  }, []);

  // Returns whether the next event waits for this one's commit.
  const broadcastImmediate = useCallback(
    ({ event, arrival, read }: QueuedKeyEvent): boolean => {
      input.delivering = read;
      deliveringArrivalRef.current = arrival;
      // A wheel step is queued by the report it answers, not read from input.
      if (!isPointerMove(event) && !arrival.wheel) {
        recordInputLatency(
          Metric.CLI_TUI_KEYPRESS_QUEUE_LATENCY,
          performance.now() - arrival.receivedAtMs,
          { inputKind: classifyKeyEvent(event) }
        );
      }

      const mouse = event.kind === KeyEventKind.Mouse;
      for (const layer of KEYPRESS_LAYER_ORDER) {
        for (const [handler, subscription] of subscribers) {
          if (
            subscription.layer !== layer ||
            (mouse && !subscription.receivesMouse)
          ) {
            continue;
          }
          if (subscription.fresh?.() === false) {
            return subscription.renderBetweenEvents;
          }

          try {
            const result = handler(event);
            if (result === 'commit') return true;
            if (isKeypressHandled(result)) {
              return subscription.renderBetweenEvents;
            }
          } catch (error) {
            // Swallow subscriber errors to keep input pipeline alive
            logException(error, 'KeypressProvider subscriber error');
          }
        }
      }
      return true;
    },
    [input, subscribers]
  );

  // A subscriber that opts out with `renderBetweenEvents: false` reads live
  // refs, so a burst it consumes is delivered in one turn and React batches
  // it into one commit, unless an event's handler returns `'commit'`. Any
  // other event, consumed or not, ends the turn:
  // most handlers close over their component's latest render, so the next
  // event waits for this one's commit. Input that arrives during a
  // zero-subscriber window stays queued until subscribe() installs a
  // consumer. No drain starts while the provider is disabled, so input in
  // the queue then stays queued until it is enabled again.
  const drainQueue = useCallback((): void => {
    if (!currentEnabledRef.current) return;
    const keypressQueue = keypressQueueRef.current;
    while (
      !awaitingCommitRef.current &&
      keypressQueue.length > 0 &&
      subscribers.size > 0
    ) {
      if (broadcastImmediate(keypressQueue.shift()!)) awaitCommit();
    }
  }, [subscribers, awaitCommit, broadcastImmediate]);

  // Counted as read with the event it answers, so a prompt drawn since that
  // event's read does not take it either.
  const deliverKey = useCallback(
    (event: KeyEvent, { wheel }: Pick<KeyArrival, 'wheel'> = {}) => {
      keypressQueueRef.current.unshift({
        event,
        arrival: {
          focusClick: false,
          unfocused: false,
          receivedAtMs: performance.now(),
          wheel,
        },
        read: input.delivering,
      });
    },
    [input]
  );
  const deliverPaste = useCallback(
    (text: string) => {
      deliverKey({ kind: KeyEventKind.Paste, text, selection: true });
    },
    [deliverKey]
  );

  // The boundary after an event that needs one (every event except those a
  // `renderBetweenEvents: false` subscriber consumes) is a React commit,
  // which no handler can call: `awaitCommit` asks for one and the queue
  // continues only from here. By then React has run every layout and passive
  // effect of a commit holding the updates that event's handlers made
  // synchronously, on this root, at default priority or above, so the next
  // event reaches the subscriptions and closures that commit installed.
  // Passive, because a subscriber that subscribes in useEffect is replaced in
  // the passive flush, after every layout effect of the same commit. The
  // microtask lets React finish the flush first: the effects of components
  // above this provider run after this one, and an update made inside the
  // flush counts towards React's nested-update limit.
  useEffect(() => {
    awaitingCommitRef.current = false;
    queueMicrotask(drainQueue);
  }, [commitRequest, drainQueue]);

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
      const arrival = readArrival(performance.now());
      for (const event of transfer.declined) {
        keypressQueueRef.current.push({ event, arrival, read: 0 });
      }
      // Focus reports decoded under startup ownership reached only the module
      // state; bring the React mirror up to date with it.
      setIsTerminalFocused(getTerminalFocusState());
      // Before the decoder attaches: it can emit an expired prefix at once,
      // and the claiming commit mounts the consumers of these keys.
      awaitCommit();
      attachDecoderRef.current(transfer.decoder);
      if (
        transfer.colorSchemeReported &&
        getThemeEngine().shouldQueryTerminalBackground()
      ) {
        void writeProtocolSequence(OSC_11_QUERY);
      }
    },
    [awaitCommit]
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
        receivesMouse: options.receivesMouse === true,
        fresh: options.fresh,
      });
      // Keypresses held while no subscriber existed (typed across an
      // input-surface remount) wait for the subscribing commit to finish.
      if (keypressQueueRef.current.length > 0) awaitCommit();
    },
    [subscribers, awaitCommit]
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

    const resources = new EffectResourceOwner();
    let isShuttingDown = false;
    let shutdownQuietTimer: NodeJS.Timeout | undefined;
    let driver: TerminalInputDriver | null = null;
    let pasteOpen = false;

    const keypressQueue = keypressQueueRef.current;

    const broadcast = (event: KeyEvent, read: number) => {
      if (isShuttingDown) {
        return;
      }

      if (isActualScrollInputEvent(event)) {
        lastActualScrollInputAt = Date.now();
      }

      keypressQueue.push({
        event,
        arrival: readArrival(performance.now()),
        read,
      });
      drainQueue();
    };

    const applyStep = (step: TerminalInputStep, read: Uint8Array): void => {
      // A single terminal read can span several React commits during delivery.
      const arrived = read.length ? ++input.received : input.received;
      let key = 0;
      let focused = getTerminalFocusState();
      const decoder = decoderRef.current;
      // A held sequence may be an unsolicited report (an appearance change
      // while away, or hover over the unfocused window), not typing.
      let activity =
        read.length > 0 &&
        !step.idle &&
        !decoder?.holdsReport &&
        !(decoder?.mayHoldMouseReport && isMouseHoverReporting());
      for (const output of step.outputs) {
        switch (output.kind) {
          case TerminalInputOutputKind.Key:
            // A key belongs to the read that carried its first byte,
            // however long the decoder held it.
            broadcast(output.event, arrived - step.readsAgo[key]!);
            key += 1;
            // Terminals report hover over an unfocused window too.
            if (!isPointerMove(output.event)) activity = true;
            break;
          case TerminalInputOutputKind.Focus:
            // Each report is a transition against the current state, in byte
            // order: a terminal that echoes CSI I to the focus-reporting
            // enable (Ghostty) must not re-trigger that enable, and a
            // blur+refocus coalesced into one read must end focused.
            if (output.focused === focused) break;
            focused = output.focused;
            updateTerminalFocusState(focused);
            // Modes only: Ink counts raw-mode holds, and this provider already
            // holds one while it reads, so a hold here would never be given
            // back and a suspend would hand the next program a raw tty.
            if (focused) restoreInteractiveTerminalState({});
            break;
          case TerminalInputOutputKind.Clipboard:
            processTerminalClipboardPacket(output.packet);
            break;
          case TerminalInputOutputKind.ColorScheme:
            // The report carries the OS appearance, not the terminal's
            // background (Ghostty sends it even with a fixed theme), so the
            // background reply decides whether the auto theme switches.
            if (getThemeEngine().shouldQueryTerminalBackground()) {
              void writeProtocolSequence(OSC_11_QUERY);
            }
            break;
          case TerminalInputOutputKind.BackgroundColor:
            getThemeEngine().followTerminalAppearance(output.appearance);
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

    const dropDecoder = () => {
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
      resources.dispose();
      stdin.pause();
      setRawMode(false);
      if (keepDecoder) {
        driver?.pause();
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

    // A terminal that refuses these still gets its input released.
    const writeInputModesOff = (sequence: string) =>
      writeProtocolSequence(sequence).catch((error: unknown) => {
        logException(error, 'KeypressProvider could not turn input modes off');
      });

    const startTerminalShutdownQuarantine = async () => {
      isShuttingDown = true;
      if (activeKeypressProviderInstanceId === instanceIdRef.current) {
        setTerminalFocusState(true);
        lastActualScrollInputAt = 0;
      }
      dropDecoder();

      await writeInputModesOff(takeKeyboardProtocolOff() + getInputModesOff());

      await new Promise<void>((resolve) => {
        shutdownQuietTimer = resources.schedule(
          resolve,
          TERMINAL_SHUTDOWN_QUIET_MS
        );
        resources.schedule(resolve, TERMINAL_SHUTDOWN_TIMEOUT_MS);
      });
      finalizeInputCleanup();
    };

    const handleRawData = (data: Buffer | string) => {
      if (isShuttingDown) {
        shutdownQuietTimer?.refresh();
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
    if (decoderRef.current) {
      // Before the decoder resumes: what the previous run left queued, and
      // an expired prefix the decoder emits at once, wait for this commit.
      awaitCommit();
      attachDecoder(decoderRef.current);
    }
    currentEnabledRef.current = true;
    resolveTransitionWaiters(true);

    return () => {
      attachDecoderRef.current = () => {};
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

      // Kitty stays on: a screen suspend pops its flags and the suspend's
      // restore pushes them back.
      void writeInputModesOff(getInputModesOff());
      finalizeInputCleanup({ keepDecoder: true });
    };
  }, [
    stdin,
    setRawMode,
    subscribers,
    updateTerminalFocusState,
    isEnabled,
    awaitCommit,
    drainQueue,
    input,
  ]);

  const contextValue = useMemo(
    () => ({
      subscribe,
      unsubscribe,
      isTerminalFocused,
      setEnabled: setIsEnabled,
      setEnabledAndWait,
      deliverPaste,
      deliverKey,
      getArrival: () => deliveringArrivalRef.current,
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
    [
      subscribe,
      unsubscribe,
      isTerminalFocused,
      setEnabledAndWait,
      deliverPaste,
      deliverKey,
      isEnabled,
    ]
  );
  const earlyInputParserTransferContextValue = useMemo(
    () => ({ adoptEarlyInputParserTransfer }),
    [adoptEarlyInputParserTransfer]
  );

  return (
    <EarlyInputParserTransferContext.Provider
      value={earlyInputParserTransferContextValue}
    >
      <PromptInputContext.Provider value={input}>
        <KeypressContext.Provider value={contextValue}>
          {children}
        </KeypressContext.Provider>
      </PromptInputContext.Provider>
    </EarlyInputParserTransferContext.Provider>
  );
}

/**
 * A keypress context for a subtree that records which of its handlers are
 * text fields, so a pane whose keys come first, such as a transcript taking
 * Ctrl+Home and End, can leave a key to a text field there that has focus,
 * or End to one that holds text. Provide `keypress` around the subtree;
 * both checks are live.
 */
export function useTextFieldWatch(): {
  keypress: KeypressContextValue | undefined;
  textFieldFocused: () => boolean;
  textFieldHoldsText: () => boolean;
} {
  const keypress = useContext(KeypressContext);
  const [fields] = useState(() => new Map<KeypressHandler, () => boolean>());
  const watched = useMemo(
    (): KeypressContextValue | undefined =>
      keypress && {
        ...keypress,
        subscribe: (handler, options) => {
          if (options?.editsText) {
            fields.set(handler, options.holdsText ?? (() => true));
          } else fields.delete(handler);
          keypress.subscribe(handler, options);
        },
        unsubscribe: (handler) => {
          fields.delete(handler);
          keypress.unsubscribe(handler);
        },
      },
    [keypress, fields]
  );
  return {
    keypress: watched,
    textFieldFocused: () => fields.size > 0,
    textFieldHoldsText: () =>
      [...fields.values()].some((holdsText) => holdsText()),
  };
}

/**
 * What the answer to a question, a picker or a queued round calls with the
 * place it is given in; an approval's answer calls nothing. The place forgets
 * every prompt shown there, so the one the answer reveals, and the same one
 * handed back when the answer fails to send, take no input read before a
 * frame shows them. Nothing else makes a place forget.
 */
export function usePromptAnswered(): (place: string | undefined) => void {
  const input = useContext(PromptInputContext);
  return useCallback(
    (place) => {
      if (!input) return;
      input.shown.delete(place);
      for (const notify of input.emptied) notify();
    },
    [input]
  );
}

/**
 * What the user's own opening of a hidden queued form calls, with the place
 * and the requests the form holds. They count as shown before the key that
 * opened it, so what is typed behind that key reaches the form, as it does
 * for a prompt seen and returned to. Everything else is shown by a frame.
 */
export function usePromptOpened(): (
  place: string | undefined,
  requests: readonly string[]
) => void {
  const input = useContext(PromptInputContext);
  return useCallback(
    (place, requests) => {
      if (!input) return;
      const shown = shownIn(input, place);
      for (const request of requests) shown.set(request, input.delivering - 1);
    },
    [input]
  );
}

function isPromptInputFresh(
  input: PromptInput,
  place: string | undefined,
  prompt: string | undefined
) {
  return (
    prompt === undefined ||
    input.delivering > (input.shown.get(place)?.get(prompt) ?? Infinity)
  );
}

/**
 * Whether the input being delivered was read after a frame showed `prompt`
 * in `place`, as `InputAfterDraw` tells the handlers under it; for a host
 * that acts for the prompt from outside it.
 */
export function usePromptInputFresh(): (
  place: string | undefined,
  prompt: string | undefined
) => boolean {
  const input = useContext(PromptInputContext);
  return useCallback(
    (place, prompt) => !input || isPromptInputFresh(input, place, prompt),
    [input]
  );
}

/**
 * Input reaches `children` only from terminal reads that came after the
 * first frame that showed `prompt` was flushed, so a key or press typed at
 * what it replaced stops at their first handler instead of answering it.
 * `place` is the session the prompt is answered in: the one on screen in the
 * main chat, or a Workstream Control tab's. `prompt` names the request the
 * input is for, by its request id, or its tool call's where it has none;
 * unset, as while nothing here can be answered, the input waits for nothing.
 * `alongside` names requests the same frame shows, as a queued form shows
 * each of its rounds, so the user's step to one finds it shown. The provider
 * remembers a showing until `usePromptAnswered` empties its place: a prompt
 * that leaves the screen and comes back, or gets the keys back, was seen.
 * Under another `InputAfterDraw` this one adds nothing: a host that draws a
 * prompt in its own frame says what it shows there.
 */
export function InputAfterDraw({
  place,
  prompt,
  alongside = [],
  children,
}: {
  place: string | undefined;
  prompt: string | undefined;
  alongside?: readonly string[];
  children: React.ReactNode;
}) {
  const keypress = useContext(KeypressContext);
  const input = useContext(PromptInputContext);
  const { waitUntilRenderFlush } = useApp();
  const watch = useCallback(
    (notify: () => void) => {
      input?.emptied.add(notify);
      return () => {
        input?.emptied.delete(notify);
      };
    },
    [input]
  );
  // The place's memory, another one once an answer empties it: a prompt
  // still drawn then is shown anew by its next frame, and a frame flushed
  // late writes to the memory nobody reads.
  const shown = useSyncExternalStore(
    watch,
    () => input && shownIn(input, place)
  );
  // One string, so the effect follows the requests rather than each render.
  const drawn = JSON.stringify(
    prompt === undefined ? alongside : [prompt, ...alongside]
  );
  const nested = keypress?.fresh !== undefined;
  useLayoutEffect(() => {
    if (!input || !shown || nested) return;
    const unseen = (JSON.parse(drawn) as string[]).filter(
      (request) => !shown.has(request)
    );
    if (unseen.length === 0) return;
    let current = true;
    void waitUntilRenderFlush().then(() => {
      if (!current) return;
      for (const request of unseen) shown.set(request, input.received);
    });
    // A frame it left before the flush may never have shown it.
    return () => {
      current = false;
    };
  }, [input, shown, drawn, nested, waitUntilRenderFlush]);
  // What the input is for as of this render, read by the handlers that
  // subscribed under an earlier one and by this commit's effects, which run
  // children first. It holds nothing of what was shown.
  const awaited = useRef({ place, prompt });
  awaited.current = { place, prompt };
  const scoped = useMemo((): KeypressContextValue | undefined => {
    if (!keypress || !input || nested) return keypress;
    const fresh = () =>
      isPromptInputFresh(input, awaited.current.place, awaited.current.prompt);
    return {
      ...keypress,
      fresh,
      subscribe: (handler, options) => {
        keypress.subscribe(handler, { ...options, fresh });
      },
    };
  }, [keypress, input, nested]);
  return (
    <KeypressContext.Provider value={scoped}>
      {children}
    </KeypressContext.Provider>
  );
}
