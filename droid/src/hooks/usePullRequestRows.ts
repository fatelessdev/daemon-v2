import { useMemo, useRef, useSyncExternalStore } from 'react';

import type { PullRequestRows } from '@/components/pull-requests/types';
import { buildPullRequestRows } from '@/components/pull-requests/utils';
import { useMountEffect } from '@/hooks/useMountEffect';
import { UNREADABLE_PULL_REQUEST_STATUS } from '@/services/droids-view/constants';
import { collectSessionPullRequests } from '@/services/droids-view/droidState';
import type { PullRequestStatusStore } from '@/services/droids-view/PullRequestStatusStore';
import type { PullRequestSession } from '@/services/droids-view/types';

import type { PullRequestFieldGroup } from '@factory/common/api/pull-requests';

const noopSubscribe = () => () => {};

const getUnreadable = () => UNREADABLE_PULL_REQUEST_STATUS;

/**
 * The sessions' open pull requests as a list of them shows them, which
 * `store` keeps reading while the caller is mounted. Without a store,
 * nothing reads them, so each shows what its sessions recorded. With
 * `includeSettled`, merged and closed ones stay in the rows, and the store
 * reads them as well; `fields` are read besides the store's default groups.
 */
export function usePullRequestRows(
  store: PullRequestStatusStore | null,
  sessions: readonly PullRequestSession[],
  {
    includeSettled = false,
    fields,
  }: {
    includeSettled?: boolean;
    fields?: readonly PullRequestFieldGroup[];
  } = {}
): PullRequestRows {
  const status = useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    store?.getSnapshot ?? getUnreadable
  );
  const pullRequests = useMemo(
    () => collectSessionPullRequests(sessions),
    [sessions]
  );
  const rows = useMemo(
    () => buildPullRequestRows({ pullRequests, status, includeSettled }),
    [pullRequests, status, includeSettled]
  );
  const pullRequestsRef = useRef(pullRequests);
  pullRequestsRef.current = pullRequests;
  useMountEffect(() =>
    store?.hold(
      () => pullRequestsRef.current.map(({ pullRequest }) => pullRequest),
      fields,
      { readSettled: includeSettled }
    )
  );
  return {
    rows,
    hasPullRequests: pullRequests.length > 0,
    readFailed: status.failed,
  };
}
