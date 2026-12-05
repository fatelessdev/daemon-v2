import { isEqual } from 'lodash-es';

import {
  ContextMapBlockKind,
  ContextMapItemCompaction,
  type ContextMap,
  type ContextMapBlock,
  type GetContextBreakdownResult,
} from '@factory/droid-sdk-core/protocol/droid';

import {
  CATEGORY_BLOCK_KINDS,
  FREE_NODE_ID,
  GROUPED_BLOCK_KINDS,
  MAX_PROJECTED_TURNS,
  MIN_PACE_TURNS,
  MIN_TILE_COLUMNS,
  MIN_TILE_ROWS,
  RECENT_TURNS,
  ROOT_NODE_ID,
  UNRECORDED_BLOCK_KINDS,
} from '@/components/context-map/constants';
import {
  ContextMapPhase,
  ContextMapSyntheticKind,
} from '@/components/context-map/enums';
import { layoutTreemap } from '@/components/context-map/layout';
import type {
  CellRect,
  CompactionStats,
  ContextFeed,
  ContextMapGeometry,
  ContextMapView,
  GrowthSeries,
  MapNode,
  MapNodeKind,
  Projection,
} from '@/components/context-map/types';
import { getI18n } from '@/i18n';
import { SYSTEM_INSTRUCTIONS_BLOCK_ID } from '@/services/constants';
import { mapTokens } from '@/services/contextMap';
import { ContextPartName } from '@/utils/enums';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

const BLOCK_KIND_ORDER = Object.values(ContextMapBlockKind);

/** One level of the map: its children ranked, and laid out as tiles when they fit. */
interface Level {
  /** Largest first and free space last: the order squarified layout packs best and the list ranks. */
  ranked: MapNode[];
  /**
   * The ranked children with the tail from the first too cramped to label
   * folded into one tile, or undefined when even that leaves a tile cramped
   * and the level has to be listed.
   */
  map?: { tiles: MapNode[]; rects: CellRect[] };
}

/** The kind's name in the user's language. */
export function kindLabel(kind: MapNodeKind): string {
  return getI18n().t(`common:contextMap.kind.${kind}`);
}

export function isFree(node: MapNode): boolean {
  return node.kind === ContextMapSyntheticKind.Free;
}

function sumTokens(nodes: readonly { tokens: number }[]): number {
  return nodes.reduce((sum, node) => sum + node.tokens, 0);
}

function sumHidden(nodes: readonly MapNode[]): number {
  return nodes.reduce((sum, node) => sum + node.hiddenItems, 0);
}

/**
 * The daemon's map when this reader parsed all of it. A block of a kind it
 * does not know drops out while parsing, and its tokens must not read as
 * free room, so a map whose blocks no longer add up to the daemon's total
 * gives way to the legacy categories, which do.
 */
function readableMap(
  breakdown: GetContextBreakdownResult
): ContextMap | undefined {
  const { map } = breakdown;
  return map && mapTokens(map.blocks) === breakdown.usedTokens
    ? map
    : undefined;
}

/** The daemon's blocks, or one per legacy category when it sent no readable map. */
function blocksOf(breakdown: GetContextBreakdownResult): ContextMapBlock[] {
  return (
    readableMap(breakdown)?.blocks ??
    breakdown.categories
      .filter((category) => category.tokens > 0)
      .map((category) => ({
        id: category.colorKey,
        label: category.name,
        kind: CATEGORY_BLOCK_KINDS[category.colorKey],
        items: [{ label: category.name, tokens: category.tokens }],
      }))
  );
}

const PART_NAME_KEYS = {
  [ContextPartName.DeferredTools]: 'deferredTools',
  [ContextPartName.CompactionSummary]: 'compactionSummary',
  [ContextPartName.EarlierCompactionSummary]: 'earlierCompactionSummary',
  [ContextPartName.RedactedThinking]: 'redactedThinking',
  [ContextPartName.OrphanResult]: 'orphanResult',
  [ContextPartName.OrphanTool]: 'orphanTool',
  [ContextPartName.PersonalInstructions]: 'personalInstructions',
} as const satisfies Record<ContextPartName, string>;

function isPartName(label: string): label is ContextPartName {
  return Object.hasOwn(PART_NAME_KEYS, label);
}

/**
 * A name the daemon gave in English, in the user's language. A real name
 * (a file, a tool input, a server) is shown literally on one line: control
 * and styling sequences in it must not reach the terminal.
 */
