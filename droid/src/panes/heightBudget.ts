import {
  DEGRADED_TERMINAL_MIN_ROWS,
  GLITCH_SAFE_MIN_PANE_ROWS,
  MIN_PANE_ROWS,
  MIN_TRANSCRIPT_ROWS,
  PANE_FOOTER_ROWS,
  QUEUED_MESSAGES_RESERVE_CAP,
  STREAMING_TAIL_RESERVE_ROWS,
  USABLE_PANE_MIN_ROWS,
  WIPE_SAFETY_ROWS,
} from '@/panes/constants';
import type { ComputePaneHeightArgs } from '@/panes/types';

/**
 * How many rows a queued-messages list takes when each of its two groups
 * (steering above end-of-loop queued) shows at most `maxVisibleRows` entries:
 * per non-empty group a label row plus one row per entry, extras collapsing
 * into a "+N more" overflow row, plus one shared top-margin row and one
 * review-hint row. The review row is counted for every populated list;
 * non-reviewable queue kinds may render one row less. Each entry is a single
 * line, so this is an upper bound of the rendered rows. Zero when both groups
 * are empty.
 */
export function computeQueuedMessagesReservedRows({
  steeringCount,
  queuedCount,
  maxVisibleRows = QUEUED_MESSAGES_RESERVE_CAP,
}: {
  steeringCount: number;
  queuedCount: number;
  maxVisibleRows?: number;
}): number {
  const groupRows = (count: number): number => {
    if (count <= 0) {
      return 0;
    }
    const labelRow = 1;
    const visibleRows = Math.min(count, maxVisibleRows);
    const overflowRow = count > maxVisibleRows ? 1 : 0;
    return labelRow + visibleRows + overflowRow;
  };

  const steeringRows = groupRows(steeringCount);
  const queuedRows = groupRows(queuedCount);
  if (steeringRows === 0 && queuedRows === 0) {
    return 0;
  }
  const marginRow = 1;
  const reviewHintRow = 1;
  return marginRow + steeringRows + queuedRows + reviewHintRow;
}

/**
 * Final clamp shared by both sizing regimes. Keeps a rendered pane at least
 * {@link MIN_PANE_ROWS} tall so its borders never collapse, but the anti-wipe
 * ceiling is the FINAL authority: when the terminal is too short to fit even one
 * row under the ceiling (`antiWipeCeiling <= 0`), the pane yields the slot
 * entirely (0 rows) rather than breaching the gap. Without this last `Math.min`
 * the `MIN_PANE_ROWS` floor would force a 1-row pane onto a terminal whose
 * reserved chrome already fills it, re-entering Ink's scrollback-erasing
 * clearTerminal path — the exact wipe the ceiling exists to prevent. `PaneHost`
 * renders no pane box for a 0 result.
 */
function clampToAntiWipeCeiling(rows: number, antiWipeCeiling: number): number {
  const floored = Math.max(Math.min(rows, antiWipeCeiling), MIN_PANE_ROWS);
  return Math.min(floored, Math.max(antiWipeCeiling, 0));
}

/**
 * The single source of truth for how tall an open pane may be. Pure and
 * side-effect free so it can be unit-tested exhaustively; `PaneHost` is its
 * only caller.
 *
 * The result is clamped so the pane plus all of its dynamic-frame chrome
 * (reserved rows, footer, streaming tail) stays STRICTLY below
 * `terminalRows`, leaving a transcript band above it. This is what prevents Ink
 * from taking its scrollback-erasing `clearTerminal` path (see
 * {@link WIPE_SAFETY_ROWS}) and keeps a slice of the committed conversation
 * visible when a pane opens.
 *
 * Priority when the terminal is short, highest first: (1) never trip the wipe
 * ({@link WIPE_SAFETY_ROWS}); (2) keep the pane usable
 * ({@link USABLE_PANE_MIN_ROWS}); (3) preserve the full transcript band
 * ({@link MIN_TRANSCRIPT_ROWS}). On tall terminals the pane's sizing cap (e.g.
 * `MANAGER_PANE_MAX_ROWS`) governs and the band grows past
 * its minimum.
 *
 * A flex or content pane with a `maxShare` is also capped at that fraction of
 * the rows around it (the terminal less the reserved chrome and the footer),
 * picking the `running` fraction while a turn is in flight, and never below its
 * `minRows`. Such a pane resizes when a turn starts or ends; that is its
 * point, so the cap is opt-in per pane.
 *
 * Two sizing regimes:
 *  - Content path (`naturalContentRows` provided): the pane is sized to its
 *    measured live content, clamped only by the share cap and the anti-wipe
 *    ceiling. A content pane may use the transcript band's rows when its
 *    content needs them — small content stays small (so the band is preserved
 *    in the common case), while a chrome-heavy pane (e.g. `/model`) is not
 *    starved to a band-reduced budget that its fixed frame overflows, which is
 *    what merged its borders on short terminals.
 *  - Preference path (`naturalContentRows` undefined): the legacy band-inclusive
 *    budget, unchanged, so not-yet-converted panes size exactly as before.
 *
 * The streaming-tail reserve is UNCONDITIONAL: the transcript draws
 * {@link STREAMING_TAIL_RESERVE_ROWS} live rows above an open pane at every
 * terminal height, whether or not a turn is running, so the anti-wipe ceiling
 * is identical idle vs streaming and a pane without a `maxShare` never resizes
 * when a turn starts unless its reserved chrome does (flicker-safe).
 */
