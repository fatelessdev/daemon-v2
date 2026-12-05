import {
  type PullRequestChecksFields,
  PullRequestCheckStatus,
  PullRequestState,
} from '@factory/common/api/pull-requests';
import {
  formatPullRequestReference,
  parseSupportedPullRequest,
} from '@factory/utils/git';
import {
  getMissionV2PullRequestPlacement,
  groupMissionV2PullRequests,
} from '@factory/utils/mission';

import { COLORS } from '@/components/chat/themedColors';
import { formatElapsed, safeDroidText } from '@/components/droids-view/utils';
import {
  PULL_REQUEST_CHECKS_BAR_WIDTH,
  PULL_REQUEST_LIST_COLUMN_GAP,
  PULL_REQUEST_LIST_MAX_OWNER_WIDTH,
  PULL_REQUEST_LIST_MAX_REPOSITORY_WIDTH,
  PULL_REQUEST_LIST_MIN_TITLE_WIDTH,
} from '@/components/pull-requests/constants';
import {
  PullRequestLineKind,
  PullRequestRead,
} from '@/components/pull-requests/enums';
import type {
  PullRequestColumns,
  PullRequestLine,
  PullRequestRow,
} from '@/components/pull-requests/types';
import { getI18n } from '@/i18n';
import type {
  PullRequestStatus,
  SessionPullRequest,
} from '@/services/droids-view/types';
import { displayWidth } from '@/utils/displayWidth';

/**
 * Names each row's repository by its owner and name where another row's
 * repository has the same name.
 */
function qualifySameNamedRepositories(
  rows: readonly (PullRequestRow & { repositoryPath: string })[]
): PullRequestRow[] {
  const keysByName = new Map<string, Set<string>>();
  for (const { repository, repositoryKey } of rows) {
    const keys = keysByName.get(repository) ?? new Set();
    keysByName.set(repository, keys.add(repositoryKey));
  }
  return rows.map(({ repositoryPath, ...row }) =>
    (keysByName.get(row.repository)?.size ?? 0) > 1
      ? { ...row, repository: safeDroidText(repositoryPath) }
      : row
  );
}

/**
 * The pull requests that are open as far as a list of them knows, read or
 * not. Merged and closed ones leave, whether the provider or a session said
 * so, unless `includeSettled` keeps them for a list that groups every state.
 */
export function buildPullRequestRows({
  pullRequests,
  status,
  includeSettled = false,
}: {
  pullRequests: readonly SessionPullRequest[];
  status: PullRequestStatus;
  includeSettled?: boolean;
}): PullRequestRow[] {
  const t = getI18n().t;
  const rows = pullRequests.flatMap(({ pullRequest, session }) => {
    const metadata = status.metadataByUrl.get(pullRequest.url);
    const placement = getMissionV2PullRequestPlacement({
      metadata,
      pullRequest,
    });
    const reference = parseSupportedPullRequest(pullRequest.url);
    if (
      !reference ||
      (!includeSettled && placement.status !== PullRequestState.Open)
    ) {
      return [];
    }
    const referenceLabel = formatPullRequestReference(reference);
    const repository =
      reference.repositoryPath.split('/').at(-1) ?? reference.repositoryPath;
    return [
      {
        pullRequest,
        ...placement,
        title: safeDroidText(
          metadata?.title ??
            pullRequest.title ??
            `${repository} ${referenceLabel}`
        ),
        reference: referenceLabel,
        repository: safeDroidText(repository),
        repositoryKey:
          `${reference.host}/${reference.repositoryPath}`.toLowerCase(),
        repositoryPath: reference.repositoryPath,
        ownerTitle:
          safeDroidText(session.title) || t('common:droidsView.untitled'),
        // After a failed read, or where nothing can read, a request no read
        // reached shows what the sessions recorded.
        read: metadata
          ? PullRequestRead.Live
          : status.readUrls.has(pullRequest.url) ||
              status.failed ||
              status.unreadable
            ? PullRequestRead.Unknown
            : PullRequestRead.Pending,
        checkStatus: metadata?.checkStatus,
        checkCounts: metadata?.checkCounts,
        // The desktop's row counts review threads as comments too.
        commentCount:
          (metadata?.commentCount ?? 0) + (metadata?.reviewThreadCount ?? 0),
        additions: metadata?.additions,
        deletions: metadata?.deletions,
      },
    ];
  });
  return qualifySameNamedRepositories(rows);
}

