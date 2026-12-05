import { isDeepStrictEqual } from 'node:util';

import {
  PullRequestCheckState,
  PullRequestCheckStatus,
  PullRequestDiffUnavailableReason,
  type PullRequestMetadataEntry,
  PullRequestReviewerState,
} from '@factory/common/api/pull-requests';
import { assertNever } from '@factory/utils/errors';
import { GitProvider, parseSupportedPullRequest } from '@factory/utils/git';

import type {
  PullRequestChangedFile,
  PullRequestChecksRead,
  PullRequestReadUnavailable,
  PullRequestReviewersRead,
} from '@/api/types';
import { wrapTextToPhysicalRows } from '@/components/chat/wrapText';
import { formatElapsed, safeDroidText } from '@/components/droids-view/utils';
import {
  WORKSTREAM_CONTROL_PR_DETAILS_BAR_CELLS,
  WORKSTREAM_CONTROL_PR_DETAILS_BAR_MIN_WIDTH,
  WORKSTREAM_CONTROL_PR_DETAILS_CHECK_GAP,
  WORKSTREAM_CONTROL_PR_DETAILS_CHECKS,
  WORKSTREAM_CONTROL_PR_DETAILS_FILES,
  WORKSTREAM_CONTROL_PR_DETAILS_FULL_ROWS,
  WORKSTREAM_CONTROL_PR_DETAILS_TITLE_ROWS,
  WORKSTREAM_CONTROL_PR_REFERENCE_COLUMN,
} from '@/components/workstream-control/constants';
import {
  WorkstreamPullRequestCheckKind,
  WorkstreamPullRequestCheckTime,
  WorkstreamPullRequestDetailActionKind,
  WorkstreamPullRequestReadKind,
  WorkstreamPullRequestSection,
  WorkstreamPullRequestTone,
} from '@/components/workstream-control/enums';
import type {
  WorkstreamPullRequestDetailAction,
  WorkstreamPullRequestDetailHit,
  WorkstreamPullRequestDetailRow,
  WorkstreamPullRequestDetails,
  WorkstreamPullRequestDetailsLayout,
  WorkstreamPullRequestRead,
  WorkstreamPullRequestRow,
  WorkstreamPullRequestSegment,
} from '@/components/workstream-control/types';
import { getI18n } from '@/i18n';
import {
  displayWidth,
  padEndByDisplayWidth,
  truncateEndByDisplayWidth,
} from '@/utils/displayWidth';
import { renderTerminalLine, textSegment } from '@/utils/terminalSegments';
import { TerminalTruncationPosition } from '@/utils/terminalSegments/enums';

type Check = Extract<PullRequestChecksRead, { status: 'ok' }>['checks'][number];
type Reviewer = Extract<
  PullRequestReviewersRead,
  { status: 'ok' }
>['reviewers'][number];

/** Each check kind's glyph and tone. */
const CHECK_KINDS = {
  [WorkstreamPullRequestCheckKind.Failed]: {
    glyph: '✗',
    tone: WorkstreamPullRequestTone.Failure,
  },
  [WorkstreamPullRequestCheckKind.Canceled]: {
    glyph: '–',
    tone: WorkstreamPullRequestTone.Tertiary,
  },
  [WorkstreamPullRequestCheckKind.Running]: {
    glyph: '●',
    tone: WorkstreamPullRequestTone.Warning,
  },
  [WorkstreamPullRequestCheckKind.Queued]: {
    glyph: '○',
    tone: WorkstreamPullRequestTone.Tertiary,
  },
  [WorkstreamPullRequestCheckKind.Passed]: {
    glyph: '✓',
    tone: WorkstreamPullRequestTone.Success,
  },
  [WorkstreamPullRequestCheckKind.Skipped]: {
    glyph: '–',
    tone: WorkstreamPullRequestTone.Tertiary,
  },
} as const satisfies Record<
  WorkstreamPullRequestCheckKind,
  { glyph: string; tone: WorkstreamPullRequestTone }
>;

const CHECK_KIND_ORDER = Object.values(WorkstreamPullRequestCheckKind);

/** Each provider's name, as the user connects it. */
const PROVIDER_NAMES = {
  [GitProvider.GitHub]: 'GitHub',
  [GitProvider.GitLab]: 'GitLab',
} as const satisfies Record<GitProvider, string>;

/** Each reviewer state's glyph, label and tone, in the order they count. */
const REVIEWER_STATES = {
  [PullRequestReviewerState.Approved]: {
    glyph: '✓',
    label: 'common:workstreamControlPullRequests.reviewApproved',
    count: 'common:workstreamControlPullRequests.reviewsApproved',
    tone: WorkstreamPullRequestTone.Success,
  },
  [PullRequestReviewerState.ChangesRequested]: {
    glyph: '!',
    label: 'common:workstreamControlPullRequests.reviewChangesRequested',
    count: 'common:workstreamControlPullRequests.reviewsChangesRequested',
    tone: WorkstreamPullRequestTone.Warning,
  },
  [PullRequestReviewerState.Commented]: {
    glyph: '·',
    label: 'common:workstreamControlPullRequests.reviewCommented',
    count: 'common:workstreamControlPullRequests.reviewsCommented',
    tone: WorkstreamPullRequestTone.Secondary,
  },
  [PullRequestReviewerState.Requested]: {
    glyph: '○',
    label: 'common:workstreamControlPullRequests.reviewRequested',
    count: 'common:workstreamControlPullRequests.reviewsRequested',
    tone: WorkstreamPullRequestTone.Tertiary,
  },
  [PullRequestReviewerState.Dismissed]: {
    glyph: '·',
    label: 'common:workstreamControlPullRequests.reviewDismissed',
    count: 'common:workstreamControlPullRequests.reviewsDismissed',
    tone: WorkstreamPullRequestTone.Ghost,
  },
} as const satisfies Record<
  PullRequestReviewerState,
  {
    glyph: string;
    label: string;
    count: string;
    tone: WorkstreamPullRequestTone;
  }
