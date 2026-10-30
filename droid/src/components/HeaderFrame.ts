import { findGitRoot } from '@factory/runtime/shell';

import { getSlashCommandCatalogSnapshot } from '@/commands/commandCatalogSnapshot';
import { isCliHostedActionAvailable } from '@/commands/deploymentAvailability';
import {
  DROID_HEADER_LOGO,
  DROID_HEADER_LOGO_MINI,
  HEADER_TOOLTIPS,
  HEADER_TOOLTIP_WEIGHTS,
  MISSION_HEADER_TOOLTIPS,
} from '@/components/chat/constants';
import { COLORS } from '@/components/chat/themedColors';
import { wrapTextToPhysicalRows } from '@/components/chat/wrapText';
import type {
  StartupHeaderSnapshot,
  StyledLine,
  TextStyle,
} from '@/components/types';
import {
  getCliVersion,
  getEnv,
  getRuntimeAuthConfig,
  isAirgapEnabled,
} from '@/environment';
import { areMissionsHidden } from '@/feature-flags/service';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { CHANGELOG_PAGE_URL } from '@/services/changelog/constants';
import type { ChangelogEntry } from '@/services/changelog/types';
import {
  getChangelog,
  hasChangelogCache,
  isChangelogDismissed,
} from '@/services/ChangelogService';
import { getMcpConfigPresenceSync } from '@/services/mcp/mcpConfigPresence';
import { getConnectedConnectorsCountSync } from '@/tools/executors/client/connectors/connected-count';
import { hasAgentsMdGuidelines } from '@/utils/agentsMdGuidelines';
import {
  displayWidth,
  singleCellTextWidth,
  sliceByDisplayWidth,
  splitGraphemes,
} from '@/utils/displayWidth';
import {
  L1_HINT_COPY,
  NO_REPORT_HINT_COPY,
} from '@/utils/getReadinessHint/constants';
import {
  getReadinessHintSync,
  markReadinessHintAsShown,
} from '@/utils/getReadinessHint/startup';
import { makeHyperlink } from '@/utils/hyperlinks';

const LEFT_MARGIN = 2;
/** Minimum terminal width to show the changelog column. */
const CHANGELOG_MIN_WIDTH = 100;
/** Minimum available width to use the full block-letter logo instead of mini. */
const FULL_LOGO_MIN_WIDTH = 58;
/** At or below this height, preserve the input/footer by using the compact header. */
const COMPACT_HEADER_MAX_HEIGHT = 24;
/** Probability the readiness hint replaces the random tooltip when one is available; keeps the regular rotation visible too. */
const READINESS_HINT_REPLACEMENT_PROBABILITY = 0.5;
const CHANGELOG_MAX_FEATURES = 5;
/** Max lines the "New features" section (header + bullets) may occupy. */
const CHANGELOG_MAX_FEATURE_LINES = 10;
const CHANGELOG_COLUMN_GUTTER = 3;
const MAX_CACHED_HEADER_SNAPSHOTS = 16;
const STATUS_ITEM_GAP = 2;

const headerSnapshotsByRoot = new Map<string, StartupHeaderSnapshot>();
const hintMarkedSnapshots = new WeakSet<StartupHeaderSnapshot>();

function getRandomTooltip(): string {
  const tooltips = areMissionsHidden()
    ? HEADER_TOOLTIPS.filter((tip) => !MISSION_HEADER_TOOLTIPS.includes(tip))
    : HEADER_TOOLTIPS;
  const totalWeight = tooltips.reduce(
    (sum, tip) => sum + (HEADER_TOOLTIP_WEIGHTS[tip] ?? 1),
    0
  );
  let randomWeight = Math.random() * totalWeight;
  for (const tip of tooltips) {
    randomWeight -= HEADER_TOOLTIP_WEIGHTS[tip] ?? 1;
    if (randomWeight < 0) return tip;
  }
  return tooltips[tooltips.length - 1];
}

function isL1HintCriterion(
  criterionId: string
): criterionId is keyof typeof L1_HINT_COPY {
  return Object.hasOwn(L1_HINT_COPY, criterionId);
}

/**
 * The header paints repeatedly for the same repository (the raw startup shell,
 * the Ink handoff repaint, transcript/detail surfaces), and every paint within
 * a repository must produce identical bytes. Anything randomized or hydrated
 * over time (tooltip choice, readiness-hint roll, indicator counts, airgap
 * suffix) is therefore resolved once per resolved git root and working
 * directory, and reused. MCP presence differs per working directory inside one
 * repository, so a mount after the working-directory flow chdir()s resolves a
 * fresh snapshot instead of reporting the previous directory's state.
 */
