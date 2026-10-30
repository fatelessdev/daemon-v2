import { SettingsRowId } from '@/components/enums';

/**
 * Fixed streaming-tail reserve: a constant number of rows kept for the live
 * stream's tail above a pane while the agent is running. It is deliberately
 * constant (never proportional to terminal height) so panes stay byte-stable
 * as the terminal resizes (architecture §5).
 */
export const STREAMING_TAIL_RESERVE_ROWS = 2;

/** Default rows reserved for a pane's footer/hint line. */
export const PANE_FOOTER_ROWS = 1;

/**
 * Below this terminal height a terminal is "degraded": footer hints and the
 * streaming-tail reserve are dropped and the pane takes the whole remaining
 * budget. This is the only case where the live tail may be fully hidden (§5).
 */
export const DEGRADED_TERMINAL_MIN_ROWS = 12;

/** A pane is never allowed to collapse below this many rows. */
export const MIN_PANE_ROWS = 1;

/**
 * Absolute gap (rows) the pane must always leave for the committed transcript
 * above it. If the pane plus its surrounding dynamic-frame chrome ever reaches
 * the terminal's row count, Ink's `onRender` takes its `clearTerminal` path,
 * which on non-Windows emits `ESC[3J` and erases the SCROLLBACK buffer — the
 * committed transcript then becomes unrecoverable and re-wipes on every
 * keystroke. Reserving at least this many rows keeps the dynamic frame strictly
 * below `terminalRows`, so that path is never entered. This is the inviolable
 * floor: it is honored even on tiny terminals, ahead of band size and pane
 * usability (§5; anti-wipe).
 */
export const WIPE_SAFETY_ROWS = 1;

/**
 * Comfortable transcript band (rows) the height budget keeps visible above an
 * open pane on a normal (non-degraded) terminal, on top of the surrounding
 * chrome. Opening a pane must not scroll the whole conversation out of view, so
 * the pane budget subtracts this band. Chosen at 6 — enough that the last few
 * transcript/system lines (notably the message that triggered the pane) stay on
 * screen — while small enough that the {@link MANAGER_PANE_MAX_ROWS} cap still
 * governs on tall terminals (the cap bites for
 * `terminalRows >= cap + chrome + band`, ~35 rows). On degraded (tiny)
 * terminals only {@link WIPE_SAFETY_ROWS} is enforced instead, since the pane
 * needs the space more than the band.
 */
export const MIN_TRANSCRIPT_ROWS = 6;

/**
 * Soft floor keeping an open pane interactive rather than starving it to a
 * sliver on short terminals. Applied only when the terminal can afford it
 * without breaking the {@link WIPE_SAFETY_ROWS} gap — the anti-wipe ceiling
 * wins on very short terminals, so this floor may be reduced (never raised)
 * there. Distinct from {@link MIN_PANE_ROWS}, the hard 1-row floor kept for
 * degenerate terminals that cannot fit any layout.
 */
export const USABLE_PANE_MIN_ROWS = 5;

/**
 * Shared height cap (rows) for the flex panes that are intentionally NOT
 * content-sized: the deferred managers (/settings, /skills, /hooks, /plugins,
 * /mcp, /commands, /sessions), the wizard/flow panes, and the scroll surfaces
 * (/shortcuts, ...). Without a cap these flex panes take the whole height
 * budget, so they balloon to near-full terminal height and — since the budget
 * shrinks by the streaming-tail reserve when a turn starts — resize
 * (reflow/flicker) as the agent streams. Capping keeps them at a bounded,
 * pre-mission-like window whose height no longer depends on the budget, so it
 * stays stable across the idle/streaming transition.
 *
 * It is ALSO the fallback bound for the content-sized managers (/missions,
 * /droids): when their live count is momentarily unavailable (async
 * load pending, or the manager context/provider missing) the content path
 * yields `undefined` and the pane falls back to this preference, so `maxRows`
 * keeps the pane from opening at full-budget height for that transient window
 * before content-sizing takes over. Once the count is available the content
 * path governs and this cap is ignored.
 *
 * It stays a `flex` cap (not a fixed height) so `computePaneHeight` still clamps
 * it down on short terminals; the value is comfortably above the tallest capped
 * pane's content so nothing is clipped.
 */