>;

const SECTION_TITLES = {
  [WorkstreamPullRequestSection.Checks]:
    'common:workstreamControlPullRequests.checks',
  [WorkstreamPullRequestSection.Reviews]:
    'common:workstreamControlPullRequests.reviews',
  [WorkstreamPullRequestSection.Files]:
    'common:workstreamControlPullRequests.files',
} as const satisfies Record<WorkstreamPullRequestSection, string>;

const SECTION_READ_FAILURES = {
  [WorkstreamPullRequestSection.Checks]:
    'common:workstreamControlPullRequests.checksFailed',
  [WorkstreamPullRequestSection.Reviews]:
    'common:workstreamControlPullRequests.reviewsFailed',
  [WorkstreamPullRequestSection.Files]:
    'common:workstreamControlPullRequests.filesFailed',
} as const satisfies Record<WorkstreamPullRequestSection, string>;

const SUMMARY_SEPARATOR = ' · ';

/**
 * How a check shows. A pending check runs once its runner has it, and is
 * queued until then, as is one the base branch expects that has not
 * reported yet, which holds the merge as much as one waiting on a runner.
 */
function getWorkstreamPullRequestCheckKind(
  check: Pick<Check, 'status' | 'state'>
): WorkstreamPullRequestCheckKind {
  switch (check.status) {
    case PullRequestCheckStatus.Failure:
      return WorkstreamPullRequestCheckKind.Failed;
    case PullRequestCheckStatus.Pending:
      return check.state === PullRequestCheckState.Running ||
        check.state === PullRequestCheckState.Preparing ||
        check.state === PullRequestCheckState.Canceling
        ? WorkstreamPullRequestCheckKind.Running
        : WorkstreamPullRequestCheckKind.Queued;
    case PullRequestCheckStatus.Success:
      return WorkstreamPullRequestCheckKind.Passed;
    case PullRequestCheckStatus.Canceled:
      return WorkstreamPullRequestCheckKind.Canceled;
    case PullRequestCheckStatus.Neutral:
    case PullRequestCheckStatus.Skipped:
      return WorkstreamPullRequestCheckKind.Skipped;
    default:
      return assertNever(check.status);
  }
}

/** The pull request's page of its checks or its changed files, on its provider. */
function getPullRequestPageUrl(
  url: string,
  page: WorkstreamPullRequestSection.Checks | WorkstreamPullRequestSection.Files
): string {
  const gitLab =
    parseSupportedPullRequest(url)?.provider === GitProvider.GitLab;
  const base = url.replace(/\/+$/, '');
  if (page === WorkstreamPullRequestSection.Checks) {
    return `${base}/${gitLab ? 'pipelines' : 'checks'}`;
  }
  return `${base}/${gitLab ? 'diffs' : 'files'}`;
}

function segment(
  text: string,
  tone: WorkstreamPullRequestTone,
  bold?: boolean
): WorkstreamPullRequestSegment {
  return bold ? { text, tone, bold } : { text, tone };
}

function segmentsWidth(segments: readonly WorkstreamPullRequestSegment[]) {
  return segments.reduce((sum, part) => sum + displayWidth(part.text), 0);
}

/** `segments` cut to `width` columns, an ellipsis ending the last one kept. */
function truncateSegments(
  segments: readonly WorkstreamPullRequestSegment[],
  width: number
): WorkstreamPullRequestSegment[] {
  if (segmentsWidth(segments) <= width) return [...segments];
  const kept: WorkstreamPullRequestSegment[] = [];
  let left = width;
  for (const part of segments) {
    const cells = displayWidth(part.text);
    if (cells < left) {
      kept.push(part);
      left -= cells;
      continue;
    }
    kept.push({ ...part, text: truncateEndByDisplayWidth(part.text, left) });
    break;
  }
  return kept;
}

function plainRow(
  segments: readonly WorkstreamPullRequestSegment[],
  width: number,
  action?: WorkstreamPullRequestDetailAction
): WorkstreamPullRequestDetailRow {
  return {
    segments: truncateSegments(segments, width),
    actions: action ? [{ start: 0, end: width, action }] : [],
  };
}

const BLANK_ROW: WorkstreamPullRequestDetailRow = { segments: [], actions: [] };

/** One part of a section's summary, which never splits across rows. */
type SummaryPart = readonly WorkstreamPullRequestSegment[];

function joinSummary(
  parts: readonly SummaryPart[]
): WorkstreamPullRequestSegment[] {
  return parts.flatMap((part, index) =>
    index === 0
      ? [...part]
      : [segment(SUMMARY_SEPARATOR, WorkstreamPullRequestTone.Ghost), ...part]
  );
}

/**
 * A section's heading with its summary on the right, or on the rows under
 * it while the two don't share a row. A click on any of them folds or opens
 * the section.
 */
