import { Box, Text } from 'ink';
import { useMemo } from 'react';

import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import { assertNever } from '@factory/utils/errors';
import { getMarkdownPlainText } from '@factory/utils/text';

import { COLORS } from '@/components/chat/themedColors';
import {
  DROIDS_LIST_FOLDER_MIN_TERMINAL_WIDTH,
  DROIDS_LIST_GLYPH_WIDTH,
  DROIDS_LIST_GUTTER_WIDTH,
  DROIDS_LIST_KIND_GAP,
  DROIDS_LIST_MIN_TITLE_WIDTH,
  DROIDS_LIST_POINTER,
  DROIDS_LIST_SUBAGENT_INDENT,
  DROIDS_LIST_SUMMARY_GAP,
  DROIDS_LIST_SUMMARY_SEPARATOR,
  DROIDS_LIST_TABLE_GAP,
} from '@/components/droids-view/constants';
import {
  DroidsListItemKind,
  DroidsListLineKind,
  DroidsSearchStatus,
} from '@/components/droids-view/enums';
import type {
  DroidsListColumnsShown,
  DroidsListColumnsWidest,
  DroidsListItem,
  DroidsListLine,
  DroidsListTable,
  DroidSubagentSummaryPart,
} from '@/components/droids-view/types';
import {
  fitDroidSubagentSummary,
  formatDroidAge,
  getDroidBranch,
  getDroidFolder,
  getDroidKind,
  getDroidMachineCellName,
  getDroidMachineName,
  getDroidOpeningText,
  getDroidPreviewText,
  getDroidRowTitleOffset,
  getDroidsGroupLabel,
  getDroidsListColumns,
  getDroidSubagentSummaries,
  getDroidSubagentSummaryWidth,
  getDroidTitle,
  getMachineDaemonVersionLabel,
  getMachineHeadingError,
  getMachineHeadingSummary,
  getTemplateHeading,
  isMachineLive,
  isMachineOnHeading,
  isMissionLeadNode,
} from '@/components/droids-view/utils';
import { Spinner, SpinnerPausedContext } from '@/components/Spinner';
import { getI18n } from '@/i18n';
import { isTemplateLaunchMachineId } from '@/services/droids-view/droidState';
import { DroidGroup } from '@/services/droids-view/enums';
import type {
  DroidNode,
  DroidOpening,
  DroidPullRequest,
} from '@/services/droids-view/types';
import { MachineState } from '@/services/machines/enums';
import type { MachineEntry } from '@/services/machines/types';
import { isMachineFailed } from '@/services/machines/utils';
import {
  displayWidth,
  padEndByDisplayWidth,
  truncateEndByDisplayWidth,
} from '@/utils/displayWidth';
import { makeHyperlink } from '@/utils/hyperlinks';

import type { ReactNode } from 'react';

type DroidItem = Extract<DroidsListItem, { kind: DroidsListItemKind.Droid }>;
type GroupHeadingItem = Extract<
  DroidsListItem,
  { kind: DroidsListItemKind.Heading }
>;
type MachineHeadingItem = Extract<
  DroidsListItem,
  { kind: DroidsListItemKind.MachineHeading }
>;
type MoreItem = Extract<
  DroidsListItem,
  {
    kind:
      | DroidsListItemKind.ShowMore
      | DroidsListItemKind.LoadOlder
      | DroidsListItemKind.SearchOlder;
  }
>;

interface DroidsListProps {
  items: readonly DroidsListItem[];
  lines: readonly DroidsListLine[];
  /** Highlighted item, or -1 while the composer has focus. */
  focusedIndex: number;
  width: number;
  now: number;
  /** Machines by id, to name a droid's machine. */
  machines: ReadonlyMap<string, MachineEntry>;
  /** Location columns to show; shared values are on the title row instead. */
  shown: DroidsListColumnsShown;
  /** The widest location cells, so a column is no wider than its content. */
  widest: DroidsListColumnsWidest;
  /**
   * Grouped by machine: every top-level row marks its status, which no
   * heading names, and leaves why its machine can't be reached to the
   * machine's heading.
   */
  byMachine: boolean;
  /** Template names by id, which template computers go by. */
  templateNames: ReadonlyMap<string, string>;
  /** Template names are still loading; see `getDroidMachineCellName`. */
  templateNamesPending?: boolean;
  /** The session on screen, whose row says so. */
  onScreenSessionId?: string | null;
  /** The droid being opened, whose row says what the open waits on. */
  opening: DroidOpening | undefined;
  /** Names a status heading; the Droids view's words by default. */
  groupLabel?: (group: DroidGroup) => string;
  /** Counts a status heading's droids; the Droids view's words by default. */
  countLabel?: (count: number) => string;
  /** Ages read `2m` rather than `2m ago`, under a heading that says what they count. */
  shortAges?: boolean;
  /** Previews read as plain text, without the Markdown of the droid's reply. */
  plainPreviews?: boolean;
  /** Idle top-level droids active since they were last on screen. */
  unseenIds?: ReadonlySet<string>;
  /**
   * Set while Factory can't be reached: rows of droids on other machines, as
   * last loaded, show their ages as of this time and hold their spinners.
   */
  staleNow?: number;
  /** Draws droid rows as a table, which takes the place of the location columns. */
  table?: DroidsListTable;
}

