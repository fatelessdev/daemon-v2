import {
  ContextMapBlockKind,
  ContextMapItemCompaction,
} from '@factory/droid-sdk-core/protocol/droid';

import { formatPercent } from '@/commands/contextUtils';
import { getThemedColors } from '@/components/chat/themedColors';
import {
  CARD_GAP_COLUMNS,
  WARNING_SHARE,
} from '@/components/context-map/constants';
import {
  ContextMapChromeRow,
  ContextMapPhase,
  ContextMapSyntheticKind,
} from '@/components/context-map/enums';
import { isFree, kindLabel } from '@/components/context-map/model';
import type {
  ContextMapPalette,
  ContextMapView,
  MapNode,
  MapNodeKind,
  Span,
} from '@/components/context-map/types';
import { MC_COLORS } from '@/components/mission-control/constants';
import { getI18n } from '@/i18n';
import { getThemeEngine } from '@/theme/ThemeEngine';
import { SYSTEM_PROMPT_TOKENS } from '@/utils/constants';
import {
  computeContextPercentage,
  contextPercentageFromRatio,
} from '@/utils/contextUsage';
import {
  displayWidth,
  padEndByDisplayWidth,
  splitGraphemes,
  truncateEndByDisplayWidth,
} from '@/utils/displayWidth';
import { formatRelativeTime } from '@/utils/formatRelativeTime';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import { formatCompactNumber } from '@/utils/tokenFormatting';

type Row = Span[];

type ChromePainter = (
  view: ContextMapView,
  palette: ContextMapPalette,
  width: number
) => Row;

/** Box-drawing junctions, indexed by gutter neighbours: up 1, down 2, left 4, right 8. */
const JUNCTIONS = ' │││─┘┐┤─└┌├─┴┬┼';

const SPARKS = '▁▂▃▄▅▆▇█';

const SEPARATOR = ' · ';

/** Where to manage the kinds the user can trim. */
const KIND_HINT_KEYS: Partial<Record<MapNodeKind, string>> = {
  [ContextMapBlockKind.Mcp]: 'common:contextMap.hint.mcp',
  [ContextMapBlockKind.Skills]: 'common:contextMap.hint.skills',
  [ContextMapBlockKind.Agents]: 'common:contextMap.hint.agents',
};

/** The theme's colors for the map, under its active appearance. */
export function contextMapPalette(): ContextMapPalette {
  const colors = getThemedColors();
  return {
    ...getThemeEngine().getContextMapColors(),
    text: colors.text.primary,
    muted: colors.text.muted,
    faint: MC_COLORS.ghost,
    accent: colors.primary,
    warning: colors.warning,
    key: colors.text.helpKey,
  };
}

/** The background of a filled tile; free space is textured, not filled. */
function toneOf(
  palette: ContextMapPalette,
  tile: MapNode,
  selected = false
): string | undefined {
  if (
    tile.kind === ContextMapSyntheticKind.Free ||
    tile.kind === ContextMapSyntheticKind.Window
  ) {
    return undefined;
  }
  return (selected ? palette.selectedTile : palette.tile)[tile.kind];
}

function push(row: Row, span: Span): void {
  if (span.text === '') return;
  const last = row[row.length - 1];
  if (
    last &&
    last.color === span.color &&
    last.backgroundColor === span.backgroundColor &&
    last.bold === span.bold
  ) {
    last.text += span.text;
  } else {
    row.push({ ...span });
  }
}

function spansWidth(spans: readonly Span[]): number {
  return spans.reduce((sum, span) => sum + displayWidth(span.text), 0);
}

/** A label led by a path, and what follows it (such as a repeat count). */
const LEADING_PATH = /^(\S*[\\/]\S*)(.*)$/s;

/** `text` cut from the start to `width`, behind an ellipsis. */
function truncateStart(text: string, width: number): string {
  const graphemes = splitGraphemes(text);
  let tail = '';
  let used = 1;
  for (let i = graphemes.length - 1; i >= 0; i--) {
    used += displayWidth(graphemes[i]);
    if (used > width) break;
    tail = graphemes[i] + tail;
  }
  return `…${tail}`;
}