function headingRows(
  section: WorkstreamPullRequestSection,
  summary: readonly SummaryPart[],
  folded: boolean,
  width: number
): WorkstreamPullRequestDetailRow[] {
  const t = getI18n().t;
  const action: WorkstreamPullRequestDetailAction = {
    kind: WorkstreamPullRequestDetailActionKind.Fold,
    section,
  };
  const title = [
    segment(folded ? '▸ ' : '▾ ', WorkstreamPullRequestTone.Tertiary),
    segment(
      t(SECTION_TITLES[section]),
      WorkstreamPullRequestTone.Emphasis,
      true
    ),
  ];
  const titleWidth = segmentsWidth(title);
  if (summary.length === 0) return [plainRow(title, width, action)];
  const right = joinSummary(summary);
  const rightWidth = segmentsWidth(right);
  if (titleWidth + 2 + rightWidth <= width) {
    return [
      plainRow(
        [
          ...title,
          segment(
            ' '.repeat(width - titleWidth - rightWidth),
            WorkstreamPullRequestTone.Ghost
          ),
          ...right,
        ],
        width,
        action
      ),
    ];
  }
  // Each row takes the parts that fit after the ones before it.
  const lines: SummaryPart[][] = [[]];
  for (const part of summary) {
    const line = lines[lines.length - 1] ?? [];
    const next = [...line, part];
    if (line.length > 0 && segmentsWidth(joinSummary(next)) > width) {
      lines.push([part]);
    } else {
      lines[lines.length - 1] = next;
    }
  }
  return [
    plainRow(title, width, action),
    ...lines.map((parts) => plainRow(joinSummary(parts), width, action)),
  ];
}

interface DetailSection {
  section: WorkstreamPullRequestSection;
  summary: SummaryPart[];
  rows: WorkstreamPullRequestDetailRow[];
  /** Its summary shows on an open heading only where it fits on the heading's row. */
  summaryWhenOpenFitsOnly?: boolean;
}

interface ListedCheck {
  name: string;
  kind: WorkstreamPullRequestCheckKind;
  required: boolean;
  detailsUrl: string | undefined;
  completedAt: number | undefined;
}

/** When a check finished, as far as `time` leaves room. */
function formatCheckTime(
  check: ListedCheck,
  time: WorkstreamPullRequestCheckTime,
  now: number
) {
  const t = getI18n().t;
  if (
    time === WorkstreamPullRequestCheckTime.Hidden ||
    check.kind === WorkstreamPullRequestCheckKind.Running
  ) {
    return '';
  }
  if (check.kind === WorkstreamPullRequestCheckKind.Queued) {
    return t('common:workstreamControlPullRequests.queued');
  }
  if (check.completedAt === undefined) return '';
  const ago = formatElapsed(check.completedAt, now, { ago: true });
  switch (time) {
    case WorkstreamPullRequestCheckTime.Finished:
      return t('common:workstreamControlPullRequests.finishedAgo', { ago });
    case WorkstreamPullRequestCheckTime.Ago:
      return ago;
    default:
      return assertNever(time);
  }
}

/** A section not read yet, or whose read failed: its heading says so, with no rows. */
function sectionReadState(
  section: WorkstreamPullRequestSection,
  read: WorkstreamPullRequestRead<unknown>,
  known: readonly SummaryPart[] = []
): Pick<DetailSection, 'summary' | 'rows'> {
  const t = getI18n().t;
  const state =
    read.kind === WorkstreamPullRequestReadKind.Failed
      ? segment(
          t(SECTION_READ_FAILURES[section]),
          WorkstreamPullRequestTone.Ghost
        )
      : segment(
          t('common:workstreamControlPullRequests.sectionLoading'),
          WorkstreamPullRequestTone.Tertiary
        );
  return { summary: [[state], ...known], rows: [] };
}