function getDroidCountLabel(count: number): string {
  return getI18n().t('common:droidsView.droidCount', { count });
}

/** Marks a droid active since it was last on screen, like an unread email. */
function UnseenGlyph() {
  return <Text color={COLORS.primary}>●</Text>;
}

/** How many of a heading's droids are new, after its other counts. */
function UnseenCount({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <>
      <Text color={COLORS.text.muted}>{DROIDS_LIST_SUMMARY_SEPARATOR}</Text>
      <Text color={COLORS.primary}>
        {getI18n().t('common:droidsView.newCount', { count })}
      </Text>
    </>
  );
}

/** A status: waiting on the user, working, ready, unreachable or archived. */
export function StatusGlyph({ group }: { group: DroidGroup }) {
  switch (group) {
    case DroidGroup.NeedsAttention:
      return <Text color={COLORS.warning}>!</Text>;
    case DroidGroup.Working:
      return (
        <Text color={COLORS.text.muted}>
          <Spinner />
        </Text>
      );
    case DroidGroup.Unavailable:
    case DroidGroup.Archived:
      return <Text color={COLORS.text.muted}>·</Text>;
    case DroidGroup.Ready:
      return <Text color={COLORS.success}>✓</Text>;
    default:
      return assertNever(group);
  }
}

/** Top-level rows spin while working; their status heading names the other states. */
function DroidGlyph({ node }: { node: DroidNode }) {
  if (node.group !== DroidGroup.Working) return <Text> </Text>;
  return (
    <Text color={COLORS.text.muted}>
      <Spinner />
    </Text>
  );
}

/**
 * Whether a machine can be used, is on its way, failed, or is idle. Without
 * an entry, this machine is still usable and a template computer still on
 * its way, unless its launch failed: a failed launch keeps its placeholder id.
 */
export function MachineGlyph({
  machineId,
  machine,
  startFailed = false,
}: {
  machineId: string;
  machine: MachineEntry | undefined;
  startFailed?: boolean;
}) {
  if (!machine) {
    if (machineId === LOCAL_MACHINE_ID) {
      return <Text color={COLORS.success}>●</Text>;
    }
    if (!isTemplateLaunchMachineId(machineId)) {
      return <Text color={COLORS.text.muted}>○</Text>;
    }
    return startFailed ? (
      <Text color={COLORS.warning}>!</Text>
    ) : (
      <Text color={COLORS.text.muted}>
        <Spinner />
      </Text>
    );
  }
  if (isMachineFailed(machine)) return <Text color={COLORS.warning}>!</Text>;
  if (isMachineLive(machine)) {
    return <Text color={COLORS.success}>●</Text>;
  }
  switch (machine.state) {
    case MachineState.Checking:
    case MachineState.Connecting:
    case MachineState.Reconnecting:
    case MachineState.Waking:
    case MachineState.Provisioning:
      return (
        <Text color={COLORS.text.muted}>
          <Spinner />
        </Text>
      );
    default:
      return <Text color={COLORS.text.muted}>○</Text>;
  }
}

function SubagentSummary({
  parts,
}: {
  parts: readonly DroidSubagentSummaryPart[];
}) {
  return parts.map((part, index) => (
    <Text key={part.text}>
      {index > 0 ? (
        <Text color={COLORS.text.muted}>{DROIDS_LIST_SUMMARY_SEPARATOR}</Text>
      ) : null}
      <Text color={part.attention ? COLORS.warning : COLORS.text.muted}>
        {part.text}
      </Text>
    </Text>
  ));
}