/**
 * `label` cut to `width`. Names cut from the end, but a leading path cuts
 * from its start so the file name, and anything after it, stays in view.
 */
function clip(label: string, width: number): string {
  const path =
    displayWidth(label) > width ? LEADING_PATH.exec(label) : undefined;
  const room = path ? width - displayWidth(path[2]) : 0;
  return path && room >= 2
    ? `${truncateStart(path[1], room)}${path[2]}`
    : truncateEndByDisplayWidth(label, width);
}

function fit(label: string, width: number): string {
  return padEndByDisplayWidth(clip(label, width), width);
}

/** `left` cut to `width`, with `right` flush right when both fit. */
function line(
  width: number,
  left: readonly Span[],
  right: readonly Span[] = []
): Row {
  const rightWidth = spansWidth(right);
  const room =
    rightWidth > 0 && spansWidth(left) + 1 + rightWidth <= width
      ? width - rightWidth
      : width;
  const row: Row = [];
  let used = 0;
  for (const span of left) {
    const text = truncateEndByDisplayWidth(span.text, room - used);
    push(row, { ...span, text });
    used += displayWidth(text);
    if (used >= room) break;
  }
  push(row, { text: ' '.repeat(room - used) });
  if (room < width) for (const span of right) push(row, span);
  return row;
}

function blank(width: number): Row {
  return line(width, []);
}

/** The first of `candidates`, longest first, that fits beside `left`. */
function lineFitting(
  width: number,
  left: readonly Span[],
  candidates: readonly (readonly Span[])[]
): Row {
  const room = width - spansWidth(left) - 1;
  return line(
    width,
    left,
    candidates.find((spans) => spansWidth(spans) <= room)
  );
}

const tokens = formatCompactNumber;

function tokenCount(count: number): string {
  return getI18n().t('common:contextMap.tokens', {
    count,
    tokens: tokens(count),
  });
}

function turnsToFull(turns: number): string {
  return getI18n().t('common:contextMap.turnsToFull', { count: turns });
}

function pace(tokensPerTurn: number): string {
  return getI18n().t('common:contextMap.pace', {
    tokens: tokens(tokensPerTurn),
  });
}

/** Tokens `node` gained since the previous differing breakdown. */
function growthOf(view: ContextMapView, node: MapNode): number {
  if (!view.previous) return 0;
  if (node.kind === ContextMapSyntheticKind.Folded) {
    return node.children.reduce(
      (sum, child) => sum + Math.max(0, growthOf(view, child)),
      0
    );
  }
  return node.tokens - (view.previous.get(node.id) ?? 0);
}

function usedTokens(view: ContextMapView): number {
  const root = view.trail[0];
  return root.tokens - (root.children.find(isFree)?.tokens ?? 0);
}