function buildChecksSection(
  checks: readonly Check[],
  url: string,
  width: number,
  now: number
): DetailSection {
  const t = getI18n().t;
  const listed: ListedCheck[] = [];
  for (const check of checks) {
    const completedAt =
      check.completedAt === undefined ? NaN : Date.parse(check.completedAt);
    listed.push({
      name: safeDroidText(check.name),
      kind: getWorkstreamPullRequestCheckKind(check),
      required: check.isRequired === true,
      detailsUrl: check.detailsUrl,
      completedAt: Number.isFinite(completedAt) ? completedAt : undefined,
    });
  }
  if (listed.length === 0) {
    return {
      section: WorkstreamPullRequestSection.Checks,
      summary: [
        [
          segment(
            t('common:workstreamControlPullRequests.noChecks'),
            WorkstreamPullRequestTone.Tertiary
          ),
        ],
      ],
      rows: [],
    };
  }
  const count = (kind: WorkstreamPullRequestCheckKind) =>
    listed.filter((check) => check.kind === kind).length;
  const passed = count(WorkstreamPullRequestCheckKind.Passed);
  const skipped = count(WorkstreamPullRequestCheckKind.Skipped);
  // As on GitHub, a skipped check neither passed nor failed: it is counted
  // apart, not against the passed ones.
  const summary = [
    ...(listed.length > skipped
      ? [
          [
            segment(
              t('common:workstreamControlPullRequests.checksPassedOf', {
                passed,
                total: listed.length - skipped,
                count: passed,
              }),
              WorkstreamPullRequestTone.Primary
            ),
          ],
        ]
      : []),
    ...(
      [
        [
          WorkstreamPullRequestCheckKind.Failed,
          'common:workstreamControlPullRequests.checksFailedCount',
          WorkstreamPullRequestTone.Failure,
        ],
        [
          WorkstreamPullRequestCheckKind.Canceled,
          'common:workstreamControlPullRequests.checksCanceled',
          WorkstreamPullRequestTone.Tertiary,
        ],
        [
          WorkstreamPullRequestCheckKind.Running,
          'common:workstreamControlPullRequests.checksRunning',
          WorkstreamPullRequestTone.Warning,
        ],
        [
          WorkstreamPullRequestCheckKind.Queued,
          'common:workstreamControlPullRequests.checksQueued',
          WorkstreamPullRequestTone.Tertiary,
        ],
        [
          WorkstreamPullRequestCheckKind.Skipped,
          'common:workstreamControlPullRequests.checksSkipped',
          WorkstreamPullRequestTone.Tertiary,
        ],
      ] as const
    ).flatMap(([kind, key, tone]) => {
      const value = count(kind);
      return value > 0 ? [[segment(t(key, { count: value }), tone)]] : [];
    }),
  ];
  // Failing checks first, required ones before the rest; then canceled,
  // running and queued ones, then passed ones up to the cap, then one row
  // counting the rest.
  const sorted = listed
    .filter((check) => check.kind !== WorkstreamPullRequestCheckKind.Skipped)
    .sort(
      (left, right) =>
        CHECK_KIND_ORDER.indexOf(left.kind) -
          CHECK_KIND_ORDER.indexOf(right.kind) ||
        (left.kind === WorkstreamPullRequestCheckKind.Failed
          ? Number(right.required) - Number(left.required)
          : 0)
    );
  const unpassed = sorted.filter(
    (check) => check.kind !== WorkstreamPullRequestCheckKind.Passed
  );
  const keep =
    passed <= WORKSTREAM_CONTROL_PR_DETAILS_CHECKS - unpassed.length
      ? passed
      : Math.max(0, WORKSTREAM_CONTROL_PR_DETAILS_CHECKS - unpassed.length - 1);
  const shown = sorted.slice(0, unpassed.length + keep);
  const morePassed = passed - keep;
  const checksUrl = getPullRequestPageUrl(
    url,
    WorkstreamPullRequestSection.Checks
  );
  const required = t('common:workstreamControlPullRequests.required');
  const moreLabel =
    morePassed > 0
      ? t('common:workstreamControlPullRequests.morePassed', {
          count: morePassed,
        })
      : '';
  const skippedLabel =
    skipped > 0
      ? t('common:workstreamControlPullRequests.checksSkipped', {
          count: skipped,
        })
      : '';
  const tagWidth = Math.max(
    displayWidth(moreLabel),
    displayWidth(skippedLabel),
    ...shown.map(
      (check) =>
        displayWidth(check.name) +
        (check.required ? 1 + displayWidth(required) : 0)
    )
  );
  const cellWidth = (time: WorkstreamPullRequestCheckTime) =>
    2 +
    tagWidth +
    (time === WorkstreamPullRequestCheckTime.Hidden
      ? 0
      : 2 +
        Math.max(
          0,
          ...shown.map((check) =>
            displayWidth(formatCheckTime(check, time, now))
          )
        ));
  const gap = WORKSTREAM_CONTROL_PR_DETAILS_CHECK_GAP;
  const twoColumns =
    width >= 2 * cellWidth(WorkstreamPullRequestCheckTime.Finished) + gap;
  const columnWidth = twoColumns ? Math.floor((width - gap) / 2) : width;
  const time =
    columnWidth >= cellWidth(WorkstreamPullRequestCheckTime.Finished)
      ? WorkstreamPullRequestCheckTime.Finished
      : columnWidth >= cellWidth(WorkstreamPullRequestCheckTime.Ago)
        ? WorkstreamPullRequestCheckTime.Ago
        : WorkstreamPullRequestCheckTime.Hidden;
  const cells: {
    segments: WorkstreamPullRequestSegment[];
    action?: WorkstreamPullRequestDetailAction;
  }[] = shown.map((check) => {
    const kind = CHECK_KINDS[check.kind];
    const segments = [
      segment(`${kind.glyph} `, kind.tone),
      segment(check.name, WorkstreamPullRequestTone.Primary),
      ...(check.required
        ? [
            segment(
              ` ${required}`,
              check.kind === WorkstreamPullRequestCheckKind.Failed
                ? WorkstreamPullRequestTone.Warning
                : WorkstreamPullRequestTone.Tertiary
            ),
          ]
        : []),
    ];
    const finished = formatCheckTime(check, time, now);
    if (finished !== '') {
      segments.push(
        segment(
          `${' '.repeat(2 + tagWidth - segmentsWidth(segments) + 2)}${finished}`,
          WorkstreamPullRequestTone.Tertiary
        )
      );
    }
    return {
      segments: truncateSegments(segments, columnWidth),
      action: check.detailsUrl
        ? {
            kind: WorkstreamPullRequestDetailActionKind.Open,
            url: check.detailsUrl,
          }
        : undefined,
    };
  });
  const openChecks: WorkstreamPullRequestDetailAction = {
    kind: WorkstreamPullRequestDetailActionKind.Open,
    url: checksUrl,
  };
  if (morePassed > 0) {
    cells.push({
      segments: truncateSegments(
        [
          segment('✓ ', WorkstreamPullRequestTone.Success),
          segment(moreLabel, WorkstreamPullRequestTone.Tertiary),
        ],
        columnWidth
      ),
      action: openChecks,
    });
  }
  if (skipped > 0) {
    cells.push({
      segments: truncateSegments(
        [
          segment(
            `${CHECK_KINDS[WorkstreamPullRequestCheckKind.Skipped].glyph} `,
            WorkstreamPullRequestTone.Tertiary
          ),
          segment(skippedLabel, WorkstreamPullRequestTone.Tertiary),
        ],
        columnWidth
      ),
      action: openChecks,
    });
  }
  // Two columns fill down the first before the second.
  const rowCount = Math.ceil(cells.length / (twoColumns ? 2 : 1));
  const rows: WorkstreamPullRequestDetailRow[] = [];
  for (let index = 0; index < rowCount; index += 1) {
    const segments: WorkstreamPullRequestSegment[] = [];
    const actions: WorkstreamPullRequestDetailHit[] = [];
    const pair = [
      cells[index],
      twoColumns ? cells[index + rowCount] : undefined,
    ];
    pair.forEach((cell, column) => {
      if (!cell) return;
      const start = column * (columnWidth + gap);
      if (column > 0) {
        segments.push(
          segment(
            ' '.repeat(Math.max(0, start - segmentsWidth(segments))),
            WorkstreamPullRequestTone.Ghost
          )
        );
      }
      segments.push(...cell.segments);
      if (cell.action) {
        actions.push({ start, end: start + columnWidth, action: cell.action });
      }
    });
    rows.push({ segments, actions });
  }
  return { section: WorkstreamPullRequestSection.Checks, summary, rows };
}

