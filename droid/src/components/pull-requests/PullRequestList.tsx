import { Box, Text } from 'ink';
import { useMemo, useRef, useState } from 'react';

import { MissionV2PullRequestGroupKind } from '@factory/utils/mission';

import { COLORS } from '@/components/chat/themedColors';
import {
  DROIDS_LIST_GUTTER_WIDTH,
  DROIDS_LIST_POINTER,
} from '@/components/droids-view/constants';
import {
  safeDroidText,
  windowPickerRows,
} from '@/components/droids-view/utils';
import {
  PULL_REQUEST_LIST_COLUMN_GAP as GAP,
  PULL_REQUEST_LIST_COLUMNS,
  PULL_REQUEST_LIST_END_ALIGNED_COLUMNS,
} from '@/components/pull-requests/constants';
import {
  PullRequestLineKind,
  PullRequestRead,
} from '@/components/pull-requests/enums';
import type {
  PullRequestColumns,
  PullRequestLine,
  PullRequestListProps,
  PullRequestRow,
} from '@/components/pull-requests/types';
import {
  buildPullRequestLines,
  formatPullRequestAge,
  formatPullRequestComments,
  getPullRequestCheck,
  layoutPullRequestColumns,
} from '@/components/pull-requests/utils';
import { Spinner } from '@/components/Spinner';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useMountEffect } from '@/hooks/useMountEffect';
import { getI18n } from '@/i18n';
import { NamedKey } from '@/keyboard/enums';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { isKey } from '@/keyboard/keyEventMatcher';
import type { KeyPress } from '@/keyboard/types';
import {
  displayWidth,
  padEndByDisplayWidth,
  truncateEndByDisplayWidth,
} from '@/utils/displayWidth';
import { makeHyperlink } from '@/utils/hyperlinks';
import { openBrowser } from '@/utils/openBrowser';

/** The hints and the gap above them. */
const HINT_ROWS = 2;

/** The column headers. */
const HEADER_ROWS = 1;

type PullRequestColumn = keyof PullRequestColumns;

/** One cell of the table; a link's column is as wide as its widest text. */
interface PullRequestCell {
  text: string;
  color?: string;
  url?: string;
}

function isHeading(line: PullRequestLine): boolean {
  return line.kind === PullRequestLineKind.Heading;
}

/** `text` in its column: truncated and padded after, or padded before when the column ends-aligns. */
function fitCell(text: string, column: PullRequestColumn, width: number) {
  return PULL_REQUEST_LIST_END_ALIGNED_COLUMNS.has(column)
    ? `${' '.repeat(Math.max(0, width - displayWidth(text)))}${text}`
    : padEndByDisplayWidth(truncateEndByDisplayWidth(text, width), width);
}

/** The shown columns' cells in order, a gap between each. */
function Cells({
  cells,
  columns,
}: {
  cells: Record<PullRequestColumn, PullRequestCell>;
  columns: PullRequestColumns;
}) {
  return PULL_REQUEST_LIST_COLUMNS.filter((column) => columns[column] > 0).map(
    (column, index) => {
      const { text, color, url } = cells[column];
      const width = columns[column];
      return (
        <Text key={column} color={color}>
          {index > 0 ? GAP : ''}
          {url
            ? `${makeHyperlink(text, url)}${' '.repeat(Math.max(0, width - displayWidth(text)))}`
            : fitCell(text, column, width)}
        </Text>
      );
    }
  );
}

function getRowCells(
  row: PullRequestRow,
  focused: boolean,
  now: number
): Record<PullRequestColumn, PullRequestCell> {
  const check = getPullRequestCheck(row);
  return {
    reference: {
      text: row.reference,
      color: COLORS.toolName,
      url: row.pullRequest.url,
    },
    title: {
      text: row.title,
      color: focused ? COLORS.text.primary : COLORS.text.secondary,
    },
    repository: { text: row.repository, color: COLORS.text.muted },
    checks: { text: check?.glyph ?? '', color: check?.color },
    comments: {
      text: formatPullRequestComments(row),
      color: COLORS.text.muted,
    },
    owner: { text: row.ownerTitle, color: COLORS.text.muted },
    updated: { text: formatPullRequestAge(row, now), color: COLORS.text.muted },
  };
}

function getHeaderCells(
  ownerLabel: string
): Record<PullRequestColumn, PullRequestCell> {
  const t = getI18n().t;
  return {
    reference: { text: t('common:pullRequestList.columnPullRequest') },
    title: { text: t('common:pullRequestList.columnTitle') },
    repository: { text: t('common:pullRequestList.columnRepository') },
    checks: { text: t('common:pullRequestList.columnChecks') },
    comments: { text: t('common:pullRequestList.columnComments') },
    owner: { text: ownerLabel },
    updated: { text: t('common:pullRequestList.columnUpdated') },
  };
}

/**
 * The open and draft pull requests some sessions acted on, as a table under
 * Open and Draft headings, with their checks, comments, session and age.
 * Its host keeps them read; Enter opens one in the browser.
 */