function getStartupHeaderSnapshot(
  gitRoot?: string | null
): StartupHeaderSnapshot {
  const resolvedGitRoot =
    gitRoot === undefined ? findGitRoot(getAgentWorkingDirectory()) : gitRoot;
  const cacheKey = `${resolvedGitRoot ?? ''}\0${getAgentWorkingDirectory()}`;
  const cached = headerSnapshotsByRoot.get(cacheKey);
  if (cached) {
    // The raw startup shell can paint before flags resolve, when
    // `hide_missions` still reads its default. Once the gate hides Missions, a
    // Missions tip frozen by that paint is re-rolled for every later paint.
    if (
      !areMissionsHidden() ||
      !MISSION_HEADER_TOOLTIPS.includes(cached.tooltip)
    ) {
      return cached;
    }
    const reconciled = { ...cached, tooltip: getRandomTooltip() };
    headerSnapshotsByRoot.set(cacheKey, reconciled);
    return reconciled;
  }

  const hint = getReadinessHintSync(resolvedGitRoot);
  const replaceWithReadinessHint =
    hint !== null && Math.random() < READINESS_HINT_REPLACEMENT_PROBABILITY;
  let tooltip: string;
  let surfacedHint: StartupHeaderSnapshot['surfacedHint'] = null;
  if (!replaceWithReadinessHint) {
    tooltip = getRandomTooltip();
  } else if (hint.kind === 'gap') {
    const copy = isL1HintCriterion(hint.criterionId)
      ? L1_HINT_COPY[hint.criterionId]
      : undefined;
    // A newly-added criterion may not have copy yet.
    if (copy === undefined) {
      tooltip = getRandomTooltip();
    } else {
      tooltip = copy;
      surfacedHint = hint;
    }
  } else {
    tooltip = NO_REPORT_HINT_COPY;
    surfacedHint = hint;
  }

  const snapshot: StartupHeaderSnapshot = {
    tooltip,
    surfacedHint,
    skillsCount: getSlashCommandCatalogSnapshot().skillsCount,
    mcpInfo: getMcpConfigPresenceSync(resolvedGitRoot),
    // Hosted connectors are unavailable in airgap and customer deployments.
    connectors: isCliHostedActionAvailable(getRuntimeAuthConfig)
      ? { count: getConnectedConnectorsCountSync() }
      : null,
    hasAgentsMdGuidelines: hasAgentsMdGuidelines({ gitRoot: resolvedGitRoot }),
    airgapSuffix: isAirgapEnabled() ? ' - Airgap' : '',
  };
  headerSnapshotsByRoot.set(cacheKey, snapshot);
  while (headerSnapshotsByRoot.size > MAX_CACHED_HEADER_SNAPSHOTS) {
    const oldestKey = headerSnapshotsByRoot.keys().next().value;
    if (oldestKey === undefined) break;
    headerSnapshotsByRoot.delete(oldestKey);
  }
  return snapshot;
}

/**
 * Marks the snapshot's surfaced readiness hint as shown, once per snapshot.
 * A hint the roll skipped stays eligible for a future launch.
 */
export function markStartupHeaderHintAsShown(
  snapshot: StartupHeaderSnapshot
): void {
  if (snapshot.surfacedHint === null || hintMarkedSnapshots.has(snapshot)) {
    return;
  }
  hintMarkedSnapshots.add(snapshot);
  markReadinessHintAsShown(snapshot.surfacedHint);
}

interface HeaderCell {
  char: string;
  style: TextStyle | undefined;
}

function createGrid(width: number, height: number): HeaderCell[][] {
  return Array.from({ length: height }, () =>
    Array.from({ length: width }, (): HeaderCell => ({
      char: ' ',
      style: undefined,
    }))
  );
}

function drawText(
  grid: HeaderCell[][],
  row: number,
  col: number,
  text: string,
  style: TextStyle | undefined
): void {
  if (row < 0 || row >= grid.length) return;
  let column = col;
  const graphemes =
    singleCellTextWidth(text) === undefined ? splitGraphemes(text) : text;
  for (const char of graphemes) {
    if (column >= grid[row].length) break;
    const charWidth = displayWidth(char);
    if (column >= 0) {
      grid[row][column] = { char, style };
      for (
        let offset = 1;
        offset < charWidth && column + offset < grid[row].length;
        offset++
      ) {
        grid[row][column + offset] = { char: '', style };
      }
    }
    column += charWidth;
  }
}