function buildReviewsSection(
  reviewers: readonly Reviewer[],
  width: number
): DetailSection {
  const t = getI18n().t;
  const summary = Object.entries(REVIEWER_STATES).flatMap(([state, shown]) => {
    const count = reviewers.filter(
      (reviewer) => reviewer.state === state
    ).length;
    return count > 0 ? [[segment(t(shown.count, { count }), shown.tone)]] : [];
  });
  if (reviewers.length === 0) {
    return {
      section: WorkstreamPullRequestSection.Reviews,
      summary: [
        [
          segment(
            t('common:workstreamControlPullRequests.reviewsNone'),
            WorkstreamPullRequestTone.Tertiary
          ),
        ],
      ],
      rows: [
        plainRow(
          [
            segment(
              t('common:workstreamControlPullRequests.noReviews'),
              WorkstreamPullRequestTone.Tertiary
            ),
          ],
          width
        ),
      ],
      summaryWhenOpenFitsOnly: true,
    };
  }
  // Verdicts before requests, as the summary counts them; a login too long
  // for the row gives way to the verdict.
  const states = Object.keys(REVIEWER_STATES);
  const sorted = reviewers
    .map((reviewer) => ({ ...reviewer, login: safeDroidText(reviewer.login) }))
    .sort(
      (left, right) => states.indexOf(left.state) - states.indexOf(right.state)
    );
  const labelWidth = Math.max(
    ...sorted.map((reviewer) =>
      displayWidth(t(REVIEWER_STATES[reviewer.state].label))
    )
  );
  const loginWidth = Math.max(
    1,
    Math.min(
      Math.max(...sorted.map((reviewer) => displayWidth(reviewer.login))),
      width - 4 - labelWidth
    )
  );
  return {
    section: WorkstreamPullRequestSection.Reviews,
    summary,
    rows: sorted.map((reviewer) => {
      const shown = REVIEWER_STATES[reviewer.state];
      const dismissed = reviewer.state === PullRequestReviewerState.Dismissed;
      return plainRow(
        [
          segment(`${shown.glyph} `, shown.tone),
          segment(
            padEndByDisplayWidth(
              truncateEndByDisplayWidth(reviewer.login, loginWidth),
              loginWidth
            ),
            dismissed
              ? WorkstreamPullRequestTone.Ghost
              : WorkstreamPullRequestTone.Primary
          ),
          segment(`  ${t(shown.label)}`, shown.tone),
        ],
        width
      );
    }),
    summaryWhenOpenFitsOnly: true,
  };
}