function localName(label: string): string {
  return isPartName(label)
    ? getI18n().t(`common:contextMap.part.${PART_NAME_KEYS[label]}`)
    : sanitizeTerminalDisplayText(label, { stripSgr: true })
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * The daemon names built-in blocks in English. A block whose id is its kind
 * takes the kind's name; any other block is named after a tool, an MCP
 * server, or a summary.
 */
function blockLabel(block: ContextMapBlock): string {
  return block.id === block.kind
    ? kindLabel(block.kind)
    : localName(block.label);
}

/**
 * The blocks a phase shows: the window now, or the one the latest compaction
 * found. An older daemon sends no before view, so that phase shows the
 * window now as well.
 */
function phaseBlocks(
  breakdown: GetContextBreakdownResult,
  phase: ContextMapPhase
): readonly ContextMapBlock[] {
  return (
    (phase === ContextMapPhase.Before
      ? readableMap(breakdown)?.compaction?.before
      : undefined) ?? blocksOf(breakdown)
  );
}

/**
 * The items of the other phase's blocks, by block id, that the shown phase
 * leaves out: folded by the compaction when the window now is shown, arrived
 * since when the window it found is.
 */
function hiddenByBlock(
  breakdown: GetContextBreakdownResult,
  phase: ContextMapPhase
): ReadonlyMap<string, number> {
  const other =
    phase === ContextMapPhase.After
      ? ContextMapPhase.Before
      : ContextMapPhase.After;
  const tag =
    phase === ContextMapPhase.After
      ? ContextMapItemCompaction.Summarized
      : ContextMapItemCompaction.Added;
  return new Map(
    phaseBlocks(breakdown, other).map((block) => [
      block.id,
      block.items.filter((item) => item.compaction === tag).length,
    ])
  );
}

/**
 * A block's items, with repeats of one label (a file read again and again)
 * gathered under it. An item named like its block shares the block's name.
 */
function blockNode(block: ContextMapBlock, hiddenItems: number): MapNode {
  const name = blockLabel(block);
  const byLabel = new Map<string, MapNode[]>();
  block.items.forEach((item, index) => {
    const node: MapNode = {
      id: `${block.id}#${index}`,
      label: item.label === block.label ? name : localName(item.label),
      kind: block.kind,
      tokens: item.tokens,
      children: [],
      turn: item.turn,
      compaction: item.compaction,
      hiddenItems: 0,
    };
    byLabel.set(node.label, [...(byLabel.get(node.label) ?? []), node]);
  });
  const parts = [...byLabel].map(([label, repeats]): MapNode =>
    repeats.length === 1
      ? repeats[0]
      : {
          id: `${block.id}@${label}`,
          label: getI18n().t('common:contextMap.repeats', {
            label,
            count: repeats.length,
          }),
          kind: block.kind,
          tokens: sumTokens(repeats),
          children: repeats,
          hiddenItems: 0,
        }
  );
  return {
    id: block.id,
    label: name,
    kind: block.kind,
    tokens: sumTokens(parts),
    children: parts,
    hiddenItems,
  };
}

/**
 * The level every view drills down from. After the compaction it is the
 * window: one tile per block kind, then the room left. Before it, it is the
 * conversation the compaction found and nothing else: the transcript records
 * neither the system prompt nor the room that was left, so the blocks fill
 * the map at their own scale. A kind split into one block per tool, server,
 * or summary always gathers its blocks under the kind's tile, so the path to
 * one of them stays the same as siblings come and go.
 */
export function buildContextTree(
  breakdown: GetContextBreakdownResult,
  phase: ContextMapPhase
): MapNode {
  const hidden = hiddenByBlock(breakdown, phase);
  const blocks = phaseBlocks(breakdown, phase).map((block) =>
    blockNode(block, hidden.get(block.id) ?? 0)
  );
  const groups = BLOCK_KIND_ORDER.flatMap((kind): MapNode[] => {
    const ofKind = blocks.filter((block) => block.kind === kind);
    if (ofKind.length === 0 || !GROUPED_BLOCK_KINDS.has(kind)) return ofKind;
    return [
      {
        id: `kind:${kind}`,
        label: kindLabel(kind),
        kind,
        tokens: sumTokens(ofKind),
        children: ofKind,
        hiddenItems: sumHidden(ofKind),
      },
    ];
  });
  const free =
    phase === ContextMapPhase.After
      ? breakdown.contextBudget - sumTokens(groups)
      : 0;
  const children: MapNode[] =
    free > 0
      ? [
          ...groups,
          {
            id: FREE_NODE_ID,
            label: kindLabel(ContextMapSyntheticKind.Free),
            kind: ContextMapSyntheticKind.Free,
            tokens: free,
            children: [],
            hiddenItems: 0,
          },
        ]
      : groups;
  return {
    id: ROOT_NODE_ID,
    label:
      phase === ContextMapPhase.After
        ? kindLabel(ContextMapSyntheticKind.Window)
        : getI18n().t('common:contextMap.found'),
    kind: ContextMapSyntheticKind.Window,
    tokens: sumTokens(children),
    children,
    hiddenItems: sumHidden(groups),
  };
}

function fold(node: MapNode, small: readonly MapNode[]): MapNode {
  return {
    id: `${node.id}~folded`,
    label: getI18n().t('common:contextMap.smaller', { count: small.length }),
    kind: ContextMapSyntheticKind.Folded,
    tokens: sumTokens(small),
    children: small,
    hiddenItems: sumHidden(small),
  };
}

/**
 * On the map, the tail from the first tile too cramped to hold a label folds
 * into one tile (which drills down like any other) until every tile has
 * room. The largest part always stays a tile of its own: a fold of every
 * part would open onto the same fold again.
 */
function fittingMap(
  node: MapNode,
  ranked: readonly MapNode[],
  geometry: ContextMapGeometry
): Level['map'] {
  const parts = ranked.filter((child) => !isFree(child));
  const free = ranked.filter(isFree);
  let kept = parts.length;
  for (;;) {
    const tiles =
      kept < parts.length
        ? [...parts.slice(0, kept), fold(node, parts.slice(kept)), ...free]
        : [...ranked];
    const rects = layoutTreemap(
      tiles.map((tile) => tile.tokens),
      geometry.mapCols,
      geometry.mapRows
    );
    const cramped = tiles.findIndex(
      (tile, index) =>
        !isFree(tile) &&
        (rects[index].w < MIN_TILE_COLUMNS || rects[index].h < MIN_TILE_ROWS)
    );
    if (cramped < 0) return { tiles, rects };
    // A cramped fold takes in the tile before it; a fold holds at least two.
    const next = Math.min(
      cramped < kept ? cramped : kept - 1,
      parts.length - 2
    );
    if (next < 1) return undefined;
    kept = next;
  }
}

function levelOf(node: MapNode, geometry: ContextMapGeometry): Level {
  const ranked = [...node.children].sort(
    (a, b) => Number(isFree(a)) - Number(isFree(b)) || b.tokens - a.tokens
  );
  return { ranked, map: fittingMap(node, ranked, geometry) };
}

function tokensById(
  node: MapNode,
  into = new Map<string, number>()
): Map<string, number> {
  into.set(node.id, node.tokens);
  for (const child of node.children) tokensById(child, into);
  return into;
}

/**
 * Whether the transcript never records the block: the kinds sent with each
 * request, and the personal instructions the system prompt carries. The
 * window the latest compaction found, read from the transcript, has none.
 */
export function isUnrecordedBlock(
  block: Pick<ContextMapBlock, 'id' | 'kind'>
): boolean {
  return (
    UNRECORDED_BLOCK_KINDS.has(block.kind) ||
    block.id === SYSTEM_INSTRUCTIONS_BLOCK_ID
  );
}

/**
 * Context at the end of each turn: everything that had arrived by then, on
 * the window the latest compaction found up to its turn and the window now
 * from it on. The transcript records no system prompt or tool schema, so
 * the before view has none; today's stand as the floor of both sides, so
 * the compaction reads as the drop it was rather than as their arrival.
 */
export function growthSeries(
  breakdown: GetContextBreakdownResult
): GrowthSeries {
  const now = blocksOf(breakdown);
  const found = readableMap(breakdown)?.compaction?.before;
  const items = now.flatMap((block) => block.items);
  const compactionTurn = found
    ? items.reduce<number | undefined>(
        (first, item) =>
          item.compaction === ContextMapItemCompaction.Added &&
          item.turn !== undefined &&
          (first === undefined || item.turn < first)
            ? item.turn
            : first,
        undefined
      )
    : undefined;
  const beforeItems = [
    ...now.filter(isUnrecordedBlock),
    ...(found ?? []),
  ].flatMap((block) => block.items);
  const turns = [...items, ...beforeItems].reduce(
    (max, item) => Math.max(max, item.turn ?? 0),
    0
  );
  const byTurn = (series: readonly { turn?: number; tokens: number }[]) => {
    const sums = new Array<number>(turns + 1).fill(0);
    for (const item of series) sums[item.turn ?? 0] += item.tokens;
    return sums;
  };
  const before = byTurn(beforeItems);
  const after = byTurn(items);
  const values: number[] = [];
  let beforeSum = before[0];
  let afterSum = after[0];
  for (let turn = 1; turn <= turns; turn++) {
    beforeSum += before[turn];
    afterSum += after[turn];
    values.push(
      compactionTurn !== undefined && turn < compactionTurn
        ? beforeSum
        : afterSum
    );
  }
  return { values, compactionTurn };
}

/**
 * Turns until `free` runs out at the pace of the recent turns since the
 * latest compaction; undefined while that pace is too new, flat, or slow to
 * mean anything.
 */
export function projectFill(
  growth: GrowthSeries,
  free: number
): Projection | undefined {
  const { values, compactionTurn = 1 } = growth;
  const span = Math.min(RECENT_TURNS, values.length - compactionTurn);
  if (span < MIN_PACE_TURNS) return undefined;
  const last = values.length - 1;
  const pace = (values[last] - values[last - span]) / span;
  if (pace <= 0 || free <= 0) return undefined;
  const turns = Math.ceil(free / pace);
  return turns <= MAX_PROJECTED_TURNS ? { turns, pace } : undefined;
}

function compactionStats(
  breakdown: GetContextBreakdownResult
): CompactionStats | undefined {
  const compaction = readableMap(breakdown)?.compaction;
  if (!compaction) return undefined;
  const { createdAt, removedCount, before, producedTokens } = compaction;
  return {
    createdAt,
    removedCount,
    foundTokens: mapTokens(before),
    producedTokens,
  };
}

/** Takes in a fresh breakdown, remembering the last one that differed. */
export function advanceFeed(
  feed: ContextFeed | undefined,
  next: GetContextBreakdownResult
): ContextFeed {
  if (feed && isEqual(feed.current, next)) return feed;
  return { current: next, previous: feed?.current };
}

/**
 * One frame of the map. `trail` (node ids below the root) and `selectedId`
 * are what the user last chose; whatever of them the breakdown no longer
 * holds falls away, so a refresh never strands the view.
 */
export function buildContextMapView({
  feed,
  phase,
  trail,
  selectedId,
  geometry,
  stale,
}: {
  feed: ContextFeed;
  phase: ContextMapPhase;
  trail: readonly string[];
  selectedId?: string;
  geometry: ContextMapGeometry;
  /** Whether refreshes have failed since `feed.current` arrived. */
  stale: boolean;
}): ContextMapView {
  const breakdown = feed.current;
  const compaction = compactionStats(breakdown);
  const shownPhase = compaction ? phase : ContextMapPhase.After;
  const root = buildContextTree(breakdown, shownPhase);
  const path = [root];
  let level = levelOf(root, geometry);
  for (const id of trail) {
    // A fold exists only among the map's tiles and a tile the map folds away
    // only among the ranked children, so a path opened in either mode
    // survives the switch to the other.
    const next = [...(level.map?.tiles ?? []), ...level.ranked].find(
      (tile) => tile.id === id && tile.children.length > 0
    );
    if (!next) break;
    path.push(next);
    level = levelOf(next, geometry);
  }
  const { tiles, rects } =
    !geometry.list && level.map
      ? level.map
      : { tiles: level.ranked, rects: [] };
  const growth = growthSeries(breakdown);
  return {
    breakdown,
    phase: shownPhase,
    trail: path,
    tiles,
    selected:
      tiles.length > 0
        ? Math.max(
            0,
            tiles.findIndex((tile) => tile.id === selectedId)
          )
        : undefined,
    rects,
    previous:
      feed.previous && tokensById(buildContextTree(feed.previous, shownPhase)),
    growth,
    // The pace and room left describe the window now, not the one compaction found.
    projection:
      shownPhase === ContextMapPhase.After
        ? projectFill(
            growth,
            Math.max(0, breakdown.contextBudget - breakdown.usedTokens)
          )
        : undefined,
    compaction,
    geometry: {
      ...geometry,
      mapFits: geometry.mapFits && level.map !== undefined,
      list: geometry.list || !level.map,
    },
    stale,
  };
}