/**
 * The rows a list shows: those a read has reached. An open row no read has
 * reached waits, so a request merged since its session last touched it
 * never shows as open. One a session merged or closed shows as recorded,
 * since nothing reads it.
 */
function getShownPullRequestRows(
  rows: readonly PullRequestRow[]
): PullRequestRow[] {
  return rows.filter(
    (row) =>
      row.read !== PullRequestRead.Pending ||
      row.status !== PullRequestState.Open
  );
}

/** The shown rows grouped as the desktop's PRs pane groups them, newest change first. */
export function groupShownPullRequestRows(rows: readonly PullRequestRow[]) {
  return groupMissionV2PullRequests(getShownPullRequestRows(rows));
}

/** How many rows a list shows, or undefined while every open one awaits its first read. */
export function countShownPullRequests(
  rows: readonly PullRequestRow[]
): number | undefined {
  const shown = getShownPullRequestRows(rows).length;
  return shown === 0 && rows.length > 0 ? undefined : shown;
}

/** The shown rows under Open and Draft headings, as {@link groupShownPullRequestRows} groups them. */
export function buildPullRequestLines(
  rows: readonly PullRequestRow[]
): PullRequestLine[] {
  return groupShownPullRequestRows(rows).flatMap((group) => [
    {
      kind: PullRequestLineKind.Heading,
      groupKind: group.kind,
      count: group.pullRequests.length,
    },
    ...group.pullRequests.map((row) => ({
      kind: PullRequestLineKind.Row as const,
      row,
    })),
  ]);
}

/**
 * A pull request's checks at a glance, as the desktop's row icons show them.
 * Colors are getters so a theme change reaches rows drawn after it.
 */
const PULL_REQUEST_CHECKS: Record<
  PullRequestCheckStatus,
  { glyph: string; readonly color: string }
> = {
  [PullRequestCheckStatus.Success]: {
    glyph: '✓',
    get color() {
      return COLORS.success;
    },
  },
  [PullRequestCheckStatus.Failure]: {
    glyph: '✗',
    get color() {
      return COLORS.error;
    },
  },
  [PullRequestCheckStatus.Pending]: {
    glyph: '●',
    get color() {
      return COLORS.warning;
    },
  },
  [PullRequestCheckStatus.Neutral]: {
    glyph: '–',
    get color() {
      return COLORS.text.muted;
    },
  },
  [PullRequestCheckStatus.Skipped]: {
    glyph: '–',
    get color() {
      return COLORS.text.muted;
    },
  },
  [PullRequestCheckStatus.Canceled]: {
    glyph: '–',
    get color() {
      return COLORS.text.muted;
    },
  },
};

const UNKNOWN_CHECK = {
  glyph: '?',
  get color() {
    return COLORS.text.muted;
  },
};

/** A pull request's Checks cell: its checks' glyph, `?` when its status is unknown, or nothing without checks. */
export function getPullRequestCheck(
  row: Pick<PullRequestRow, 'read' | 'checkStatus'>
): { glyph: string; color: string } | undefined {
  if (row.read === PullRequestRead.Unknown) return UNKNOWN_CHECK;
  return row.checkStatus === undefined
    ? undefined
    : PULL_REQUEST_CHECKS[row.checkStatus];
}

const SETTLED_CHECKS = {
  [PullRequestState.Merged]: {
    glyph: '✓',
    get color() {
      return COLORS.success;
    },
  },
  [PullRequestState.Closed]: {
    glyph: '·',
    get color() {
      return COLORS.text.muted;
    },
  },
};

/**
 * A pull request's state at a glance: its checks' glyph while open, as
 * {@link getPullRequestCheck} reads them, and `✓` merged or `·` closed.
 */
export function getPullRequestStateCheck(
  row: Pick<PullRequestRow, 'read' | 'checkStatus' | 'status'>
): { glyph: string; color: string } | undefined {
  return row.status === PullRequestState.Open
    ? getPullRequestCheck(row)
    : SETTLED_CHECKS[row.status];
}