function buildFilesSection(
  row: WorkstreamPullRequestRow,
  read: WorkstreamPullRequestRead<{
    files: readonly PullRequestChangedFile[];
    totalFiles: number;
  }>,
  width: number
): DetailSection {
  const t = getI18n().t;
  const diffPart: SummaryPart[] =
    row.additions === undefined || row.deletions === undefined
      ? []
      : [
          [
            segment(`+${row.additions}`, WorkstreamPullRequestTone.Additions),
            segment(` -${row.deletions}`, WorkstreamPullRequestTone.Deletions),
          ],
        ];
  if (read.kind !== WorkstreamPullRequestReadKind.Read) {
    return {
      section: WorkstreamPullRequestSection.Files,
      ...sectionReadState(WorkstreamPullRequestSection.Files, read, diffPart),
    };
  }
  const { files, totalFiles } = read.value;
  const sorted = [...files].sort(
    (left, right) =>
      (right.additions ?? 0) +
      (right.deletions ?? 0) -
      (left.additions ?? 0) -
      (left.deletions ?? 0)
  );
  const capped =
    totalFiles > WORKSTREAM_CONTROL_PR_DETAILS_FILES ||
    totalFiles > sorted.length;
  const shown = capped
    ? sorted.slice(0, WORKSTREAM_CONTROL_PR_DETAILS_FILES - 1)
    : sorted;
  const sum = (key: 'additions' | 'deletions') =>
    shown.reduce((total, file) => total + (file[key] ?? 0), 0);
  const restCount = totalFiles - shown.length;
  // The rest's counts are what the totals leave, since the provider may not
  // list every file; without totals, the listed ones add up.
  const rest = sorted.slice(shown.length);
  const restAdditions =
    row.additions === undefined
      ? rest.reduce((total, file) => total + (file.additions ?? 0), 0)
      : Math.max(0, row.additions - sum('additions'));
  const restDeletions =
    row.deletions === undefined
      ? rest.reduce((total, file) => total + (file.deletions ?? 0), 0)
      : Math.max(0, row.deletions - sum('deletions'));
  const lines: {
    path: string;
    additions?: number;
    deletions?: number;
    more: boolean;
  }[] = [
    ...shown.map((file) => ({ ...file, more: false })),
    ...(capped && restCount > 0
      ? [
          {
            path: t('common:workstreamControlPullRequests.moreFiles', {
              count: restCount,
            }),
            additions: restAdditions,
            deletions: restDeletions,
            more: true,
          },
        ]
      : []),
  ];
  const counted = (line: (typeof lines)[number]) =>
    line.additions !== undefined && line.deletions !== undefined;
  const countWidth = Math.max(
    0,
    ...lines
      .filter(counted)
      .map((line) => displayWidth(`+${line.additions} -${line.deletions}`))
  );
  const bars = width >= WORKSTREAM_CONTROL_PR_DETAILS_BAR_MIN_WIDTH;
  const barCells = WORKSTREAM_CONTROL_PR_DETAILS_BAR_CELLS;
  const largest = Math.max(
    1,
    ...shown.map((file) => (file.additions ?? 0) + (file.deletions ?? 0))
  );
  const filesUrl = getPullRequestPageUrl(
    row.pullRequest.url,
    WorkstreamPullRequestSection.Files
  );
  const rows = lines.map((line) => {
    const pathWidth = Math.max(
      1,
      width - (countWidth > 0 ? countWidth + 2 : 0) - (bars ? barCells + 1 : 0)
    );
    const path = line.more
      ? truncateEndByDisplayWidth(line.path, pathWidth)
      : renderTerminalLine(
          [textSegment(safeDroidText(line.path))],
          pathWidth,
          TerminalTruncationPosition.Start
        );
    const segments = [
      segment(
        padEndByDisplayWidth(path, pathWidth),
        line.more
          ? WorkstreamPullRequestTone.Tertiary
          : WorkstreamPullRequestTone.Primary
      ),
    ];
    if (countWidth > 0) {
      if (counted(line)) {
        const additions = `+${line.additions ?? 0}`;
        const deletions = `-${line.deletions ?? 0}`;
        segments.push(
          segment(
            `  ${' '.repeat(countWidth - displayWidth(`${additions} ${deletions}`))}`,
            WorkstreamPullRequestTone.Ghost
          ),
          segment(additions, WorkstreamPullRequestTone.Additions),
          segment(` ${deletions}`, WorkstreamPullRequestTone.Deletions)
        );
      } else {
        segments.push(
          segment(' '.repeat(countWidth + 2), WorkstreamPullRequestTone.Ghost)
        );
      }
    }
    if (bars && !line.more) {
      // As on GitHub: the bar's length is the file's share of the largest
      // file, split green and red by its lines.
      const lineCount = (line.additions ?? 0) + (line.deletions ?? 0);
      const fill =
        lineCount > 0
          ? Math.min(
              barCells,
              Math.max(1, Math.round((barCells * lineCount) / largest))
            )
          : 0;
      const green =
        lineCount > 0
          ? Math.round((fill * (line.additions ?? 0)) / lineCount)
          : 0;
      segments.push(
        segment(' ', WorkstreamPullRequestTone.Ghost),
        segment('■'.repeat(green), WorkstreamPullRequestTone.Additions),
        segment('■'.repeat(fill - green), WorkstreamPullRequestTone.Deletions),
        segment('■'.repeat(barCells - fill), WorkstreamPullRequestTone.Ghost)
      );
    }
    return plainRow(
      segments,
      width,
      line.more
        ? { kind: WorkstreamPullRequestDetailActionKind.Open, url: filesUrl }
        : undefined
    );
  });
  return {
    section: WorkstreamPullRequestSection.Files,
    summary: [
      [
        segment(
          t('common:workstreamControlPullRequests.fileCount', {
            count: totalFiles,
          }),
          WorkstreamPullRequestTone.Tertiary
        ),
      ],
      ...diffPart,
    ],
    rows,
  };
}

/** The read's answer; one the provider could not give reads as failed. */
function readValue<T extends { status: 'ok' }>(
  read: WorkstreamPullRequestRead<T | PullRequestReadUnavailable>
): WorkstreamPullRequestRead<T> {
  if (read.kind !== WorkstreamPullRequestReadKind.Read) return read;
  const { value } = read;
  return value.status === 'unavailable'
    ? { kind: WorkstreamPullRequestReadKind.Failed }
    : { kind: WorkstreamPullRequestReadKind.Read, value };
}