export function computePaneHeight({
  terminalRows,
  preference,
  reservedRows,
  isAgentRunning = false,
  minTerminalRows = DEGRADED_TERMINAL_MIN_ROWS,
  minTranscriptRows = MIN_TRANSCRIPT_ROWS,
  naturalContentRows,
}: ComputePaneHeightArgs): number {
  const degraded = terminalRows < minTerminalRows;

  // A content pane draws its footer inside its grant; a degraded terminal
  // shows no footer.
  const footerRows =
    degraded || preference.kind === 'content' ? 0 : PANE_FOOTER_ROWS;

  // Rows that share the pane's bottom-anchored dynamic frame: the reserved
  // chrome above the pane, the pane footer, and the streaming tail. The pane
  // plus this chrome must never reach `terminalRows`, or Ink's onRender erases
  // the scrollback (see WIPE_SAFETY_ROWS).
  const frameChrome = reservedRows + footerRows + STREAMING_TAIL_RESERVE_ROWS;

  // Inviolable ceiling: the tallest the pane may be while still leaving the
  // anti-wipe gap, so `frameChrome + paneHeight <= terminalRows - 1`.
  const antiWipeCeiling = terminalRows - frameChrome - WIPE_SAFETY_ROWS;

  // Glitch-safe floor, but never above the ceiling: on a terminal too short to
  // fit even this without tripping the wipe, the ceiling wins.
  const glitchSafeFloor = Math.min(GLITCH_SAFE_MIN_PANE_ROWS, antiWipeCeiling);

  const maxShare =
    preference.kind === 'fixed' ? undefined : preference.maxShare;
  const shareCap =
    maxShare === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(
          Math.floor(
            (terminalRows - reservedRows - footerRows) *
              (isAgentRunning ? maxShare.running : maxShare.idle)
          ),
          maxShare.minRows
        );

  if (naturalContentRows !== undefined) {
    // Content path: fit the measured content, floored so a tiny content pane
    // never collapses its borders, clamped by the anti-wipe ceiling (which may
    // eat into the transcript band for large content — acceptable, the band is a
    // preference and the anti-wipe gap is inviolable).
    const desired = Math.max(
      Math.min(naturalContentRows, shareCap),
      glitchSafeFloor
    );
    return clampToAntiWipeCeiling(desired, antiWipeCeiling);
  }

  // Preferred budget: also keep a full transcript band visible above the pane on
  // normal terminals. On a degraded (tiny) terminal only the anti-wipe gap is
  // enforced, so the pane still takes most of the remaining space.
  const bandReserve = degraded ? WIPE_SAFETY_ROWS : minTranscriptRows;
  const budget = terminalRows - frameChrome - bandReserve;

  // Soft-band rule (FAC-21098): the transcript band is a SOFT reserve for a
  // bounded pane (a flex or content pane with a `maxRows` or `maxShare` cap).
  // On a short terminal such a pane may YIELD the band -- down to the
  // inviolable anti-wipe gap -- rather than starve to a sliver, so its own
  // (often large) frame chrome no longer floors its visible rows to 0-1. It
  // still never breaches `antiWipeCeiling`, and on a tall terminal
  // `maxRows <= antiWipeCeiling` so the band is preserved exactly as before.
  // Fixed panes and uncapped flex panes keep the
  // band-inclusive `budget` ceiling: fixed panes are intentionally rigid and
  // reflow-free (RENDER-011; the async/loading panes /login, /themes), and an
  // uncapped flex pane already grows to exactly that budget.
  const isBounded =
    preference.kind !== 'fixed' &&
    (preference.maxRows !== undefined || maxShare !== undefined);
  const desired =
    preference.kind === 'fixed'
      ? preference.rows
      : Math.min(preference.maxRows ?? budget, shareCap);
  // A bounded pane clamps against the anti-wipe ceiling (band-exclusive);
  // everything else clamps against the band-inclusive budget. Both are
  // `<= antiWipeCeiling` (bandReserve >= WIPE_SAFETY_ROWS), so honoring the
  // preference/cap against `capCeiling` can never breach the anti-wipe gap.
  const capCeiling = isBounded ? antiWipeCeiling : budget;
  const banded = Math.min(desired, capCeiling);

  // Keep the pane interactive rather than starving it to a sliver, but never
  // above the anti-wipe ceiling: on a very short terminal a smaller band (down
  // to the 1-row gap) is preferable to wiping the transcript.
  const usableFloor = Math.min(USABLE_PANE_MIN_ROWS, antiWipeCeiling);
  const floored = Math.max(banded, usableFloor);

  return clampToAntiWipeCeiling(floored, antiWipeCeiling);
}
