import { useMemo, useRef, useSyncExternalStore } from 'react';

import type { PullRequestRows } from '@/components/pull-requests/types';
import { buildPullRequestRows } from '@/components/pull-requests/utils';
import { useMountEffect } from '@/hooks/useMountEffect';
import { UNREADABLE_PULL_REQUEST_STATUS } from '@/services/droids-view/constants';
import { collectSessionPullRequests } from '@/services/droids-view/droidState';
import type { PullRequestStatusStore } from '@/services/droids-view/PullRequestStatusStore';
import type { PullRequestSession } from '@/services/droids-view/types';

const noopSubscribe = () => () => {};

const getUnreadable = () => UNREADABLE_PULL_REQUEST_STATUS;

/**
 * The sessions' open pull requests as a list of them shows them, which
 * `store` keeps reading while the caller is mounted. Without a store,
 * nothing reads them, so each shows what its sessions recorded.
 */
export function usePullRequestRows(
  store: PullRequestStatusStore | null,
  sessions: readonly PullRequestSession[]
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
    () => buildPullRequestRows({ pullRequests, status }),
    [pullRequests, status]
  );
  const pullRequestsRef = useRef(pullRequests);
  pullRequestsRef.current = pullRequests;
  useMountEffect(() =>
    store?.hold(() =>
      pullRequestsRef.current.map(({ pullRequest }) => pullRequest)
    )
  );
  return {
    rows,
    hasPullRequests: pullRequests.length > 0,
    readFailed: status.failed,
  };
}