function isNotConnected(
  read: WorkstreamPullRequestRead<{ status: 'ok' } | PullRequestReadUnavailable>
): boolean {
  return (
    read.kind === WorkstreamPullRequestReadKind.Read &&
    read.value.status === 'unavailable' &&
    read.value.reason === PullRequestDiffUnavailableReason.NotConnected
  );
}

/**
 * Without a provider connection, what the list's read says: the checks
 * that passed and the lines changed, then a row saying how to see more.
 */
function buildRollupRows(
  row: WorkstreamPullRequestRow,
  width: number
): WorkstreamPullRequestDetailRow[] {
  const t = getI18n().t;
  const labels = {
    checks: t('common:workstreamControlPullRequests.checks'),
    files: t('common:workstreamControlPullRequests.files'),
  };
  const labelWidth =
    Math.max(displayWidth(labels.checks), displayWidth(labels.files)) + 2;
  const label = (text: string) =>
    segment(
      padEndByDisplayWidth(text, labelWidth),
      WorkstreamPullRequestTone.Emphasis,
      true
    );
  const rows: WorkstreamPullRequestDetailRow[] = [];
  const counts = row.checkCounts;
  // As in the checks' summary, skipped checks count against none: the
  // total leaves them out where the read tells them apart.
  const total =
    counts?.succeeded === undefined
      ? (counts?.total ?? 0)
      : counts.succeeded + counts.failed + counts.pending;
  if (counts && total > 0) {
    const passed =
      counts.succeeded ?? Math.max(0, total - counts.pending - counts.failed);
    rows.push(
      plainRow(
        [
          label(labels.checks),
          segment(
            t('common:workstreamControlPullRequests.checksPassedOf', {
              passed,
              total,
              count: passed,
            }),
            WorkstreamPullRequestTone.Primary
          ),
        ],
        width
      )
    );
  }
  if (row.additions !== undefined && row.deletions !== undefined) {
    rows.push(
      plainRow(
        [
          label(labels.files),
          segment(`+${row.additions}`, WorkstreamPullRequestTone.Additions),
          segment(` -${row.deletions}`, WorkstreamPullRequestTone.Deletions),
        ],
        width
      )
    );
  }
  if (rows.length > 0) rows.push(BLANK_ROW);
  const provider = parseSupportedPullRequest(row.pullRequest.url)?.provider;
  for (const line of wrapTextToPhysicalRows(
    t('common:workstreamControlPullRequests.connect', {
      provider: PROVIDER_NAMES[provider ?? GitProvider.GitHub],
    }),
    width
  )) {
    rows.push(
      plainRow([segment(line, WorkstreamPullRequestTone.Tertiary)], width)
    );
  }
  return rows;
}

/** The title's text on each row it wraps to, the last cut where more is left. */
function wrapPullRequestTitle(
  title: string,
  width: number,
  maxRows: number
): string[] {
  // The wrapped rows keep the title's spaces, so a row can start with the
  // one it broke at, and the rows join back with no separator.
  const lines = wrapTextToPhysicalRows(title, Math.max(1, width));
  const shown =
    lines.length <= maxRows
      ? lines
      : [
          ...lines.slice(0, maxRows - 1),
          truncateEndByDisplayWidth(
            lines
              .slice(maxRows - 1)
              .join('')
              .trimStart(),
            width
          ),
        ];
  return shown.map((line) => line.trimStart());
}

/**
 * The PRs tab's details of `row` in `width` by `rows`: its title, wrapped
 * to two rows, or one in fewer than
 * {@link WORKSTREAM_CONTROL_PR_DETAILS_FULL_ROWS}, which also folds every
 * section the user has not opened and drops the blank rows. Under the title
 * the rows scroll: a loading row until a section is read, the list's
 * rollup without a provider connection, or the Checks, Reviews and Files
 * changed sections. A section folds to its heading, as the user last chose
 * in `folds`, else when its rows would take more than half the rows.
 */