export function paintHeader(
  view: ContextMapView,
  palette: ContextMapPalette,
  width: number
): Row {
  const { t } = getI18n();
  const { breakdown } = view;
  const used = usedTokens(view);
  // The window found has no budget: only the conversation was recorded.
  const before = view.phase === ContextMapPhase.Before;
  const usage = before
    ? tokens(used)
    : `${tokens(used)}/${tokens(breakdown.contextBudget)} (${formatPercent(used, breakdown.contextBudget)})`;
  const title: Span = {
    text: t('common:contextMap.title'),
    bold: true,
    color: palette.text,
  };
  const left: Span[] = [
    title,
    {
      text: `  ${sanitizeTerminalDisplayText(breakdown.modelDisplayName, { stripSgr: true })}${SEPARATOR}`,
      color: palette.muted,
    },
    {
      text: usage,
      color:
        !before && used >= breakdown.contextBudget * WARNING_SHARE
          ? palette.warning
          : palette.text,
    },
  ];
  if (view.stale) {
    // The only sign the map stopped updating, so it outranks the model name
    // and usage: on a narrow header they are what gets cut.
    const long: Span = {
      text: `  ${t('common:contextMap.header.stale')}`,
      color: palette.warning,
    };
    const short: Span = {
      text: `  ${t('common:contextMap.header.staleShort')}`,
      color: palette.warning,
    };
    const rest = left.slice(1);
    return line(
      width,
      spansWidth([title, long, ...rest]) <= width
        ? [title, long, ...rest]
        : [title, short, ...rest]
    );
  }
  const meter =
    breakdown.lastCallCompactionTokens === undefined
      ? undefined
      : computeContextPercentage({
          lastTokenUsage: breakdown.lastCallCompactionTokens,
          tokenLimit: breakdown.contextBudget,
          systemPromptTokens: SYSTEM_PROMPT_TOKENS,
        });
  // A call whose counts the proxy withheld reports only its share.
  const ratioMeter =
    meter === undefined && breakdown.contextUsageRatio !== undefined
      ? contextPercentageFromRatio(breakdown.contextUsageRatio)
      : undefined;
  // The meter reads the latest request, so it only describes the window now.
  const status: { texts: string[]; color: string } = before
    ? {
        texts: [
          t('common:contextMap.header.before'),
          t('common:contextMap.header.beforeShort'),
        ],
        color: palette.muted,
      }
    : meter
      ? {
          texts: [
            t('common:contextMap.header.meter', {
              usage: tokens(meter.adjustedUsage),
              limit: tokens(meter.adjustedLimit),
              percent: meter.display,
            }),
            t('common:contextMap.header.meterShort', {
              percent: meter.display,
            }),
          ],
          color: palette.muted,
        }
      : ratioMeter
        ? {
            texts: [
              t('common:contextMap.header.meterRatio', {
                percent: ratioMeter.display,
              }),
              t('common:contextMap.header.meterShort', {
                percent: ratioMeter.display,
              }),
            ],
            color: palette.muted,
          }
        : {
            texts: [
              t('common:contextMap.header.meterPending'),
              t('common:contextMap.header.meterPendingShort'),
            ],
            color: palette.muted,
          };
  return lineFitting(
    width,
    left,
    status.texts.map((text) => [{ text, color: status.color }])
  );
}

export function paintCompaction(
  view: ContextMapView,
  palette: ContextMapPalette,
  width: number
): Row {
  const { t } = getI18n();
  const { compaction } = view;
  if (!compaction) {
    return line(width, [
      { text: t('common:contextMap.compaction.none'), color: palette.faint },
    ]);
  }
  // A factor below two says nothing the arrow does not.
  const factor =
    compaction.producedTokens > 0
      ? compaction.foundTokens / compaction.producedTokens
      : 0;
  const ratio =
    factor >= 2
      ? t('common:contextMap.compaction.ratio', { factor: Math.round(factor) })
      : '';
  const phase = (shown: ContextMapPhase, label: string): Span => ({
    text: label,
    color: view.phase === shown ? palette.accent : palette.muted,
    bold: view.phase === shown,
  });
  return lineFitting(
    width,
    [
      {
        text: t('common:contextMap.compaction.when', {
          relativeTime: formatRelativeTime(new Date(compaction.createdAt)),
        }),
        color: palette.text,
      },
      {
        text: `${SEPARATOR}${t('common:contextMap.compaction.summary', {
          count: compaction.removedCount,
          from: tokens(compaction.foundTokens),
          to: tokens(compaction.producedTokens),
        })}${ratio}`,
        color: palette.muted,
      },
    ],
    [
      [
        phase(ContextMapPhase.After, t('common:contextMap.compaction.now')),
        { text: ' / ', color: palette.faint },
        phase(ContextMapPhase.Before, t('common:contextMap.compaction.before')),
      ],
    ]
  );
}