/**
 * A pull request's checks as a bar {@link PULL_REQUEST_CHECKS_BAR_WIDTH}
 * cells wide, filled for each finished check, and `finished/total`;
 * undefined without checks.
 */
export function formatPullRequestChecksBar(
  counts: PullRequestChecksFields | undefined
): { filled: string; empty: string; count: string } | undefined {
  if (!counts || counts.total <= 0) return undefined;
  const finished = Math.max(0, counts.total - counts.pending);
  const cells = Math.round(
    (finished / counts.total) * PULL_REQUEST_CHECKS_BAR_WIDTH
  );
  return {
    filled: '█'.repeat(cells),
    empty: '░'.repeat(PULL_REQUEST_CHECKS_BAR_WIDTH - cells),
    count: `${finished}/${counts.total}`,
  };
}

/** A pull request's Comments cell: its count, or nothing without any. */
export function formatPullRequestComments(
  row: Pick<PullRequestRow, 'commentCount'>
): string {
  return row.commentCount > 0 ? String(row.commentCount) : '';
}

/** A pull request's Updated cell, as the roster's ages read: `5m`, `2h`. */
export function formatPullRequestAge(
  row: Pick<PullRequestRow, 'updatedAtMs'>,
  now: number
): string {
  return Number.isFinite(row.updatedAtMs)
    ? formatElapsed(row.updatedAtMs, now)
    : '';
}

function widest(label: string, values: Iterable<string>): number {
  let width = displayWidth(label);
  for (const value of values) width = Math.max(width, displayWidth(value));
  return width;
}

/**
 * Fits a list of pull requests' columns into `width`: each as wide as its
 * header or widest value, and the title the rest. Repo shows only when the
 * rows span more than one repository, and truncates past
 * {@link PULL_REQUEST_LIST_MAX_REPOSITORY_WIDTH} columns. Comments, then
 * Updated, then the owner drop before the title narrows past
 * {@link PULL_REQUEST_LIST_MIN_TITLE_WIDTH} columns, or past its widest
 * value when that is narrower.
 */
export function layoutPullRequestColumns({
  rows,
  width,
  now,
  ownerLabel,
}: {
  rows: readonly PullRequestRow[];
  width: number;
  now: number;
  ownerLabel: string;
}): PullRequestColumns {
  const t = getI18n().t;
  const repositoryKeys = new Set(rows.map((row) => row.repositoryKey));
  const fixed = {
    reference: widest(
      t('common:pullRequestList.columnPullRequest'),
      rows.map((row) => row.reference)
    ),
    repository:
      repositoryKeys.size > 1
        ? Math.min(
            PULL_REQUEST_LIST_MAX_REPOSITORY_WIDTH,
            widest(
              t('common:pullRequestList.columnRepository'),
              rows.map((row) => row.repository)
            )
          )
        : 0,
    checks: widest(
      t('common:pullRequestList.columnChecks'),
      rows.map((row) => getPullRequestCheck(row)?.glyph ?? '')
    ),
  };
  const optional = {
    comments: widest(
      t('common:pullRequestList.columnComments'),
      rows.map(formatPullRequestComments)
    ),
    updated: widest(
      t('common:pullRequestList.columnUpdated'),
      rows.map((row) => formatPullRequestAge(row, now))
    ),
    owner: Math.min(
      PULL_REQUEST_LIST_MAX_OWNER_WIDTH,
      widest(
        ownerLabel,
        rows.map((row) => row.ownerTitle)
      )
    ),
  };
  const minTitle = Math.min(
    PULL_REQUEST_LIST_MIN_TITLE_WIDTH,
    widest(
      t('common:pullRequestList.columnTitle'),
      rows.map((row) => row.title)
    )
  );
  const titleWidth = () =>
    [...Object.values(fixed), ...Object.values(optional)].reduce(
      (left, column) =>
        column > 0 ? left - column - PULL_REQUEST_LIST_COLUMN_GAP.length : left,
      width
    );
  for (const column of ['comments', 'updated', 'owner'] as const) {
    if (titleWidth() >= minTitle) break;
    optional[column] = 0;
  }
  return { ...fixed, ...optional, title: Math.max(0, titleWidth()) };
}