/** A status heading, drawn like a machine heading. */
function GroupHeadingRow({
  item,
  label,
  countLabel,
}: {
  item: GroupHeadingItem;
  label: string;
  countLabel: (count: number) => string;
}) {
  return (
    <Text wrap="truncate-end">
      <Text color={COLORS.text.primary}>{item.collapsed ? '▸' : '▾'} </Text>
      <StatusGlyph group={item.group} />{' '}
      <Text bold color={COLORS.text.primary}>
        {label}
      </Text>
      {'  '}
      <Text color={COLORS.text.muted}>{countLabel(item.nodes.length)}</Text>
      <UnseenCount count={item.unseen} />
    </Text>
  );
}

/** The name a machine heading shows: a template computer's is its template's. */
function getMachineHeadingName(
  item: MachineHeadingItem,
  templateNames: ReadonlyMap<string, string>
): string {
  return item.templateId === undefined
    ? getDroidMachineName(item.machineId, item.machine)
    : getTemplateHeading(item.templateId, templateNames, item.nodes, true).name;
}

/** The machine a "Show more" row holds droids back on, if it is under one. */
function getMoreRowMachineName(
  item: MoreItem,
  machineHeadings: ReadonlyMap<string, MachineHeadingItem>,
  templateNames: ReadonlyMap<string, string>
): string | undefined {
  if (item.kind !== DroidsListItemKind.ShowMore) return undefined;
  const heading = machineHeadings.get(item.scope);
  return heading && getMachineHeadingName(heading, templateNames);
}