export const MANAGER_PANE_MAX_ROWS = 24;

/** Chrome reserve PaneHost assumes until a caller wires precise values. */
export const PANE_HOST_DEFAULT_RESERVED_ROWS = 4;

/**
 * Smallest height a bordered pane may be given before its top and bottom
 * borders visually collide (the "border-merge" glitch). An {@link InfoPane}'s
 * frame is border(2) + title(1) + one body row(1) + footer(1) = 5, so 5 is the
 * floor below which a rounded-border pane cannot render its frame plus a single
 * content row. The content-sizing path floors to this so a pane whose measured
 * content is tiny (e.g. an empty info pane) is never handed a height that would
 * merge its borders. It is honored only when the terminal can afford it: the
 * anti-wipe ceiling still wins on very short terminals (a pane that cannot fit
 * this floor without tripping {@link WIPE_SAFETY_ROWS} shrinks below it rather
 * than wiping the transcript). MenuContainer-framed panes need more than this;
 * on terminals too short to fit their fixed chrome the ceiling governs and some
 * clipping is unavoidable.
 */
export const GLITCH_SAFE_MIN_PANE_ROWS = 5;

/**
 * Non-body rows an {@link InfoPane} frames its content with: border(2) +
 * title(1) + footer(1). Single source for the content-height resolver so an
 * info pane sized to `lines.length + INFO_PANE_CHROME_ROWS` renders every line
 * with no scroll and no blank filler. Uses the footer-visible count; on a
 * degraded terminal the footer is dropped, so this over-reserves by one row
 * there (harmless — the anti-wipe ceiling clamps degraded terminals anyway).
 */
export const INFO_PANE_CHROME_ROWS = 4;

/**
 * Columns an {@link InfoPane} consumes outside its body text: border(2) +
 * horizontal padding(2).
 */
export const INFO_PANE_HORIZONTAL_CHROME_COLUMNS = 4;

/**
 * Rows the `/missions` manager frame consumes around its list (MenuContainer
 * margin + border, title header, search box, leading action-button row, column
 * headers, help line). Single source shared by {@link MissionsList} (to size
 * its budgeted visible-row count) and the content-height resolver (so the pane
 * is sized to `missionCount + MISSIONS_LIST_CHROME_ROWS`, making the list's pad
 * count zero when the live missions fit).
 */
export const MISSIONS_LIST_CHROME_ROWS = 14;

/**
 * Rows the `/missions` rename prompt adds below the list (margin, label,
 * input). The pane keeps its height while renaming, so the list gives them up.
 */
export const MISSIONS_LIST_RENAME_ROWS = 3;

/** The Mission Defaults row under New Mission in the Missions 2.0 tab. */
export const MISSIONS_LIST_DEFAULTS_ROWS = 1;

/**
 * Rows the `/sessions` manager frame consumes around its list (MenuContainer
 * margin + border, title + tabs header, search box, column headers, help line).
 * Single source shared by {@link SessionList} (via `getBudgetedVisibleRowCount`,
 * to convert the pane's height budget into a visible-row count) and the
 * content-height resolver, which sizes the pane to
 * `min(sessionTabCount, MANAGER_PANE_MAX_ROWS) + SESSIONS_LIST_CHROME_ROWS`. The
 * count is the CURRENT-TAB, search-independent session count (not the raw
 * array): SessionList opens on "Current Folder", so sizing to the raw
 * `sessions.length` ballooned the pane with blank filler on tall terminals.
 */
export const SESSIONS_LIST_CHROME_ROWS = 12;

/**
 * Rows a `/sessions` sub-view panel (rename input, archive/restore confirm)
 * adds below the list: marginTop(1) + a two-line body. Added to the chrome
 * on BOTH sides of the budget while a sub-view is open — the content-height
 * resolver (which grows the pane) and `SessionList`'s visible-row window
 * (which would otherwise eat the growth) — so the panel always fits and its
 * lines never compress into each other. The count can stay a constant on the
 * width axis too because the confirm panel's lines render `truncate-end`
 * (SessionList): they occupy one physical row each at every terminal width
 * and locale, including arbitrarily long session titles, instead of wrapping
 * past this budget.
 */