export function paintBreadcrumb(
  view: ContextMapView,
  palette: ContextMapPalette,
  width: number
): Row {
  const { t } = getI18n();
  const level = view.trail[view.trail.length - 1];
  const right: Span[] = [
    {
      text: `${tokenCount(level.tokens)}${SEPARATOR}${t('common:contextMap.parts', { count: level.children.length })}`,
      color: palette.muted,
    },
  ];
  const crumbs = (labels: readonly string[], elided: boolean): Span[] => [
    ...(elided ? [{ text: '… › ', color: palette.faint }] : []),
    ...labels.flatMap((label, index): Span[] => [
      ...(index > 0 ? [{ text: ' › ', color: palette.faint }] : []),
      index === labels.length - 1
        ? { text: label, bold: true, color: palette.text }
        : { text: label, color: palette.muted },
    ]),
  ];
  const labels = view.trail.map((node) => node.label);
  let shown = crumbs(labels, false);
  for (
    let drop = 1;
    drop < labels.length && spansWidth(shown) > width;
    drop++
  ) {
    shown = crumbs(labels.slice(drop), true);
  }
  return line(width, shown, right);
}

export function paintGrowth(
  view: ContextMapView,
  palette: ContextMapPalette,
  width: number
): Row {
  const { t } = getI18n();
  const { values, compactionTurn } = view.growth;
  const label: Span = {
    text: `${t('common:contextMap.growth.label')} `,
    color: palette.muted,
  };
  if (values.length < 2) {
    return line(width, [
      label,
      { text: t('common:contextMap.growth.pending'), color: palette.faint },
    ]);
  }
  const { projection } = view;
  const stats = `  ${t('common:contextMap.turns', { count: values.length })}${
    projection
      ? `${SEPARATOR}${pace(projection.pace)}${SEPARATOR}${turnsToFull(projection.turns)}`
      : ''
  }`;
  const room = width - displayWidth(label.text);
  const statsShown = room - displayWidth(stats) >= 8 ? stats : '';
  const shown = Math.min(values.length, room - displayWidth(statsShown));
  const budget = view.breakdown.contextBudget;
  const row: Row = [label];
  values.slice(values.length - shown).forEach((value, index) => {
    const turn = values.length - shown + index + 1;
    const share = Math.min(1, value / budget);
    push(row, {
      text: SPARKS[Math.round(share * (SPARKS.length - 1))],
      color:
        share >= WARNING_SHARE
          ? palette.warning
          : compactionTurn !== undefined && turn < compactionTurn
            ? palette.faint
            : palette.accent,
    });
  });
  return line(width, [...row, { text: statsShown, color: palette.muted }]);
}

export function paintFooter(
  view: ContextMapView,
  palette: ContextMapPalette,
  width: number
): Row {
  const { t } = getI18n();
  const drilled = view.trail.length > 1;
  const hints: [string, string][] = [
    [view.geometry.list ? '↑↓' : '←↑↓→', t('common:contextMap.footer.move')],
    ['⏎', t('common:contextMap.footer.open')],
    [
      'esc',
      t(
        drilled
          ? 'common:contextMap.footer.back'
          : 'common:contextMap.footer.close'
      ),
    ],
  ];
  if (view.compaction) {
    hints.push([
      'tab',
      `${t('common:contextMap.compaction.now')}/${t('common:contextMap.compaction.before')}`,
    ]);
  }
  if (view.geometry.mapFits) {
    hints.push([
      'l',
      t(
        view.geometry.list
          ? 'common:contextMap.footer.map'
          : 'common:contextMap.footer.list'
      ),
    ]);
  }
  hints.push(['r', t('common:contextMap.footer.refresh')]);
  const spans = (count: number): Span[] =>
    hints
      .slice(0, count)
      .flatMap(([key, action], index): Span[] => [
        ...(index > 0 ? [{ text: SEPARATOR, color: palette.faint }] : []),
        { text: key, color: palette.key },
        { text: ` ${action}`, color: palette.muted },
      ]);
  let count = hints.length;
  while (count > 1 && spansWidth(spans(count)) > width) count -= 1;
  return line(width, spans(count));
}