function MachineHeadingRow({
  item,
  width,
  templateNames,
}: {
  item: MachineHeadingItem;
  width: number;
  templateNames: ReadonlyMap<string, string>;
}) {
  const { machine, nodes, templateId } = item;
  const arrow = item.collapsed || nodes.length === 0 ? '▸' : '▾';
  const compact = width < DROIDS_LIST_FOLDER_MIN_TERMINAL_WIDTH;
  const name = getMachineHeadingName(item, templateNames);
  const { glyph, parts } =
    templateId === undefined
      ? {
          glyph: <MachineGlyph machineId={item.machineId} machine={machine} />,
          parts: getMachineHeadingSummary(machine, nodes, compact),
        }
      : {
          glyph: <Text color={COLORS.primary}>◆</Text>,
          parts: getTemplateHeading(templateId, templateNames, nodes, compact)
            .parts,
        };
  const versionLabel =
    templateId === undefined
      ? getMachineDaemonVersionLabel(machine?.daemonVersion)
      : undefined;
  // The version gives way before the summary, which the row would cut.
  const showsVersion =
    versionLabel !== undefined &&
    4 +
      displayWidth(name) +
      1 +
      displayWidth(versionLabel) +
      2 +
      getDroidSubagentSummaryWidth(parts) +
      (item.unseen > 0
        ? displayWidth(
            DROIDS_LIST_SUMMARY_SEPARATOR +
              getI18n().t('common:droidsView.newCount', { count: item.unseen })
          )
        : 0) <=
      width;
  return (
    <Text wrap="truncate-end">
      <Text color={COLORS.text.primary}>{arrow} </Text>
      {glyph}{' '}
      <Text bold color={COLORS.text.primary}>
        {name}
      </Text>
      {showsVersion ? (
        <Text color={COLORS.text.muted}>{` ${versionLabel}`}</Text>
      ) : null}
      {'  '}
      <SubagentSummary parts={parts} />
      <UnseenCount count={item.unseen} />
    </Text>
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A "Show more", "Load older droids" or older-matches search row, indented
 * under the droids. Under a machine heading, "Show more" names the machine
 * and counts the droids hidden there.
 */
function MoreRow({
  item,
  focused,
  now,
  machineName,
}: {
  item: MoreItem;
  focused: boolean;
  now: number;
  machineName: string | undefined;
}) {
  const t = getI18n().t;
  let loading = false;
  let failed = false;
  let label: string;
  let detail = '';
  if (item.kind === DroidsListItemKind.SearchOlder) {
    loading = item.status === DroidsSearchStatus.Searching;
    failed = item.status === DroidsSearchStatus.Failed;
    label = loading
      ? t('common:droidsView.searchingOlder')
      : failed
        ? t('common:droidsView.searchOlderFailed')
        : t('common:droidsView.loadMoreMatches');
  } else if (
    item.kind === DroidsListItemKind.ShowMore &&
    machineName !== undefined
  ) {
    label = t('common:droidsView.showMoreOnMachine', {
      count: item.hidden,
      machine: machineName,
    });
  } else if (item.kind === DroidsListItemKind.ShowMore) {
    label = t('common:droidsView.showMore', { count: item.count });
    detail = t('common:droidsView.hiddenCount', { count: item.hidden });
  } else if (item.older.loading) {
    loading = true;
    label = t('common:droidsView.loadingOlderSessions');
  } else {
    label = t('common:droidsView.loadOlderSessions');
    const { olderThan } = item.older;
    if (olderThan !== undefined) {
      detail = t('common:droidsView.loadOlderDetail', {
        count: Math.max(1, Math.round((now - olderThan) / DAY_MS)),
      });
    }
  }
  return (
    <Text wrap="truncate-end">
      {focused ? DROIDS_LIST_POINTER : ' '.repeat(DROIDS_LIST_GUTTER_WIDTH)}
      {'  '}
      <Text color={failed ? COLORS.warning : COLORS.text.muted}>
        {loading ? <Spinner /> : failed ? '!' : '+'}
      </Text>{' '}
      <Text color={focused ? COLORS.text.primary : COLORS.text.secondary}>
        {label}
      </Text>
      {detail ? <Text color={COLORS.text.muted}>{`   ${detail}`}</Text> : null}
    </Text>
  );
}

/**
 * A location cell, blank when a subagent shares the value with its parent.
 * A glyph, as a machine's state, takes the first columns of its width.
 */
function LocationCell({
  text,
  width,
  glyph,
}: {
  text: string;
  width: number;
  glyph?: ReactNode;
}) {
  if (width <= 0) return null;
  const textWidth = glyph
    ? Math.max(0, width - DROIDS_LIST_GLYPH_WIDTH)
    : width;
  return (
    <>
      {'  '}
      {glyph ? <>{glyph} </> : null}
      <Text color={COLORS.text.muted}>
        {padEndByDisplayWidth(
          truncateEndByDisplayWidth(text, textWidth),
          textWidth
        )}
      </Text>
    </>
  );
}

/** A table cell aligned to its right edge, after the table's gap. */
function RightAlignedCell({ text, width }: { text: string; width: number }) {
  if (width <= 0) return null;
  const shown = truncateEndByDisplayWidth(text, width);
  return (
    <>
      {' '.repeat(DROIDS_LIST_TABLE_GAP + width - displayWidth(shown))}
      <Text color={COLORS.text.muted}>{shown}</Text>
    </>
  );
}

/**
 * A droid's pull request, linked where the terminal supports it, or else
 * its branch.
 */
function BranchCell({
  pullRequest,
  branch,
  width,
}: {
  pullRequest: DroidPullRequest | null;
  branch: string;
  width: number;
}) {
  if (width <= 0) return null;
  if (!pullRequest) return <LocationCell text={branch} width={width} />;
  const label = truncateEndByDisplayWidth(pullRequest.label, width);
  return (
    <>
      {'  '}
      <Text color={COLORS.toolName}>
        {makeHyperlink(label, pullRequest.url)}
      </Text>
      {' '.repeat(Math.max(0, width - displayWidth(label)))}
    </>
  );
}

function DroidRow({
  item,
  focused,
  columns,
  kindWidth,
  showBranch,
  now,
  machine,
  byMachine,
  templateNames,
  templateNamesPending,
  onScreen,
  unseen,
  shortAge,
  table,
}: {
  item: DroidItem;
  focused: boolean;
  byMachine: boolean;
  shortAge: boolean;
  templateNames: ReadonlyMap<string, string>;
  templateNamesPending: boolean;
  onScreen: boolean;
  /** Active since it was last on screen. */
  unseen: boolean;
  columns: ReturnType<typeof getDroidsListColumns>;
  /** Width of the subagent type column; 0 hides it. */
  kindWidth: number;
  /** Rows name their branch: droids work in worktrees of different branches. */
  showBranch: boolean;
  now: number;
  machine: MachineEntry | undefined;
  table: DroidsListTable | undefined;
}) {
  const { node, parent, depth } = item;
  const { droid } = node;
  const kindLabel = getDroidKind(droid);
  // A mission lead has no siblings to align with, so its role reads as a
  // prefix of its title rather than a column.
  const kind =
    kindWidth > 0
      ? padEndByDisplayWidth(
          truncateEndByDisplayWidth(kindLabel, kindWidth),
          kindWidth + DROIDS_LIST_KIND_GAP
        )
      : isMissionLeadNode(node)
        ? `${kindLabel} `
        : '';
  const titleColumnWidth = Math.max(
    1,
    (table?.columns.title ?? columns.title) -
      getDroidRowTitleOffset(item) -
      displayWidth(kind)
  );
  const { titlePending } = droid;
  const fullTitle = titlePending
    ? getI18n().t('common:droidsView.generatingTitle')
    : getDroidTitle(droid);
  const summary = fitDroidSubagentSummary(
    getDroidSubagentSummaries(node, item.expanded),
    titleColumnWidth,
    displayWidth(fullTitle)
  );
  const summaryWidth = summary
    ? getDroidSubagentSummaryWidth(summary) + DROIDS_LIST_SUMMARY_GAP
    : 0;
  const markersLabel = onScreen
    ? `${DROIDS_LIST_SUMMARY_SEPARATOR}${getI18n().t('common:droidsView.onScreen')}`
    : '';
  // Like the summary, the markers leave the title its own width up to
  // DROIDS_LIST_MIN_TITLE_WIDTH, and go when the column can't hold both.
  const markers =
    displayWidth(markersLabel) +
      Math.min(displayWidth(fullTitle), DROIDS_LIST_MIN_TITLE_WIDTH) <=
    titleColumnWidth - summaryWidth
      ? markersLabel
      : '';
  const markersWidth = displayWidth(markers);
  const title = truncateEndByDisplayWidth(
    fullTitle,
    Math.max(1, titleColumnWidth - summaryWidth - markersWidth)
  );
  const titlePadding = ' '.repeat(
    Math.max(
      0,
      titleColumnWidth - displayWidth(title) - summaryWidth - markersWidth
    )
  );
  const folder = getDroidFolder(droid);
  const branch = getDroidBranch(droid);
  const parentShowsBranch = parent
    ? getDroidBranch(parent) === branch &&
      !(columns.pullRequests && parent.pullRequest)
    : false;
  const machineName =
    (byMachine && depth === 0 && !item.olderMatch) ||
    parent?.machineId === droid.machineId
      ? ''
      : getDroidMachineCellName(
          droid.machineId,
          machine,
          templateNames,
          templateNamesPending
        );
  const age = formatDroidAge(droid, now, { ago: !shortAge });
  const agePadding = ' '.repeat(Math.max(0, columns.age - displayWidth(age)));
  const machineCell = (
    <LocationCell
      text={machineName}
      glyph={
        machineName ? (
          <MachineGlyph
            machineId={droid.machineId}
            machine={machine}
            startFailed={droid.startFailure !== null}
          />
        ) : undefined
      }
      width={table?.columns.machine ?? columns.machine}
    />
  );
  const machineVersionCell = (
    <LocationCell
      text={
        machineName
          ? (getMachineDaemonVersionLabel(machine?.daemonVersion) ?? '')
          : ''
      }
      width={table?.columns.machineVersion ?? columns.machineVersion}
    />
  );
  const titleColor = titlePending
    ? COLORS.text.muted
    : depth > 0 && !focused
      ? COLORS.text.secondary
      : COLORS.text.primary;
  return (
    <Text wrap="truncate-end">
      {focused ? DROIDS_LIST_POINTER : ' '.repeat(DROIDS_LIST_GUTTER_WIDTH)}
      {' '.repeat(depth * DROIDS_LIST_SUBAGENT_INDENT)}
      {unseen ? (
        <UnseenGlyph />
      ) : depth > 0 || byMachine ? (
        <StatusGlyph group={node.group} />
      ) : (
        <DroidGlyph node={node} />
      )}{' '}
      {kind ? <Text color={COLORS.text.muted}>{kind}</Text> : null}
      <Text
        color={titleColor}
        bold={depth === 0 && !titlePending}
        italic={titlePending}
      >
        {title}
      </Text>
      {markers ? <Text color={COLORS.text.muted}>{markers}</Text> : null}
      {titlePadding}
      {summary ? (
        <>
          {'  '}
          <SubagentSummary parts={summary} />
        </>
      ) : null}
      {/* getDroidsListTablePullRequestAt mirrors this cell order to find the pull request under a click. */}
      {table ? (
        <>
          {machineCell}
          {machineVersionCell}
          <BranchCell
            pullRequest={depth === 0 ? droid.pullRequest : null}
            branch=""
            width={table.columns.pullRequest}
          />
          <RightAlignedCell
            text={depth === 0 ? table.credits(droid.sessionId) : ''}
            width={table.columns.credits}
          />
          <RightAlignedCell text={age} width={table.columns.age} />
        </>
      ) : (
        <>
          <LocationCell
            text={parent && getDroidFolder(parent) === folder ? '' : folder}
            width={columns.folder}
          />
          <BranchCell
            pullRequest={columns.pullRequests ? droid.pullRequest : null}
            branch={showBranch && branch && !parentShowsBranch ? branch : ''}
            width={columns.branch}
          />
          {machineCell}
          {machineVersionCell}
          {agePadding}
          <Text color={COLORS.text.muted}>{age}</Text>
        </>
      )}
    </Text>
  );
}

function PreviewRow({
  item,
  width,
  machine,
  now,
  byMachine,
  templateNames,
  opening,
  unseen,
  plain,
}: {
  item: DroidItem;
  width: number;
  machine: MachineEntry | undefined;
  now: number;
  byMachine: boolean;
  templateNames: ReadonlyMap<string, string>;
  /** What opening the droid waits on, while it opens. */
  opening: DroidOpening | undefined;
  unseen: boolean;
  plain: boolean;
}) {
  const indent = DROIDS_LIST_GUTTER_WIDTH + getDroidRowTitleOffset(item);
  const { node, expanded } = item;
  // A template heading names no machine, so the row says how its computer is.
  // An older match sits under no machine heading.
  const machineOnHeading = isMachineOnHeading(
    node.droid.machineId,
    machine,
    byMachine && !item.olderMatch
  );
  const preview = opening
    ? getDroidOpeningText(opening, machine, templateNames)
    : getDroidPreviewText(
        node,
        expanded,
        machine,
        now,
        machineOnHeading,
        templateNames
      );
  // A reply can run long; parse it once per change, not on every spinner frame.
  const shown = useMemo(
    () => (plain ? getMarkdownPlainText(preview) : preview),
    [plain, preview]
  );
  const text = truncateEndByDisplayWidth(
    shown,
    Math.max(1, width - indent - 2)
  );
  // An expanded parent leaves its subagent's prompt to the subagent's row.
  const showsPrompt =
    !opening &&
    node.group === DroidGroup.NeedsAttention &&
    !(expanded && node.promptFrom !== null);
  return (
    <Text wrap="truncate-end">
      {' '.repeat(indent)}
      <Text color={COLORS.text.muted}>↳ </Text>
      <Text
        color={
          showsPrompt
            ? COLORS.warning
            : unseen
              ? COLORS.text.primary
              : COLORS.text.secondary
        }
      >
        {text}
      </Text>
    </Text>
  );
}

/**
 * Paints the focused row's full width; a Text background stops where its
 * text ends. Texts inside inherit the Box background.
 */
export function SelectionBand({
  focused,
  width,
  children,
}: {
  focused: boolean;
  width: number;
  children: ReactNode;
}) {
  if (!focused) return children;
  return (
    <Box width={width} backgroundColor={COLORS.text.selectionBg}>
      {children}
    </Box>
  );
}

/** The grouped droid rows, already windowed to the rows that fit. */
export function DroidsList({
  items,
  lines,
  focusedIndex,
  width,
  now,
  machines,
  shown,
  widest,
  byMachine,
  templateNames,
  templateNamesPending = false,
  onScreenSessionId,
  opening,
  groupLabel = getDroidsGroupLabel,
  countLabel = getDroidCountLabel,
  shortAges = false,
  plainPreviews = false,
  unseenIds,
  staleNow,
  table,
}: DroidsListProps) {
  const columns = getDroidsListColumns(width, shown, widest);
  const isStale = (machineId: string) =>
    staleNow !== undefined && machineId !== LOCAL_MACHINE_ID;
  // A "Show more" row's heading may be scrolled out of the window.
  const machineHeadings = useMemo(() => {
    const byId = new Map<string, MachineHeadingItem>();
    for (const item of items) {
      if (item.kind === DroidsListItemKind.MachineHeading) {
        byId.set(item.id, item);
      }
    }
    return byId;
  }, [items]);
  return (
    <Box flexDirection="column">
      {lines.map((line) => {
        if (line.kind === DroidsListLineKind.Gap) {
          return <Text key={line.key}> </Text>;
        }
        if (line.kind === DroidsListLineKind.MatchesHeading) {
          return (
            <Text
              key={line.key}
              bold
              color={COLORS.text.primary}
              wrap="truncate-end"
            >
              {'  '}
              {getI18n().t('common:droidsView.olderMatches')}
            </Text>
          );
        }
        const item = items[line.itemIndex];
        if (!item) return null;
        const focused = line.itemIndex === focusedIndex;
        if (item.kind === DroidsListItemKind.MachineHeading) {
          if (line.kind === DroidsListLineKind.Preview) {
            return (
              <SelectionBand key={line.key} focused={focused} width={width}>
                <Text wrap="truncate-end">
                  {' '.repeat(
                    DROIDS_LIST_GUTTER_WIDTH + DROIDS_LIST_GLYPH_WIDTH
                  )}
                  <Text color={COLORS.text.muted}>↳ </Text>
                  <Text color={COLORS.warning}>
                    {getMachineHeadingError(item.machine)}
                  </Text>
                </Text>
              </SelectionBand>
            );
          }
          return (
            <SelectionBand key={line.key} focused={focused} width={width}>
              <SpinnerPausedContext.Provider value={isStale(item.machineId)}>
                <MachineHeadingRow
                  item={item}
                  width={width}
                  templateNames={templateNames}
                />
              </SpinnerPausedContext.Provider>
            </SelectionBand>
          );
        }
        if (item.kind === DroidsListItemKind.Heading) {
          return (
            <SelectionBand key={line.key} focused={focused} width={width}>
              <GroupHeadingRow
                item={item}
                label={groupLabel(item.group)}
                countLabel={countLabel}
              />
            </SelectionBand>
          );
        }
        if (
          item.kind === DroidsListItemKind.ShowMore ||
          item.kind === DroidsListItemKind.LoadOlder ||
          item.kind === DroidsListItemKind.SearchOlder
        ) {
          return (
            <SelectionBand key={line.key} focused={focused} width={width}>
              <SpinnerPausedContext.Provider value={staleNow !== undefined}>
                <MoreRow
                  item={item}
                  focused={focused}
                  now={staleNow ?? now}
                  machineName={getMoreRowMachineName(
                    item,
                    machineHeadings,
                    templateNames
                  )}
                />
              </SpinnerPausedContext.Provider>
            </SelectionBand>
          );
        }
        const machine = machines.get(item.node.droid.machineId);
        const unseen = unseenIds?.has(item.node.droid.sessionId) ?? false;
        const stale = isStale(item.node.droid.machineId);
        const rowNow = stale ? (staleNow ?? now) : now;
        if (line.kind === DroidsListLineKind.Preview) {
          return (
            <SelectionBand key={line.key} focused={focused} width={width}>
              <PreviewRow
                item={item}
                width={width}
                machine={machine}
                now={rowNow}
                byMachine={byMachine}
                templateNames={templateNames}
                opening={
                  item.node.droid.sessionId === opening?.sessionId
                    ? opening
                    : undefined
                }
                unseen={unseen}
                plain={plainPreviews}
              />
            </SelectionBand>
          );
        }
        return (
          <SelectionBand key={line.key} focused={focused} width={width}>
            <SpinnerPausedContext.Provider value={stale}>
              <DroidRow
                item={item}
                focused={focused}
                byMachine={byMachine}
                columns={columns}
                kindWidth={
                  width < DROIDS_LIST_FOLDER_MIN_TERMINAL_WIDTH
                    ? 0
                    : item.kindWidth
                }
                showBranch={shown.branch}
                shortAge={shortAges}
                now={rowNow}
                machine={machine}
                templateNames={templateNames}
                templateNamesPending={templateNamesPending}
                onScreen={
                  onScreenSessionId != null &&
                  item.node.droid.sessionId === onScreenSessionId
                }
                unseen={unseen}
                table={table}
              />
            </SpinnerPausedContext.Provider>
          </SelectionBand>
        );
      })}
    </Box>
  );
}