export function layoutWorkstreamPullRequestDetails({
  row,
  details,
  width,
  rows: height,
  folds: chosen,
  now,
}: {
  row: WorkstreamPullRequestRow;
  details: WorkstreamPullRequestDetails | undefined;
  width: number;
  rows: number;
  folds: Partial<Record<WorkstreamPullRequestSection, boolean>>;
  now: number;
}): WorkstreamPullRequestDetailsLayout {
  const t = getI18n().t;
  const compact = height < WORKSTREAM_CONTROL_PR_DETAILS_FULL_ROWS;
  const titleIndent =
    WORKSTREAM_CONTROL_PR_REFERENCE_COLUMN + displayWidth(row.reference) + 2;
  const titleLines = wrapPullRequestTitle(
    row.title,
    width - titleIndent,
    Math.max(
      1,
      Math.min(height, compact ? 1 : WORKSTREAM_CONTROL_PR_DETAILS_TITLE_ROWS)
    )
  );
  const gap = !compact && height > titleLines.length;
  const bodyRows = Math.max(0, height - titleLines.length - (gap ? 1 : 0));
  const loading: WorkstreamPullRequestRead<never> = {
    kind: WorkstreamPullRequestReadKind.Loading,
  };
  const checks = details?.checks ?? loading;
  const reviewers = details?.reviewers ?? loading;
  const files = details?.files ?? loading;
  const layout = { titleLines, titleIndent, gap, bodyRows };
  if (
    [checks, reviewers, files].every(
      (read) => read.kind === WorkstreamPullRequestReadKind.Loading
    )
  ) {
    return {
      ...layout,
      rows: [
        plainRow(
          [
            segment(
              t('common:workstreamControlPullRequests.loading'),
              WorkstreamPullRequestTone.Tertiary
            ),
          ],
          width
        ),
      ],
      folds: null,
    };
  }
  if ([checks, reviewers, files].some(isNotConnected)) {
    return { ...layout, rows: buildRollupRows(row, width), folds: null };
  }
  const checksRead = readValue(checks);
  const reviewersRead = readValue(reviewers);
  const [checksSection, reviewsSection, filesSection]: [
    DetailSection,
    DetailSection,
    DetailSection,
  ] = [
    checksRead.kind === WorkstreamPullRequestReadKind.Read
      ? buildChecksSection(
          checksRead.value.checks,
          row.pullRequest.url,
          width,
          now
        )
      : {
          section: WorkstreamPullRequestSection.Checks,
          ...sectionReadState(WorkstreamPullRequestSection.Checks, checksRead),
        },
    reviewersRead.kind === WorkstreamPullRequestReadKind.Read
      ? buildReviewsSection(reviewersRead.value.reviewers, width)
      : {
          section: WorkstreamPullRequestSection.Reviews,
          ...sectionReadState(
            WorkstreamPullRequestSection.Reviews,
            reviewersRead
          ),
        },
    buildFilesSection(row, readValue(files), width),
  ];
  const isFolded = (section: DetailSection) =>
    chosen[section.section] ??
    (compact || 1 + section.rows.length > Math.floor(bodyRows / 2));
  const resolved = {
    [WorkstreamPullRequestSection.Checks]: isFolded(checksSection),
    [WorkstreamPullRequestSection.Reviews]: isFolded(reviewsSection),
    [WorkstreamPullRequestSection.Files]: isFolded(filesSection),
  };
  const rows: WorkstreamPullRequestDetailRow[] = [];
  [checksSection, reviewsSection, filesSection].forEach((section, index) => {
    const folded = resolved[section.section];
    if (index > 0 && !compact) rows.push(BLANK_ROW);
    const summary =
      section.summaryWhenOpenFitsOnly &&
      !folded &&
      segmentsWidth([
        segment('▾ ', WorkstreamPullRequestTone.Tertiary),
        segment(
          t(SECTION_TITLES[section.section]),
          WorkstreamPullRequestTone.Emphasis
        ),
      ]) +
        2 +
        segmentsWidth(joinSummary(section.summary)) >
        width
        ? []
        : section.summary;
    rows.push(...headingRows(section.section, summary, folded, width));
    if (!folded) rows.push(...section.rows);
  });
  return { ...layout, rows, folds: resolved };
}

/**
 * What the pull request's checks and reviews are read as of: everything the
 * list's read says of it that moves when they do. Checks can finish without
 * moving `updatedAt`, so their counts and rollup count too.
 */
export function getPullRequestDetailsFingerprint(
  metadata: PullRequestMetadataEntry | undefined
): string {
  return JSON.stringify([
    metadata?.headSha,
    metadata?.updatedAt,
    metadata?.checkCounts,
    metadata?.checkStatus,
    metadata?.reviewDecision,
  ]);
}

/**
 * What the pull request's changed files are read as of: its head, and its
 * base, which retargeting moves without the head.
 */
export function getPullRequestFilesRevision(
  metadata: PullRequestMetadataEntry | undefined
): string {
  return JSON.stringify([metadata?.headSha, metadata?.baseSha]);
}

/**
 * Whether the details lay out and draw `next` as they do `previous`: the
 * fields they read are the same.
 */
export function sameDetailsRow(
  previous: WorkstreamPullRequestRow,
  next: WorkstreamPullRequestRow
): boolean {
  return (
    previous.pullRequest.url === next.pullRequest.url &&
    previous.title === next.title &&
    previous.reference === next.reference &&
    previous.additions === next.additions &&
    previous.deletions === next.deletions &&
    previous.read === next.read &&
    previous.checkStatus === next.checkStatus &&
    previous.status === next.status &&
    isDeepStrictEqual(previous.checkCounts, next.checkCounts)
  );
}

/**
 * What a click at `row` and `column` of the details of the pull request
 * at `url` does, `row` counting from their first and `scroll` rows
 * scrolled under the title. The title's number opens the pull request, as
 * the list's do, since terminals reporting the mouse don't follow its link.
 */
export function resolvePullRequestDetailsClick(
  layout: WorkstreamPullRequestDetailsLayout,
  scroll: number,
  { row, column, url }: { row: number; column: number; url: string }
): WorkstreamPullRequestDetailAction | undefined {
  if (
    row === 0 &&
    column >= WORKSTREAM_CONTROL_PR_REFERENCE_COLUMN &&
    column < layout.titleIndent - 2
  ) {
    return { kind: WorkstreamPullRequestDetailActionKind.Open, url };
  }
  const top = layout.titleLines.length + (layout.gap ? 1 : 0);
  if (row < top || row - top >= layout.bodyRows) return undefined;
  return layout.rows[scroll + row - top]?.actions.find(
    (candidate) => column >= candidate.start && column < candidate.end
  )?.action;
}
