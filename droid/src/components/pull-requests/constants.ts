import type { PullRequestColumns } from '@/components/pull-requests/types';

/** A list of pull requests drops its optional columns before its title narrows past this. */
export const PULL_REQUEST_LIST_MIN_TITLE_WIDTH = 24;

/** The owner column, a session's title, truncates past this. */
export const PULL_REQUEST_LIST_MAX_OWNER_WIDTH = 20;

/** The repository column truncates past this. */
export const PULL_REQUEST_LIST_MAX_REPOSITORY_WIDTH = 20;

/** Cells of a pull request's checks bar. */
export const PULL_REQUEST_CHECKS_BAR_WIDTH = 8;

/** Between columns. */
export const PULL_REQUEST_LIST_COLUMN_GAP = '  ';

/** A list of pull requests' columns, left to right. */
export const PULL_REQUEST_LIST_COLUMNS: readonly (keyof PullRequestColumns)[] =
  [
    'reference',
    'title',
    'repository',
    'checks',
    'comments',
    'owner',
    'updated',
  ];

/** The columns whose cells end at the column's right edge. */
export const PULL_REQUEST_LIST_END_ALIGNED_COLUMNS: ReadonlySet<
  keyof PullRequestColumns
> = new Set(['comments', 'updated']);
