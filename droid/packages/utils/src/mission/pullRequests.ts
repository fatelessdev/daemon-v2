import { PullRequestState } from '@factory/common/api/pull-requests';

import { getActedOnPullRequestState } from '../sessionArtifacts';
import { MISSION_V2_PULL_REQUEST_GROUP_ORDER } from './constants';
import { MissionV2PullRequestGroupKind } from './enums';
import { getMissionMetadataTimestampMs } from './missionMetadataTimestamps';

import type { ActedOnPullRequest } from '../sessionArtifacts';
import type {
  MissionV2PullRequestGroup,
  MissionV2PullRequestPlacement,
} from './types';
import type { PullRequestMetadata } from '@factory/common/api/pull-requests';

/**
 * Where a mission's pull request sits in the PRs pane, from the provider's
 * metadata when it was read and the sessions' records otherwise.
 */
export function getMissionV2PullRequestPlacement({
  metadata,
  pullRequest,
}: {
  metadata:
    | Pick<PullRequestMetadata, 'isDraft' | 'openedAt' | 'state' | 'updatedAt'>
    | undefined;
  pullRequest: Pick<ActedOnPullRequest, 'lastAction' | 'recordedAtMs'>;
}): MissionV2PullRequestPlacement {
  return {
    status: getActedOnPullRequestState({
      lastAction: pullRequest.lastAction,
      state: metadata?.state,
    }),
    // Only the provider knows a draft; without its metadata the row is not
    // guessed to be one.
    isDraft:
      metadata?.state === PullRequestState.Open && metadata.isDraft === true,
    updatedAtMs:
      getMissionMetadataTimestampMs(metadata?.updatedAt) ??
      getMissionMetadataTimestampMs(metadata?.openedAt) ??
      pullRequest.recordedAtMs,
  };
}

type MissionV2PullRequestGroupable = MissionV2PullRequestPlacement & {
  pullRequest: Pick<ActedOnPullRequest, 'number' | 'url'>;
};

/** Newest change first, then the higher number, then the URL. */
function compareMissionV2PullRequests(
  a: MissionV2PullRequestGroupable,
  b: MissionV2PullRequestGroupable
): number {
  return (
    b.updatedAtMs - a.updatedAtMs ||
    b.pullRequest.number - a.pullRequest.number ||
    a.pullRequest.url.localeCompare(b.pullRequest.url)
  );
}

const GROUP_KIND_BY_STATE: Record<
  PullRequestState,
  MissionV2PullRequestGroupKind
> = {
  [PullRequestState.Open]: MissionV2PullRequestGroupKind.Open,
  [PullRequestState.Closed]: MissionV2PullRequestGroupKind.Closed,
  [PullRequestState.Merged]: MissionV2PullRequestGroupKind.Merged,
};

function getMissionV2PullRequestGroupKind(
  row: MissionV2PullRequestPlacement
): MissionV2PullRequestGroupKind {
  return row.isDraft
    ? MissionV2PullRequestGroupKind.Draft
    : GROUP_KIND_BY_STATE[row.status];
}

/** Groups rows by kind in display order, newest change first; empty groups are omitted. */
export function groupMissionV2PullRequests<
  Row extends MissionV2PullRequestGroupable,
>(rows: readonly Row[]): MissionV2PullRequestGroup<Row>[] {
  return MISSION_V2_PULL_REQUEST_GROUP_ORDER.flatMap((kind) => {
    const members = rows
      .filter((row) => getMissionV2PullRequestGroupKind(row) === kind)
      .sort(compareMissionV2PullRequests);
    return members.length > 0 ? [{ kind, pullRequests: members }] : [];
  });
}
