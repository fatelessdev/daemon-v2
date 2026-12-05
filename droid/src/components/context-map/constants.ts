import {
  ContextCategoryColorKey,
  ContextMapBlockKind,
} from '@factory/droid-sdk-core/protocol/droid';

import { ContextMapChromeRow } from '@/components/context-map/enums';
import type { ContextMapTone } from '@/components/context-map/types';

/** How often the open map re-fetches the breakdown. */
export const CONTEXT_MAP_REFRESH_MS = 2_000;

/**
 * Tallest the `/context` pane grows. A flex cap rather than content sizing,
 * so live refreshes never resize the pane.
 */
export const CONTEXT_MAP_PANE_MAX_ROWS = 40;

/** Border (2) and horizontal padding (2) around the pane body. */
export const CONTEXT_PANE_CHROME_COLUMNS = 4;

/** Top and bottom border around the pane body. */
export const CONTEXT_PANE_CHROME_ROWS = 2;

/**
 * Chrome rows in the order the pane keeps them as it shrinks: the usage
 * header and the path first, then the key hints, then the compaction and
 * growth summaries.
 */
export const CHROME_ROW_PRIORITY: readonly ContextMapChromeRow[] = [
  ContextMapChromeRow.Header,
  ContextMapChromeRow.Breadcrumb,
  ContextMapChromeRow.Footer,
  ContextMapChromeRow.Compaction,
  ContextMapChromeRow.Growth,
];

/**
 * A terminal cell is about twice as tall as it is wide, so the layout squares
 * tiles in a space where each row counts double.
 */
export const CELL_ASPECT = 2;

/**
 * Smallest tile, gutters included, that still holds a label; from the first
 * smaller one on, the remaining siblings fold into one tile.
 */
export const MIN_TILE_COLUMNS = 6;

export const MIN_TILE_ROWS = 2;

export const CARD_COLUMNS = 36;

export const CARD_GAP_COLUMNS = 2;

/** Inner width from which the detail card sits beside the map. */
export const SIDE_CARD_MIN_COLUMNS = 90;

export const STACKED_CARD_ROWS = 6;

/** Below either size a treemap says nothing useful, so the list takes over. */
export const MIN_MAP_COLUMNS = 24;

/** Also the rows the body keeps before any chrome row takes one. */
export const MIN_MAP_ROWS = 5;

/** Share of the window from which usage reads as a warning. */
export const WARNING_SHARE = 0.8;

/** Turns the projection averages the pace over. */
export const RECENT_TURNS = 5;

/** Fewest turns since the latest compaction that make a pace worth projecting. */
export const MIN_PACE_TURNS = 2;

/** Beyond this the projection is noise, so it is not shown. */
export const MAX_PROJECTED_TURNS = 99;

/**
 * Kinds the daemon splits into one block per tool, MCP server, or summary.
 * The map always gathers each under one tile for the kind.
 */
export const GROUPED_BLOCK_KINDS: ReadonlySet<ContextMapBlockKind> = new Set([
  ContextMapBlockKind.Mcp,
  ContextMapBlockKind.Summary,
  ContextMapBlockKind.ToolUse,
]);

/**
 * Kinds the transcript never records: the system prompt and tool schemas are
 * sent with each request, never persisted. The window the latest compaction
 * found, read from the transcript, has none of them.
 */
export const UNRECORDED_BLOCK_KINDS: ReadonlySet<ContextMapBlockKind> = new Set(
  [
    ContextMapBlockKind.System,
    ContextMapBlockKind.Tools,
    ContextMapBlockKind.Mcp,
  ]
);

export const ROOT_NODE_ID = 'window';

export const FREE_NODE_ID = 'free';

/** Block kinds for the legacy categories an older daemon sends without a map. */
export const CATEGORY_BLOCK_KINDS: Readonly<
  Record<ContextCategoryColorKey, ContextMapBlockKind>
> = {
  [ContextCategoryColorKey.SystemPrompt]: ContextMapBlockKind.System,
  [ContextCategoryColorKey.SystemTools]: ContextMapBlockKind.Tools,
  [ContextCategoryColorKey.McpTools]: ContextMapBlockKind.Mcp,
  [ContextCategoryColorKey.UserInfo]: ContextMapBlockKind.Environment,
  [ContextCategoryColorKey.AgentsMd]: ContextMapBlockKind.Instructions,
  [ContextCategoryColorKey.CustomAgents]: ContextMapBlockKind.Agents,
  [ContextCategoryColorKey.Skills]: ContextMapBlockKind.Skills,
  [ContextCategoryColorKey.Messages]: ContextMapBlockKind.Assistant,
};

/**
 * Tile hue per block kind, in degrees. Session-wide overhead (the prompt,
 * tools, and standing reminders) sits on the cool half of the wheel and the
 * conversation on the warm half, so the split reads at a glance.
 */
export const KIND_HUES: Readonly<Record<ContextMapBlockKind, number>> = {
  [ContextMapBlockKind.System]: 212,
  [ContextMapBlockKind.Tools]: 188,
  [ContextMapBlockKind.Mcp]: 164,
  [ContextMapBlockKind.Environment]: 138,
  [ContextMapBlockKind.Instructions]: 240,
  [ContextMapBlockKind.Agents]: 268,
  [ContextMapBlockKind.Skills]: 296,
  [ContextMapBlockKind.Summary]: 52,
  [ContextMapBlockKind.User]: 30,
  [ContextMapBlockKind.Assistant]: 84,
  [ContextMapBlockKind.Thinking]: 330,
  [ContextMapBlockKind.ToolUse]: 8,
};

/**
 * Built-in tile tones on dark terminals: deep enough that the theme's light
 * text reads on every hue, with the selected tile lifted toward it.
 */
export const DARK_TONE: ContextMapTone = {
  saturation: 0.42,
  lightness: 0.3,
  selectedLightness: 0.44,
};

/** Built-in tile tones on light terminals: pastels under the theme's dark text. */
export const LIGHT_TONE: ContextMapTone = {
  saturation: 0.5,
  lightness: 0.84,
  selectedLightness: 0.72,
};