export function PullRequestList({
  pullRequests: { rows: openRows, hasPullRequests, readFailed },
  loading,
  ownerLabel,
  emptyText,
  width,
  height,
  now,
  notice,
  hints,
  onKey,
  onPastEnd,
  hold,
}: PullRequestListProps) {
  const t = getI18n().t;
  const [selectedUrl, setSelectedUrl] = useState<string>();
  /** The row last shown selected, which a read that reorders rows keeps. */
  const shownUrlRef = useRef<string | undefined>(undefined);
  const selectionFallbackRef = useRef(0);
  const windowStartRef = useRef(0);
  useMountEffect(() => hold?.());

  const { lines, rows, awaitingRead } = useMemo(() => {
    const built = buildPullRequestLines(openRows);
    return {
      lines: built,
      rows: built.flatMap((line) =>
        line.kind === PullRequestLineKind.Row ? [line.row] : []
      ),
      awaitingRead: openRows.some(
        (row) => row.read === PullRequestRead.Pending
      ),
    };
  }, [openRows]);
  const columns = useMemo(
    () =>
      layoutPullRequestColumns({
        rows,
        width: width - DROIDS_LIST_GUTTER_WIDTH,
        now,
        ownerLabel,
      }),
    [rows, width, now, ownerLabel]
  );

  const indexOf = (url: string | undefined) =>
    rows.findIndex((row) => row.pullRequest.url === url);
  const chosen = indexOf(selectedUrl);
  const found = chosen >= 0 ? chosen : indexOf(shownUrlRef.current);
  const selectedIndex =
    rows.length === 0
      ? -1
      : found >= 0
        ? found
        : Math.min(selectionFallbackRef.current, rows.length - 1);
  selectionFallbackRef.current = Math.max(0, selectedIndex);
  const selected = rows[selectedIndex];
  shownUrlRef.current = selected?.pullRequest.url;

  const handleKey = (event: KeyPress): boolean => {
    if (matchKeyboardChord(event, 'ctrl-c')) return false;
    if (onKey(event)) return true;
    if (isKey(event, NamedKey.UpArrow)) {
      const previous = rows[selectedIndex - 1];
      if (previous) setSelectedUrl(previous.pullRequest.url);
      return true;
    }
    if (isKey(event, NamedKey.DownArrow)) {
      const next = rows[selectedIndex + 1];
      if (next) {
        setSelectedUrl(next.pullRequest.url);
      } else {
        onPastEnd?.();
      }
      return true;
    }
    if (isKey(event, NamedKey.Return) && selected) {
      void openBrowser(selected.pullRequest.url);
      return true;
    }
    return false;
  };
  useKeypressHandler(handleKey, {
    layer: KeypressLayer.Navigation,
  });

  const errorRows = (readFailed ? 1 : 0) + (notice === undefined ? 0 : 1);
  const listRows = Math.max(1, height - HINT_ROWS - HEADER_ROWS - errorRows);
  const selectedLine = selected
    ? lines.findIndex(
        (line) => line.kind === PullRequestLineKind.Row && line.row === selected
      )
    : -1;
  const windowed = windowPickerRows(lines, {
    selectedRow: selectedLine,
    visibleCount: listRows,
    previousStart: windowStartRef.current,
    isHeading,
  });
  windowStartRef.current = windowed.start;

  return (
    <>
      <Box
        flexGrow={1}
        flexShrink={1}
        flexBasis={0}
        minHeight={0}
        flexDirection="column"
        overflow="hidden"
      >
        {lines.length === 0 ? (
          <Text color={COLORS.text.muted} wrap="truncate-end">
            {loading || awaitingRead ? (
              <>
                {'  '}
                <Spinner /> {t('common:pullRequestList.loading')}
              </>
            ) : hasPullRequests ? (
              t('common:pullRequestList.noneOpen')
            ) : (
              emptyText
            )}
          </Text>
        ) : (
          <>
            <Box flexShrink={0}>
              <Text color={COLORS.text.muted} wrap="truncate-end">
                {' '.repeat(DROIDS_LIST_GUTTER_WIDTH)}
                <Cells cells={getHeaderCells(ownerLabel)} columns={columns} />
              </Text>
            </Box>
            {windowed.rows.map((line) =>
              line.kind === PullRequestLineKind.Heading ? (
                <Text key={line.groupKind} wrap="truncate-end">
                  <Text bold color={COLORS.text.primary}>
                    {line.groupKind === MissionV2PullRequestGroupKind.Draft
                      ? t('common:pullRequestList.groupDraft')
                      : t('common:pullRequestList.groupOpen')}
                  </Text>
                  <Text color={COLORS.text.muted}>
                    {'  '}
                    {line.count}
                  </Text>
                </Text>
              ) : (
                <Box
                  key={line.row.pullRequest.url}
                  width={width}
                  flexShrink={0}
                  backgroundColor={
                    line.row === selected ? COLORS.text.selectionBg : undefined
                  }
                >
                  <Text wrap="truncate-end">
                    {line.row === selected
                      ? DROIDS_LIST_POINTER
                      : ' '.repeat(DROIDS_LIST_GUTTER_WIDTH)}
                    <Cells
                      cells={getRowCells(line.row, line.row === selected, now)}
                      columns={columns}
                    />
                  </Text>
                </Box>
              )
            )}
          </>
        )}
      </Box>
      {notice !== undefined ? (
        <Box flexShrink={0}>
          <Text color={COLORS.warning} wrap="truncate-end">
            {safeDroidText(notice)}
          </Text>
        </Box>
      ) : null}
      {readFailed ? (
        <Box flexShrink={0}>
          <Text color={COLORS.text.muted} wrap="truncate-end">
            {t('common:pullRequestList.readFailed')}
          </Text>
        </Box>
      ) : null}
      <Box flexShrink={0} marginTop={1}>
        <Text color={COLORS.text.muted} wrap="truncate-end">
          {hints}
        </Text>
      </Box>
    </>
  );
}
