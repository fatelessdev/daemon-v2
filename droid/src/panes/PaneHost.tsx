import { Box } from 'ink';
import {
  useCallback,
  useMemo,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';

import { getFittedModalBox, Modal } from '@/components/common/Modal';
import { useMenuWheel } from '@/components/mouse/useMenuWheel';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { NamedKey } from '@/keyboard/enums';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { isKey } from '@/keyboard/keyEventMatcher';
import type { KeyPress, KeyboardMatchableChordId } from '@/keyboard/types';
import { DEGRADED_TERMINAL_MIN_ROWS } from '@/panes/constants';
import { PaneCloseReason, PanePriority } from '@/panes/enums';
import { computePaneHeight } from '@/panes/heightBudget';
import { PaneContentReportContext } from '@/panes/PaneContentReportContext';
import { PANE_REGISTRY } from '@/panes/registry';
import type {
  PaneComponentProps,
  PaneHostKeyContext,
  PaneHostProps,
  PaneRequest,
} from '@/panes/types';
import { usePaneContentRows } from '@/panes/usePaneContentRows';
import { isWindowsLike } from '@/utils/isWsl';

/**
 * Surface-opening chords that close/replace an open command pane so the
 * app-level handler can open the chord's surface: Ctrl+O (transcript), Ctrl+T
 * (plan details), Ctrl+R (queue review).
 */
const SURFACE_OPENING_CHORD_IDS = [
  'ctrl-o',
  'ctrl-t',
  'ctrl-r',
] as const satisfies readonly KeyboardMatchableChordId[];

/** On Windows and WSL, Ctrl+Q also opens a surface: Workstream Control. */
const WINDOWS_SURFACE_OPENING_CHORD_IDS = [
  ...SURFACE_OPENING_CHORD_IDS,
  'ctrl-q',
] as const satisfies readonly KeyboardMatchableChordId[];

/**
 * Resolve what `PaneHost` should do for a key event. Pure so the Esc-layering
 * and global-chord policy can be unit-tested without driving a terminal. Esc
 * closes the topmost pane only; with no pane open, `PaneHost` ignores the key
 * (run-interrupt semantics stay owned by the app-level handler).
 *
 * When the active pane `ownsInput` (an interactive picker/manager), Esc routes
 * to the pane so its own cancel handler runs, keeping the run-interrupt handler
 * from ever seeing the key. Process-level chords (copy input, Ctrl+C) pass
 * through; surface-opening chords close a command pane, are blocked over a
 * reserved one, and route to a pane that owns them.
 */
export function resolvePaneHostKeyAction(
  event: KeyPress,
  {
    hasActivePane,
    ownsInput = false,
    isReserved = false,
    ownedChords,
  }: PaneHostKeyContext
):
  | 'ignore'
  | 'close-topmost'
  | 'close-for-surface'
  | 'block-surface'
  | 'passthrough'
  | 'route-to-pane' {
  if (!hasActivePane) {
    return 'ignore';
  }
  if (isKey(event, NamedKey.Escape)) {
    return ownsInput ? 'route-to-pane' : 'close-topmost';
  }
  if (
    matchKeyboardChord(event, 'copy-input') ||
    matchKeyboardChord(event, 'ctrl-c')
  ) {
    return 'passthrough';
  }
  const surfaceChords = isWindowsLike()
    ? WINDOWS_SURFACE_OPENING_CHORD_IDS
    : SURFACE_OPENING_CHORD_IDS;
  const surfaceChord = surfaceChords.find((chordId) =>
    matchKeyboardChord(event, chordId)
  );
  if (surfaceChord === undefined) {
    return 'route-to-pane';
  }
  // A focused pane keeps the chords it explicitly owns (e.g. `/sessions` owns
  // Ctrl+R for rename): the chord routes to the pane instead of closing it.
  if (ownedChords?.has(surfaceChord)) {
    return 'route-to-pane';
  }
  // A command pane yields: it closes and lets the chord's surface open. A
  // reserved (system-initiated) pane is modal, so the chord is blocked.
  return isReserved ? 'block-surface' : 'close-for-surface';
}

/**
 * The single render site in the input-area slot. It renders the active pane
 * from the registry (locking geometry via the one height-budget call and
 * memoizing the pane subtree so streaming re-renders diff to no-ops), otherwise
 * it renders the fallback input area unchanged. It never touches `<Static>`, so
 * opening/closing/replacing a pane is a dynamic-region-only change -- no
 * staticKey bump, no terminal clear, no transcript re-emit (RENDER-009/010/021).
 *
 * Command panes now open and yield over live streams (the M1/M2 migrations).
 * While a pane holds the slot the running-turn status/spinner row -- which
 * otherwise lives in the fallback -- is rendered via `statusRow` directly ABOVE
 * the pane, and the height budget keeps a fixed streaming-tail reserve, so the
 * spinner and the latest streaming tail stay visible above every open pane
 * (§5; RENDER-006/007/008, DISPATCH-008).
 */
export function PaneHost({
  activePane,
  onClosePane,
  fallback,
  statusRow,
  terminalRows,
  width,
  isAgentRunning = false,
  modal = false,
}: PaneHostProps): ReactNode {
  const entry = activePane !== null ? PANE_REGISTRY[activePane.kind] : null;
  const ownsInput = entry?.ownsInput === true;
  const isReserved = entry?.priority === PanePriority.Reserved;
  const ownedChords = entry?.ownedChords;
  const modalEntry = modal ? entry?.modal : undefined;

  useKeypressHandler(
    (event) => {
      const action = resolvePaneHostKeyAction(event, {
        hasActivePane: activePane !== null,
        ownsInput,
        isReserved,
        ownedChords,
      });
      if (action === 'close-topmost') {
        onClosePane(PaneCloseReason.User);
        return true;
      }
      if (action === 'close-for-surface') {
        // Close the command pane but let the event propagate so the app-level
        // chord handler opens the chord's surface (VAL-SURF-053, §3.1).
        onClosePane(PaneCloseReason.Replaced);
        return false;
      }
      // A surface-opening chord over a modal reserved pane is swallowed so the
      // pane stays put and the surface does not open.
      if (action === 'block-surface') {
        return true;
      }
      // Interactive panes own their keyboard: decline routed keys so they reach
      // the pane's own Navigation/Input handlers (which own cancel hygiene).
      if (action === 'route-to-pane') {
        return !ownsInput;
      }
      return false;
    },
    { isActive: activePane !== null, layer: KeypressLayer.Overlay }
  );
  const footerVisible = terminalRows >= DEGRADED_TERMINAL_MIN_ROWS;

  // A self-loading pane (StatsPane/ExperimentsPane) or a self-measuring one reports
  // its row count up through PaneContentReportContext, so the height budget can
  // content-size it. The report is keyed to the pane that made it: a newly
  // opened pane starts at its preference height instead of inheriting the
  // previous pane's count, and a report made while the pane mounts survives
  // (a reset effect would run after the child's and erase it).
  const [contentReport, setContentReport] = useState<{
    pane: PaneRequest | null;
    rows: number | undefined;
  }>({ pane: null, rows: undefined });
  const reportedContentRows =
    contentReport.pane === activePane ? contentReport.rows : undefined;
  const reportContentRows = useCallback(
    (rows: number | undefined) => {
      setContentReport((prev) =>
        prev.pane === activePane && prev.rows === rows
          ? prev
          : { pane: activePane, rows }
      );
    },
    [activePane]
  );

  // A modal pane reports its natural rows, so the frame fits them; until it
  // does, the frame takes all the room it has.
  const modalBox = modalEntry
    ? getFittedModalBox(
        width,
        terminalRows,
        modalEntry.maxWidth,
        modalEntry.fitWidth,
        reportedContentRows
      )
    : undefined;
  const paneWidth = modalBox?.contentWidth ?? width;

  // Live natural height of the active pane's content (info lines / list items),
  // used to size the pane to its content instead of a fixed cap. Undefined for
  // panes not yet wired to a resolver → they fall back to preference sizing.
  const naturalContentRows = usePaneContentRows(
    activePane,
    reportedContentRows
  );

  // The status row is drawn and charged from the one value, so what the host
  // renders above the pane can never outgrow what the budget set aside for it.
  const statusRows = statusRow ? 1 : 0;

  // A modal's frame, not the input slot's budget, sets its pane's rows.
  const height = !activePane
    ? 0
    : modalBox
      ? modalBox.contentRows
      : computePaneHeight({
          terminalRows,
          preference: PANE_REGISTRY[activePane.kind].sizing,
          reservedRows: statusRows,
          isAgentRunning,
          naturalContentRows,
        });

  // A modal's frame takes every mouse report itself, and a pane that takes
  // the wheel scrolls under it. A reserved prompt, such as an approval or
  // folder trust, leaves the wheel to the transcript above it: a scroll must
  // never change a choice that grants, exits or waits on the agent. So does
  // a pane with no row to draw in.
  useMenuWheel(
    activePane !== null &&
      !modalEntry &&
      entry?.takesWheel !== true &&
      height > 0 &&
      !isReserved
  );

  const paneElement = useMemo(() => {
    if (!activePane) {
      return null;
    }
    // Single runtime-narrowing boundary: the registry is typed per-kind, but
    // `activePane.kind` is only known at runtime, so the lookup yields a union
    // of per-kind component types TS cannot call with one payload. This is the
    // sole sanctioned cast (it replaces the former per-wrapper payload casts);
    // `activePane.payload` is the matching per-kind payload by construction.
    const Component = PANE_REGISTRY[activePane.kind]
      .Component as ComponentType<PaneComponentProps>;
    return (
      <Component
        payload={activePane.payload}
        width={paneWidth}
        height={height}
        footerVisible={footerVisible}
        onClose={onClosePane}
      />
    );
  }, [activePane, paneWidth, height, footerVisible, onClosePane]);

  if (!activePane) {
    return fallback;
  }

  if (modalBox && modalEntry) {
    // A reserved pane waits on an answer, so a click outside leaves it open.
    return (
      <Modal
        box={modalBox}
        title={modalEntry.title()}
        onDismiss={
          isReserved ? undefined : () => onClosePane(PaneCloseReason.User)
        }
      >
        <PaneContentReportContext.Provider value={reportContentRows}>
          {paneElement}
        </PaneContentReportContext.Provider>
      </Modal>
    );
  }

  // The status row stays visible above the pane: it uses the row the height
  // budget already subtracted, while the pane box keeps its budgeted height.
  // When the anti-wipe ceiling leaves no room (height 0 on a very short
  // terminal whose reserved chrome already fills it), the pane box is dropped
  // entirely rather than rendered at a spilling height — yielding the slot is
  // the anti-wipe choice, since any pane row here would re-trip Ink's
  // scrollback-erasing clearTerminal path. A `content` pane's box is capped
  // rather than locked at the budget: it takes the pane's own height.
  const isContentSized = entry?.sizing.kind === 'content';
  return (
    <Box flexDirection="column" width={width}>
      {statusRow ? (
        <Box height={statusRows} overflow="hidden" flexShrink={0}>
          {statusRow}
        </Box>
      ) : null}
      {height > 0 ? (
        <Box
          flexDirection="column"
          width={width}
          height={isContentSized ? undefined : height}
          maxHeight={isContentSized ? height : undefined}
        >
          <PaneContentReportContext.Provider value={reportContentRows}>
            {paneElement}
          </PaneContentReportContext.Provider>
        </Box>
      ) : null}
    </Box>
  );
}