function drawMultiline(
  grid: HeaderCell[][],
  startRow: number,
  startCol: number,
  lines: string[],
  style: TextStyle
): void {
  for (let row = 0; row < lines.length; row++) {
    drawText(grid, startRow + row, startCol, lines[row], style);
  }
}

/** Merges adjacent cells that share a style object into one segment. */
function gridToLines(grid: HeaderCell[][]): StyledLine[] {
  return grid.map((row) => {
    const line: StyledLine = [];
    let currentStyle = row[0]?.style;
    let currentText = '';
    const flush = () => {
      if (!currentText) return;
      line.push({ text: currentText, style: currentStyle });
      currentText = '';
    };
    for (const cell of row) {
      if (cell.char === '') continue;
      if (cell.style !== currentStyle) {
        flush();
        currentStyle = cell.style;
      }
      currentText += cell.char;
    }
    flush();
    return line;
  });
}

function lineWidth(line: StyledLine): number {
  return line.reduce((sum, segment) => sum + displayWidth(segment.text), 0);
}

function estimateWrappedLines(text: string, width: number): number {
  if (width <= 0) return 1;
  return Math.ceil((text.length + 2) / width); // +2 for "• " prefix
}

function shouldTruncateLastFeature(
  features: string[],
  columnWidth: number
): boolean {
  // 1 line for "New features" header + lines for each bullet
  let totalLines = 1;
  for (const feature of features) {
    totalLines += estimateWrappedLines(feature, columnWidth);
  }
  return totalLines > CHANGELOG_MAX_FEATURE_LINES;
}

function renderChangelogLines({
  changelog,
  columnWidth,
  airgapSuffix,
  t,
}: {
  changelog: ChangelogEntry;
  columnWidth: number;
  airgapSuffix: string;
  t: (key: string) => string;
}): StyledLine[] {
  const title: TextStyle = { bold: true, color: COLORS.asciiArt };
  const primary: TextStyle = { bold: true, color: COLORS.text.primary };
  const secondary: TextStyle = { color: COLORS.text.secondary };
  const dim: TextStyle = { dim: true };
  const cliVersion = getCliVersion();
  const version = cliVersion ? `v${cliVersion}` : changelog.version;
  const versionText = ` ${version}${airgapSuffix}`;
  const dismissText = t('header.dismissChangelog');
  const gap = Math.max(
    1,
    columnWidth -
      displayWidth(`Changelog${versionText}`) -
      displayWidth(dismissText)
  );
  const lines: StyledLine[] = [
    [],
    [
      { text: makeHyperlink('Changelog', CHANGELOG_PAGE_URL), style: title },
      { text: `${versionText}${' '.repeat(gap)}`, style: primary },
      { text: dismissText, style: dim },
    ],
    [],
    [{ text: t('header.newFeatures'), style: title }],
  ];

  const features = changelog.features.slice(0, CHANGELOG_MAX_FEATURES);
  const truncateLast = shouldTruncateLastFeature(features, columnWidth);
  for (let index = 0; index < features.length; index++) {
    const feature = features[index];
    let wrapped = wrapTextToPhysicalRows(`• ${feature}`, columnWidth);
    if (index === features.length - 1 && truncateLast) {
      wrapped = wrapped.slice(0, 1);
      if (displayWidth(wrapped[0]) >= columnWidth) {
        wrapped[0] = `${sliceByDisplayWidth(wrapped[0], columnWidth - 1).slice}…`;
      }
    }
    const dashIndex = feature.indexOf(' - ');
    for (let lineIndex = 0; lineIndex < wrapped.length; lineIndex++) {
      const line = wrapped[lineIndex];
      if (dashIndex < 0) {
        lines.push([{ text: line, style: primary }]);
        continue;
      }
      if (lineIndex > 0) {
        lines.push([{ text: line, style: secondary }]);
        continue;
      }
      const titleLength = `• ${feature.slice(0, dashIndex)}`.length;
      lines.push([
        { text: line.slice(0, titleLength), style: primary },
        { text: line.slice(titleLength), style: secondary },
      ]);
    }
  }

  const seeMoreLabel = 'See more →';
  const clickHint = ` ${t('header.cmdClickHint')}`;
  const totalWidth = displayWidth(seeMoreLabel) + displayWidth(clickHint);
  lines.push(
    [],
    [
      {
        text: ' '.repeat(
          Math.max(0, Math.floor((columnWidth - totalWidth) / 2))
        ),
      },
      { text: makeHyperlink(seeMoreLabel, CHANGELOG_PAGE_URL), style: title },
      { text: clickHint, style: dim },
    ]
  );
  return lines;
}