export const SESSIONS_LIST_SUBVIEW_ROWS = 3;

/**
 * Rows the `/sessions` notice above the search box adds while one shows: the
 * line and its bottom margin. A sub-view panel replaces the notice rather than
 * adding to it. Added on both sides of the budget, like
 * {@link SESSIONS_LIST_SUBVIEW_ROWS}; the line renders `truncate-end`, so it
 * is one physical row at every terminal width and locale.
 */
export const SESSIONS_LIST_NOTICE_ROWS = 2;

/**
 * Rows the `/automations` modal frame consumes around its lists (MenuContainer
 * margin + border + title + help line, plus the browse screen's
 * "Active automations" header and the trailing create/paused action block).
 * Used by {@link AutomationsModal} to convert the pane's height budget into a
 * visible-row count so its active/paused/run-history lists window internally
 * instead of overflowing the terminal (falls back to a fixed count when the
 * modal is rendered outside a pane, e.g. in an isolation test).
 */
export const AUTOMATIONS_LIST_CHROME_ROWS = 10;

/**
 * Rows the `/loop` scheduler frame consumes around its scheduled-loop list.
 * Larger than {@link AUTOMATIONS_LIST_CHROME_ROWS} because LoopModal shows the
 * list AND the create/edit form at once (MenuContainer frame + "Active loops"
 * header + divider + the new-loop form block: label + cadence label + chips +
 * prompt label + prompt input), with headroom for the conditional
 * custom-cadence field, recent-templates, and error/notice lines. Used by
 * {@link LoopModal} to convert the pane's height budget into a visible-row count
 * so the list windows internally instead of overflowing the terminal (falls
 * back to a fixed count when the modal is rendered outside a pane). Deliberately
 * over-reserves: under-reserving risks the list pushing the pane past the
 * terminal and wiping the transcript.
 */
export const LOOP_LIST_CHROME_ROWS = 18;

/**
 * Pieces of the `/settings` manager frame, split so both the windowed
 * visible-row count and the content-box `minContentHeight` derive from the same
 * source (no drift, no blank intra-box padding):
 *  - OUTER: MenuContainer frame outside the content box (margin + border,
 *    title/tabs header, help line).
 *  - SEARCH: the search input + its bottom margin, inside the content box.
 *  - SAFETY: one row reserved for a section header's marginTop (see
 *    {@link SETTINGS_SECTION_HEADER_ROW_IDS}) so that row never overflows the
 *    budget.
 *  - EDITOR_STATUS: the optional editor-status block (marginTop + status +
 *    detail), reserved only while an editor status is showing.
 */
export const SETTINGS_MENU_OUTER_CHROME_ROWS = 8;
// Only used to build SETTINGS_LIST_CHROME_ROWS below; not exported.
const SETTINGS_MENU_SEARCH_ROWS = 2;
export const SETTINGS_MENU_LIST_SAFETY_ROWS = 1;
export const SETTINGS_MENU_EDITOR_STATUS_ROWS = 3;

/** `/settings` rows drawn as section headers, a blank row above each. */
export const SETTINGS_SECTION_HEADER_ROW_IDS: ReadonlySet<string> = new Set([
  SettingsRowId.CompactionPerModelHeader,
  SettingsRowId.MissionV1Header,
]);

/**
 * Total chrome the `/settings` list windows against (OUTER + SEARCH + SAFETY),
 * excluding the optional editor-status block. Single source shared by
 * {@link SettingsList} (its `getBudgetedVisibleRowCount` call) and the
 * content-height resolver, which sizes the pane to
 * `min(settingTabCount, MANAGER_PANE_MAX_ROWS) + SETTINGS_LIST_CHROME_ROWS`
 * (plus {@link SETTINGS_MENU_EDITOR_STATUS_ROWS} while an editor status shows),
 * so the two can never disagree on how many settings rows fit.
 */
