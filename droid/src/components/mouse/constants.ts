/**
 * At most one update per Ink frame while the mouse drags or hovers: Ink
 * paints at most every 34 ms (maxFps 30).
 */
export const MOUSE_FRAME_MS = 34;

/**
 * How far a hovered target with its own background (a tab) moves toward
 * its text's color, so a light fill darkens rather than washing out.
 */
export const MOUSE_HOVER_FILLED_MIX = 0.14;

/** How far a hovered tab's dim × moves toward more contrast, as a tint alone barely shows on it. */
export const MOUSE_HOVER_CONTRAST_MIX = 0.3;

/** How far a hovered target's background moves from a dark theme's terminal background toward its text. */
export const MOUSE_HOVER_DARK_MIX = 0.045;

/** The same on a light theme, where a smaller step shows as much. */
export const MOUSE_HOVER_LIGHT_MIX = 0.023;

/** How far selected text's background moves from a dark theme's terminal background toward its text. */
export const MOUSE_SELECTION_DARK_MIX = 0.28;

/** The same on a light theme. */
export const MOUSE_SELECTION_LIGHT_MIX = 0.2;

/** How often a drag held past the chat's top or bottom scrolls it a row. */
export const MOUSE_SELECTION_SCROLL_MS = 50;

/** How long the footer says where a copied selection went. */
export const MOUSE_COPY_NOTICE_MS = 3_000;

/** How long it stays when it asks something of the user, or says the copy failed. */
export const MOUSE_COPY_HINT_MS = 6_000;

/** Most rows a double-clicked word or a clicked URL continues onto. */
export const MOUSE_SELECTION_WORD_ROWS = 8;

/**
 * How far short of its area's right edge a row ending in a URL may stop
 * and still have the URL go on onto the next row: a tool's output wraps a
 * few columns in from the edge.
 */
export const MOUSE_LINK_WRAP_SLACK = 8;

/**
 * The same for a double-clicked word, which goes on only from a row filled
 * to the edge, or a column short of it where a wide character wrapped: a
 * line of output ending a few columns short is a line of its own.
 */
export const MOUSE_WORD_WRAP_SLACK = 2;

/** A second press in the same cell within this is a double click. */
export const MOUSE_DOUBLE_CLICK_MS = 400;

/**
 * How long after the terminal reports it was focused a press counts as the
 * click that focused it, which the user meant for the window, not droid.
 */
export const MOUSE_FOCUS_CLICK_MS = 150;

/** How long the screen says a click only focused the terminal. */
export const MOUSE_FOCUS_CLICK_NOTICE_MS = 3_000;

/** Transcript rows a wheel notch scrolls: a single report with none just before it. */
export const MOUSE_WHEEL_ROWS = 3;

/**
 * Wheel reports closer than this to the one before belong to a stream (a
 * trackpad, or a wheel spun fast), which scrolls a row per report.
 */
export const MOUSE_WHEEL_STREAM_MS = 50;

/**
 * Reports closer than this to a notch's first arrived in the same read: a
 * terminal that sends a notch as several reports (Ghostty sends 3).
 */
export const MOUSE_WHEEL_BURST_MS = 4;

/**
 * The least time between two moves of a menu's highlight by the wheel: a
 * notch moves it once, and a trackpad's stream at a pace a list can be read at.
 */
export const MENU_WHEEL_STEP_MS = 50;