/** Free space's dotted fill, staggered row to row. */
function freeTexture(x: number, y: number, width: number): string {
  let texture = '';
  for (let column = x; column < x + width; column++) {
    texture += (column + y) % 2 === 0 ? '·' : ' ';
  }
  return texture;
}

/** A tile's text rows: name over size, or both on one row when it is short. */
function tileLabels(
  view: ContextMapView,
  tile: MapNode,
  selected: boolean,
  inner: { w: number; h: number }
): string[] {
  if (inner.w < 3 || inner.h < 1) return [];
  const marker = ` ${selected ? '▶ ' : ''}`;
  const name = `${marker}${clip(tile.label, inner.w - displayWidth(marker))}`;
  const grew = growthOf(view, tile);
  const size = `${tokens(tile.tokens)}${grew > 0 && !isFree(tile) ? ` ▲${tokens(grew)}` : ''}`;
  if (inner.h >= 2) return [name, ` ${size}`];
  const both = `${name} ${size}`;
  return [displayWidth(both) <= inner.w ? both : name];
}

/**
 * The treemap: each tile a block of its kind's tone holding its name and
 * size, tiles split by box-drawing gutters (the right column and bottom row of
 * every tile not on the map's edge), and the selected tile framed in accent.
 */
export function paintMap(
  view: ContextMapView,
  palette: ContextMapPalette
): Row[] {
  const { mapCols: cols, mapRows: rows } = view.geometry;
  const { rects, tiles, selected } = view;
  const owner = new Int32Array(cols * rows).fill(-1);
  rects.forEach((rect, index) => {
    for (let y = rect.y; y < rect.y + rect.h; y++) {
      owner.fill(index, y * cols + rect.x, y * cols + rect.x + rect.w);
    }
  });
  const ownerAt = (x: number, y: number) =>
    x < 0 || y < 0 || x >= cols || y >= rows ? -1 : owner[y * cols + x];
  const inner = rects.map((rect) => ({
    w: rect.w - (rect.x + rect.w < cols ? 1 : 0),
    h: rect.h - (rect.y + rect.h < rows ? 1 : 0),
  }));
  const isGutter = (x: number, y: number) => {
    const index = ownerAt(x, y);
    return (
      index >= 0 &&
      (x >= rects[index].x + inner[index].w ||
        y >= rects[index].y + inner[index].h)
    );
  };
  const labels = tiles.map((tile, index) =>
    tileLabels(view, tile, index === selected, inner[index])
  );

  return Array.from({ length: rows }, (_, y) => {
    const row: Row = [];
    let x = 0;
    while (x < cols) {
      const index = ownerAt(x, y);
      if (index < 0) {
        push(row, { text: ' ' });
        x += 1;
      } else if (isGutter(x, y)) {
        const junction =
          (isGutter(x, y - 1) ? 1 : 0) +
          (isGutter(x, y + 1) ? 2 : 0) +
          (isGutter(x - 1, y) ? 4 : 0) +
          (isGutter(x + 1, y) ? 8 : 0);
        const framed = [
          index,
          ownerAt(x + 1, y),
          ownerAt(x, y + 1),
          ownerAt(x + 1, y + 1),
        ].some((neighbor) => neighbor === selected);
        push(row, {
          text: JUNCTIONS[junction],
          color: framed ? palette.accent : palette.faint,
        });
        x += 1;
      } else {
        const rect = rects[index];
        const tile = tiles[index];
        const width = inner[index].w;
        const label = truncateEndByDisplayWidth(
          labels[index][y - rect.y] ?? '',
          width
        );
        if (isFree(tile)) {
          const labelled =
            label && displayWidth(label) < width ? `${label} ` : label;
          push(row, { text: labelled, color: palette.muted });
          push(row, {
            text: freeTexture(x, y, width).slice(displayWidth(labelled)),
            color: palette.faint,
          });
        } else {
          const isSelected = index === selected;
          push(row, {
            text: padEndByDisplayWidth(label, width),
            color: palette.text,
            backgroundColor: toneOf(palette, tile, isSelected),
            bold: isSelected || undefined,
          });
        }
        x += width;
      }
    }
    return row;
  });
}