export const SETTINGS_LIST_CHROME_ROWS =
  SETTINGS_MENU_OUTER_CHROME_ROWS +
  SETTINGS_MENU_SEARCH_ROWS +
  SETTINGS_MENU_LIST_SAFETY_ROWS;

/**
 * Pieces of the `/skills` manager frame, split so the windowed visible-row count
 * and the content-box `minContentHeight` derive from the same source:
 *  - OUTER: MenuContainer frame outside the content box.
 *  - SEARCH: the search input + its bottom margin, inside the content box.
 *  - NOTICE: the transient toggle-refusal notice, reserved so a notice never
 *    overflows the budget (usually absent).
 *  - EFFECTIVE_DESCRIPTION: the muted description rendered only on the
 *    "effective" tab.
 */
export const SKILLS_MENU_OUTER_CHROME_ROWS = 8;
// Only used to build SKILLS_LIST_CHROME_ROWS below; not exported.
const SKILLS_MENU_SEARCH_ROWS = 2;
export const SKILLS_MENU_NOTICE_ROWS = 2;
export const SKILLS_EFFECTIVE_DESCRIPTION_ROWS = 2;

/**
 * Total chrome the `/skills` list windows against on a non-effective tab (OUTER
 * + SEARCH + NOTICE). Single source shared by {@link SkillsMenu} (its
 * `getBudgetedVisibleRowCount` call) and the content-height resolver, which
 * sizes the pane to `min(skillRowCount, MANAGER_PANE_MAX_ROWS) +
 * SKILLS_LIST_CHROME_ROWS` (plus {@link SKILLS_EFFECTIVE_DESCRIPTION_ROWS} on
 * the effective tab). The row count is the current tab's search-independent
 * rendered rows (records + effective-tab section headers).
 */
export const SKILLS_LIST_CHROME_ROWS =
  SKILLS_MENU_OUTER_CHROME_ROWS +
  SKILLS_MENU_SEARCH_ROWS +
  SKILLS_MENU_NOTICE_ROWS;

/**
 * Rows the `/droids` manager frame consumes around its record rows. Unlike the
 * {@link MISSIONS_LIST_CHROME_ROWS}/{@link SESSIONS_LIST_CHROME_ROWS} lists
 * (whose windowed box holds only records), `DroidsMenu` weaves non-record rows
 * INTO its windowed list — the leading "create" and trailing "import" action
 * rows, the project/personal section headers, and a spacer — so this constant is
 * larger than the component's frame-only chrome: it is the MenuContainer frame
 * (marginTop + border + title + header margin + help ≈ 6) plus the create/import
 * actions, the two section headers, and the spacer (≈ 6). Sized to the raw
 * `droids.length`, so a scope-light list may pad a couple of blank rows (the
 * accepted Option-2 tradeoff) while still fitting the empty
 * state's three-line hint. Not single-sourced with the component's list-box
 * chrome because the two measure structurally different things.
 */
export const DROIDS_LIST_CHROME_ROWS = 12;

/**
 * Rows the `/droids` MenuContainer frame consumes around the scrollable detail
 * view (marginTop + border + title + header margin + help line). Single source
 * shared by {@link DroidsMenu} (to derive the detail viewport from the pane
 * height, `paneHeight - DROID_DETAIL_CHROME_ROWS`) and the content-height
 * resolver, which sizes the pane to `detailLineCount + DROID_DETAIL_CHROME_ROWS`
 * while the detail sub-view is open so the whole detail is visible (instead of
 * the droid LIST count, which left a 1-droid detail clipped).
 */
export const DROID_DETAIL_CHROME_ROWS = 6;

/**
 * Horizontal padding (chars) subtracted from the terminal width to derive the
 * `/droids` detail wrap width. Shared by DroidsMenu (rendering) and
 * usePaneContentRows (content-height sizing) so both wrap at the same width.
 */
export const DROID_DETAIL_WIDTH_PADDING = 4;