/**
 * The one layout of the startup header: logo, tip, shortcuts, status
 * indicators, and the changelog column when the terminal is wide enough.
 * Both the raw startup shell and the Ink header render these rows, so the
 * handoff between them cannot move a single cell.
 */
export function renderStartupHeaderLines({
  width,
  height,
  t,
}: {
  width: number;
  height: number;
  t: (key: string) => string;
}): { lines: StyledLine[]; snapshot: StartupHeaderSnapshot } {
  const snapshot = getStartupHeaderSnapshot();
  const logo: TextStyle = { color: COLORS.headerLogo, bold: true };
  const dim: TextStyle = { color: COLORS.text.secondary };
  const dimBold: TextStyle = { color: COLORS.text.secondary, bold: true };
  const boxLabel: TextStyle = { color: COLORS.text.primary, bold: true };
  const devTag: TextStyle = { color: COLORS.asciiArt, bold: true };
  const statusOk: TextStyle = { color: COLORS.statusActive };
  const statusFail: TextStyle = { color: COLORS.error };

  const isHeightCompact = height <= COMPACT_HEADER_MAX_HEIGHT;
  // Changelog visibility is mutable (Ctrl+J dismisses/restores it), unlike
  // the handoff invariants frozen in the snapshot.
  const changelog = getChangelog();
  const showChangelog = width >= CHANGELOG_MIN_WIDTH && changelog !== undefined;
  const leftColWidth = showChangelog ? Math.floor(width * 0.55) : width;
  const rightColWidth = showChangelog ? width - leftColWidth : 0;

  const logoLines =
    !isHeightCompact && leftColWidth >= FULL_LOGO_MIN_WIDTH
      ? DROID_HEADER_LOGO
      : DROID_HEADER_LOGO_MINI;
  const isDev = !getEnv().isProductionTier;
  const cliVersion = getCliVersion();
  const showVersion = !showChangelog && !!cliVersion;
  // logo + gap + [DEV] + version + TIP + gap + 2 shortcut lines + gap + status
  const contentRows =
    logoLines.length + 2 + (isDev ? 1 : 0) + (showVersion ? 2 : 0) + 5;
  const grid = createGrid(leftColWidth, contentRows);
  const centerIn = (text: string): number =>
    Math.max(0, Math.floor((leftColWidth - displayWidth(text)) / 2));

  const logoRow = 0;
  const logoCol = centerIn(logoLines[0]);
  drawMultiline(grid, logoRow, logoCol, logoLines, logo);

  const logoWidth = displayWidth(logoLines[0]);
  const centerUnderLogo = (text: string): number =>
    logoCol + Math.max(0, Math.floor((logoWidth - displayWidth(text)) / 2));
  let nextRow = logoRow + logoLines.length + 1;

  if (isDev) {
    const devText = t('header.devIndicator');
    drawText(grid, nextRow, centerUnderLogo(devText), devText, devTag);
    nextRow++;
  }

  if (showVersion) {
    const versionText = `v${cliVersion}${snapshot.airgapSuffix}`;
    // Show the changelog hint next to the version when the column is hidden.
    if (
      width >= CHANGELOG_MIN_WIDTH &&
      isChangelogDismissed() &&
      hasChangelogCache()
    ) {
      const hintText = ` (${t('header.viewChangelog')})`;
      const fullCol = centerUnderLogo(`${versionText}${hintText}`);
      drawText(grid, nextRow, fullCol, versionText, dimBold);
      drawText(
        grid,
        nextRow,
        fullCol + displayWidth(versionText),
        hintText,
        dim
      );
    } else {
      drawText(
        grid,
        nextRow,
        centerUnderLogo(versionText),
        versionText,
        dimBold
      );
    }
    nextRow += 2;
  }

  const tipText = `${t('header.tip')} ${snapshot.tooltip}`;
  const maxTipLength = leftColWidth - LEFT_MARGIN * 2;
  const tipDisplay =
    displayWidth(tipText) > maxTipLength
      ? `${sliceByDisplayWidth(tipText, maxTipLength - 1).slice}…`
      : tipText;
  drawText(grid, nextRow, centerIn(tipDisplay), tipDisplay, boxLabel);
  nextRow += 2;

  const shortcutsLine1 = t('header.shortcutsLine1');
  drawText(grid, nextRow, centerIn(shortcutsLine1), shortcutsLine1, dim);
  nextRow++;
  const shortcutsLine2 = t('header.shortcutsLine2');
  drawText(grid, nextRow, centerIn(shortcutsLine2), shortcutsLine2, dim);
  nextRow += 2;

  // Status line: Skills (N) ✓  MCPs (N) ✓  Connectors (N) ✓  AGENTS.md ✓
  const checkMark = ' ✓';
  const crossMark = ' ✗';
  // A null count is still loading: show a pending count and no indicator.
  const countIndicator = (count: number | null): string =>
    count === null ? '' : count > 0 ? checkMark : crossMark;
  const mcpHealthy = !snapshot.mcpInfo.hasError && snapshot.mcpInfo.count > 0;
  const statusItems: Array<{
    label: string;
    labelStyle: TextStyle;
    indicator: string;
  }> = [
    {
      label: `${t('header.skillsLabel')} (${snapshot.skillsCount ?? '…'})`,
      labelStyle: dimBold,
      indicator: countIndicator(snapshot.skillsCount),
    },
    {
      label: snapshot.mcpInfo.hasError
        ? `${t('header.mcpsLabel')} (!)`
        : `${t('header.mcpsLabel')} (${snapshot.mcpInfo.count})`,
      labelStyle: snapshot.mcpInfo.hasError ? statusFail : dimBold,
      indicator: mcpHealthy ? checkMark : crossMark,
    },
  ];
  if (snapshot.connectors !== null) {
    statusItems.push({
      label: `${t('header.connectorsLabel')} (${
        snapshot.connectors.count ?? '…'
      })`,
      labelStyle: dimBold,
      indicator: countIndicator(snapshot.connectors.count),
    });
  }
  statusItems.push({
    label: t('header.agentsMdLabel'),
    labelStyle: dimBold,
    indicator: snapshot.hasAgentsMdGuidelines ? checkMark : crossMark,
  });

  // Items that overflow wrap onto the blank row above the status line, so the
  // header height (and the raw-shell/Ink handoff) never changes. Anything that
  // still does not fit on the second row is clipped.
  const statusRows: Array<typeof statusItems> = [[]];
  let statusRowWidth = 0;
  for (const item of statusItems) {
    const itemWidth = displayWidth(item.label) + displayWidth(item.indicator);
    const currentRow = statusRows[statusRows.length - 1];
    if (
      currentRow.length > 0 &&
      statusRows.length < 2 &&
      statusRowWidth + STATUS_ITEM_GAP + itemWidth > leftColWidth
    ) {
      statusRows.push([item]);
      statusRowWidth = itemWidth;
      continue;
    }
    statusRowWidth += (currentRow.length > 0 ? STATUS_ITEM_GAP : 0) + itemWidth;
    currentRow.push(item);
  }

  const firstStatusRow = nextRow - (statusRows.length - 1);
  statusRows.forEach((rowItems, rowIndex) => {
    const row = firstStatusRow + rowIndex;
    const rowText = rowItems
      .map(({ label, indicator }) => `${label}${indicator}`)
      .join(' '.repeat(STATUS_ITEM_GAP));
    let column = centerIn(rowText);
    for (const { label, labelStyle, indicator } of rowItems) {
      drawText(grid, row, column, label, labelStyle);
      column += displayWidth(label);
      drawText(
        grid,
        row,
        column,
        indicator,
        indicator === checkMark ? statusOk : statusFail
      );
      column += displayWidth(indicator) + STATUS_ITEM_GAP;
    }
  });

  const leftLines = gridToLines(grid);
  let contentLines = leftLines;
  if (showChangelog && changelog) {
    const rightLines = renderChangelogLines({
      changelog,
      columnWidth: rightColWidth - CHANGELOG_COLUMN_GUTTER,
      airgapSuffix: snapshot.airgapSuffix,
      t,
    });
    const rowCount = Math.max(leftLines.length, rightLines.length);
    contentLines = Array.from({ length: rowCount }, (_, row): StyledLine => {
      const left = leftLines[row] ?? [];
      return [
        ...left,
        { text: ' '.repeat(Math.max(0, leftColWidth - lineWidth(left))) },
        { text: '│', style: { color: COLORS.asciiArt } },
        { text: ' ' },
        ...(rightLines[row] ?? []),
      ];
    });
  }

  const marginTop = isHeightCompact ? 0 : 2;
  const marginBottom = isHeightCompact ? 0 : 1;
  return {
    lines: [
      ...Array.from({ length: marginTop }, (): StyledLine => []),
      ...contentLines,
      ...Array.from({ length: marginBottom }, (): StyledLine => []),
    ],
    snapshot,
  };
}