/** The shown level as a ranked list, scrolled to keep the selection in view. */
export function paintList(
  view: ContextMapView,
  palette: ContextMapPalette
): Row[] {
  const { mapCols: cols, mapRows: rows } = view.geometry;
  const { tiles, selected } = view;
  const level = view.trail[view.trail.length - 1];
  const start = Math.max(
    0,
    Math.min((selected ?? 0) - Math.floor(rows / 2), tiles.length - rows)
  );
  const bar = cols >= 56 ? Math.min(20, Math.floor(cols / 4)) : 0;
  const labelWidth = Math.max(1, cols - 2 - 3 - 9 - 7 - (bar ? bar + 1 : 0));
  return Array.from({ length: rows }, (_, offset) => {
    const index = start + offset;
    const tile = tiles[index];
    if (!tile) return blank(cols);
    const isSelected = index === selected;
    const share = level.tokens > 0 ? tile.tokens / level.tokens : 0;
    const filled = Math.round(share * bar);
    const grew = growthOf(view, tile) > 0 && !isFree(tile);
    return line(cols, [
      { text: isSelected ? '▶ ' : '  ', color: palette.accent },
      isFree(tile)
        ? { text: '░░', color: palette.faint }
        : { text: '██', color: toneOf(palette, tile) },
      {
        text: ` ${fit(tile.label, labelWidth)}`,
        color: palette.text,
        bold: isSelected || undefined,
      },
      { text: tokens(tile.tokens).padStart(7), color: palette.text },
      { text: grew ? ' ▲' : '  ', color: palette.warning },
      {
        text: formatPercent(tile.tokens, level.tokens).padStart(7),
        color: palette.muted,
      },
      ...(bar
        ? [
            { text: ' ' },
            { text: '█'.repeat(filled), color: toneOf(palette, tile) },
            { text: '·'.repeat(bar - filled), color: palette.faint },
          ]
        : []),
    ]);
  });
}

function compactionNote(
  view: ContextMapView,
  tile: MapNode
): string | undefined {
  const { t } = getI18n();
  if (tile.compaction === ContextMapItemCompaction.Summarized) {
    return t('common:contextMap.note.summarized');
  }
  if (tile.compaction === ContextMapItemCompaction.Added) {
    return t('common:contextMap.note.added');
  }
  if (tile.hiddenItems > 0) {
    return t(
      view.phase === ContextMapPhase.After
        ? 'common:contextMap.note.hiddenSummarized'
        : 'common:contextMap.note.hiddenAdded',
      { count: tile.hiddenItems }
    );
  }
  if (isFree(tile)) {
    return view.projection
      ? t('common:contextMap.note.projection', {
          turnsToFull: turnsToFull(view.projection.turns),
          pace: pace(view.projection.pace),
        })
      : t('common:contextMap.note.noProjection');
  }
  return undefined;
}