/**
 * Rows the `/model` picker frame consumes around its self-windowed list:
 * marginTop(1) + border(2) + header block(title + Main|Spec row + margin = 4) +
 * search(2) + multiplier note(2) + help line(1). Single source shared by
 * {@link ModelSelector} (to derive its list-box height from the pane height,
 * `min(STANDARD_MENU_VISIBLE_ROW_COUNT, paneHeight - chromeRows)`) and the
 * content-height resolver (natural rows =
 * `min(listLen, STANDARD_MENU_VISIBLE_ROW_COUNT) + MODEL_SELECTOR_CHROME_ROWS`).
 * The MenuContainer frame clamps the help line to one row; the note and the
 * mission-orchestrator warning banner wrap with terminal width, and the picker
 * measures their true heights with `getWrappedRowCount` (adjusting
 * `chromeRows` by `noteRows - 1 + bannerRows`) so the budget stays exact.
 */
export const MODEL_SELECTOR_CHROME_ROWS = 12;

/**
 * Rows the `/language` picker frame consumes around its locale list
 * ({@link MenuContainer}: marginTop(1) + border(2) + title + title margin(2) +
 * help line(1)). Single source shared by {@link LanguageSelector} (to window
 * its locale list to the pane-height budget,
 * `getBudgetedVisibleRowCount({ paneHeight, chromeRows: LANGUAGE_CHROME_ROWS })`,
 * falling back to the full list when no budget is threaded in) and the
 * content-height resolver (natural rows =
 * `SUPPORTED_LOCALES.length + LANGUAGE_CHROME_ROWS`, rendering every locale with
 * no blank filler).
 */
export const LANGUAGE_CHROME_ROWS = 6;

/**
 * Rows the `/rewind-conversation` menu frame consumes around its self-windowed
 * list ({@link MenuContainer} marginTop(1) + border(2) + title + title margin(2)
 * + help line(1) = 6, plus the two-margin column-header block(3) = 9). Single
 * source shared by {@link RewindMenu} (to derive its visible-row count from the
 * pane height, `min(REWIND_VISIBLE_ROWS, paneHeight - REWIND_CHROME_ROWS)`) and
 * the content-height resolver (natural rows =
 * `min(optionCount, REWIND_VISIBLE_ROWS) + REWIND_CHROME_ROWS`).
 */
export const REWIND_CHROME_ROWS = 9;

/** The `/rewind-conversation` menu's fixed self-window (rows) when no budget is threaded in. */
export const REWIND_VISIBLE_ROWS = 10;

/**
 * Rows the `/copy` selector's {@link MenuContainer} frame consumes around its
 * content (marginTop(1) + border(2) + title + title margin(2) + help line(1)).
 * Shared by the content-height resolver and {@link CopySelector}'s
 * viewport-from-height derivation.
 */
export const COPY_MENU_CHROME_ROWS = 6;

/** Quick-copy rows the `/copy` main view always renders (last assistant/user, session id, full transcript). */
export const COPY_QUICK_ROW_COUNT = 4;

/** The `/copy` range view's fixed turn-window (rows) when no budget is threaded in. */
export const COPY_VISIBLE_TURN_ROWS = 5;

/** Rows each `/copy` range-view turn renders (turn label + user preview + assistant preview). */
export const COPY_TURN_ROW_HEIGHT = 3;

/**
 * Rows the `/copy` range view reserves for the anchor indicator that appears in
 * the header once a range anchor is set ({@link MenuContainer} `headerRight`:
 * its top margin(1) + line(1)). Reserved unconditionally so setting an anchor
 * never grows the header past the pane box and pushes content into an overflow.
 */
export const COPY_RANGE_HEADER_ROWS = 2;

/** Rows the `/copy` range view reserves for its "showing X–Y of N" pagination line (plus its top margin). */
export const COPY_RANGE_PAGINATION_ROWS = 2;

/**
 * Cap on how many queued-message rows the height budget reserves (and the
 * queued block renders) above an open pane: beyond this the block collapses to a
 * single "+N more" overflow row so a populated queue never expands unbounded and
 * pushes the pane past the terminal (architecture §5; RENDER-030).
 */
export const QUEUED_MESSAGES_RESERVE_CAP = 3;