/** What the selected tile is, how big, and what fills it most. */
export function paintCard(
  view: ContextMapView,
  palette: ContextMapPalette,
  width: number,
  rows: number
): Row[] {
  if (rows <= 0) return [];
  const { t } = getI18n();
  const tile =
    view.selected === undefined ? undefined : view.tiles[view.selected];
  const lines: Row[] = [];
  if (tile) {
    const window = view.trail[0];
    const level = view.trail[view.trail.length - 1];
    const grew = growthOf(view, tile);
    const kind = kindLabel(tile.kind);
    lines.push(
      line(width, [
        isFree(tile)
          ? { text: '░░ ', color: palette.faint }
          : { text: '██ ', color: toneOf(palette, tile) },
        { text: clip(tile.label, width - 3), bold: true, color: palette.text },
      ]),
      line(width, [
        { text: tokenCount(tile.tokens), color: palette.text },
        ...(grew > 0 && !isFree(tile)
          ? [
              {
                text: `  ${t('common:contextMap.card.grew', { tokens: tokens(grew) })}`,
                color: palette.warning,
              },
            ]
          : []),
      ]),
      line(width, [
        {
          text: [
            view.phase === ContextMapPhase.After
              ? t('common:contextMap.card.ofWindow', {
                  percent: formatPercent(
                    tile.tokens,
                    view.breakdown.contextBudget
                  ),
                })
              : t('common:contextMap.card.ofLevel', {
                  percent: formatPercent(tile.tokens, window.tokens),
                  level: window.label,
                }),
            ...(level === window
              ? []
              : [
                  t('common:contextMap.card.ofLevel', {
                    percent: formatPercent(tile.tokens, level.tokens),
                    level: level.label,
                  }),
                ]),
          ].join(SEPARATOR),
          color: palette.muted,
        },
      ]),
      line(width, [
        {
          text: [
            ...(kind === tile.label ? [] : [kind]),
            ...(tile.children.length > 0
              ? [
                  t('common:contextMap.parts', {
                    count: tile.children.length,
                  }),
                ]
              : []),
            ...(tile.turn === undefined
              ? []
              : [t('common:contextMap.card.turn', { turn: tile.turn })]),
          ].join(SEPARATOR),
          color: palette.muted,
        },
      ])
    );
    const hintKey = KIND_HINT_KEYS[tile.kind];
    for (const note of [compactionNote(view, tile), hintKey && t(hintKey)]) {
      if (note) lines.push(line(width, [{ text: note, color: palette.faint }]));
    }
    const slots = rows - lines.length - 2;
    const largest =
      slots > 0
        ? [...tile.children].sort((a, b) => b.tokens - a.tokens).slice(0, slots)
        : [];
    if (largest.length > 0) {
      lines.push(
        blank(width),
        line(width, [
          { text: t('common:contextMap.card.largest'), color: palette.muted },
        ])
      );
      for (const child of largest) {
        const turn =
          child.turn === undefined
            ? ''
            : `${t('common:contextMap.card.turnShort', { turn: child.turn })} `;
        const size = ` ${turn}${tokens(child.tokens).padStart(6)}`;
        lines.push(
          line(width, [
            {
              text: `  ${fit(child.label, width - displayWidth(size) - 2)}`,
              color: palette.text,
            },
            { text: size, color: palette.muted },
          ])
        );
      }
    }
  }
  return Array.from(
    { length: rows },
    (_, index) => lines[index] ?? blank(width)
  );
}

/** Every row of the pane body, top to bottom. */
export function paintContextMap(
  view: ContextMapView,
  palette: ContextMapPalette
): Row[] {
  const { geometry } = view;
  const body = geometry.list
    ? paintList(view, palette)
    : paintMap(view, palette);
  const card = paintCard(view, palette, geometry.cardCols, geometry.cardRows);
  const chrome = (row: ContextMapChromeRow, paint: ChromePainter): Row[] =>
    geometry.chrome.has(row) ? [paint(view, palette, geometry.cols)] : [];
  return [
    ...chrome(ContextMapChromeRow.Header, paintHeader),
    ...chrome(ContextMapChromeRow.Compaction, paintCompaction),
    ...chrome(ContextMapChromeRow.Breadcrumb, paintBreadcrumb),
    ...(geometry.side
      ? body.map((row, index) => [
          ...row,
          { text: ' '.repeat(CARD_GAP_COLUMNS) },
          ...card[index],
        ])
      : [...body, ...card]),
    ...chrome(ContextMapChromeRow.Growth, paintGrowth),
    ...chrome(ContextMapChromeRow.Footer, paintFooter),
  ];
}
