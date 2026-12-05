import { Box, Text } from 'ink';
import { memo, useSyncExternalStore } from 'react';

import { assertNever } from '@factory/utils/errors';

import { COLORS } from '@/components/chat/themedColors';
import { MC_COLORS } from '@/components/mission-control/constants';
import { getPullRequestStateCheck } from '@/components/pull-requests/utils';
import { WORKSTREAM_CONTROL_PR_DETAILS_READ_DELAY_MS } from '@/components/workstream-control/constants';
import {
  type WorkstreamPullRequestReadGroup,
  WorkstreamPullRequestTone,
} from '@/components/workstream-control/enums';
import { getPullRequestDetailsCache } from '@/components/workstream-control/PullRequestDetailsCache';
import type {
  WorkstreamPullRequestDetails,
  WorkstreamPullRequestDetailsLayout,
  WorkstreamPullRequestRow,
} from '@/components/workstream-control/types';
import { useMountEffect } from '@/hooks/useMountEffect';
import { useRepaintOnThemeChange } from '@/hooks/useRepaintOnThemeChange';
import { makeHyperlink } from '@/utils/hyperlinks';

/** A tone's color, read as it draws so a theme change reaches it. */
function getToneColor(tone: WorkstreamPullRequestTone): string {
  switch (tone) {
    case WorkstreamPullRequestTone.Emphasis:
      return MC_COLORS.emphasis;
    case WorkstreamPullRequestTone.Primary:
      return COLORS.text.primary;
    case WorkstreamPullRequestTone.Secondary:
      return MC_COLORS.secondary;
    case WorkstreamPullRequestTone.Tertiary:
      return MC_COLORS.tertiary;
    case WorkstreamPullRequestTone.Ghost:
      return MC_COLORS.ghost;
    case WorkstreamPullRequestTone.Success:
      return COLORS.success;
    case WorkstreamPullRequestTone.Failure:
      return COLORS.error;
    case WorkstreamPullRequestTone.Warning:
      return COLORS.warning;
    case WorkstreamPullRequestTone.Additions:
      return MC_COLORS.done;
    case WorkstreamPullRequestTone.Deletions:
      return MC_COLORS.fail;
    default:
      return assertNever(tone);
  }
}

/** What the PRs tab read of each pull request it showed. */
export function usePullRequestDetails(): ReadonlyMap<
  string,
  WorkstreamPullRequestDetails
> {
  const cache = getPullRequestDetailsCache();
  return useSyncExternalStore(cache.subscribe, cache.getSnapshot);
}

/**
 * Reads `group` of the selected pull request's details once the selection
 * rests on it, as {@link WORKSTREAM_CONTROL_PR_DETAILS_READ_DELAY_MS} long,
 * and drops the reads still under way when it moves on. Keyed by the pull
 * request, the group and the version it reads, so a new version reads again.
 */
export function PullRequestDetailsReader({
  url,
  group,
  version,
}: {
  url: string;
  group: WorkstreamPullRequestReadGroup;
  version: string;
}): null {
  useMountEffect(() => {
    let release: (() => void) | undefined;
    const timer = setTimeout(() => {
      release = getPullRequestDetailsCache().request({
        url,
        group,
        version,
      });
    }, WORKSTREAM_CONTROL_PR_DETAILS_READ_DELAY_MS);
    return () => {
      clearTimeout(timer);
      release?.();
    };
  });
  return null;
}

/**
 * The PRs tab's details of the selected pull request under its list: its
 * title, bold, then the rows `layout` laid out, from `scroll`.
 */
export const PullRequestDetailsPane = memo(function PullRequestDetailsPane({
  row,
  layout,
  scroll,
  width,
  rows,
}: {
  row: WorkstreamPullRequestRow;
  layout: WorkstreamPullRequestDetailsLayout;
  scroll: number;
  width: number;
  rows: number;
}) {
  useRepaintOnThemeChange();
  const inner = Math.max(1, width - 2);
  const check = getPullRequestStateCheck(row);
  const shown = layout.rows.slice(scroll, scroll + layout.bodyRows);
  return (
    <Box width={width} height={rows} flexDirection="column" paddingX={1}>
      {layout.titleLines.map((line, index) => (
        <Box key={`title-${index}`} width={inner} height={1}>
          <Text wrap="truncate-end">
            {index === 0 ? (
              <>
                <Text color={check?.color ?? MC_COLORS.ghost}>
                  {`${check?.glyph ?? '·'} `}
                </Text>
                <Text color={MC_COLORS.ref} underline>
                  {makeHyperlink(row.reference, row.pullRequest.url)}
                </Text>
                <Text>{'  '}</Text>
              </>
            ) : (
              <Text>{' '.repeat(layout.titleIndent)}</Text>
            )}
            <Text color={COLORS.text.primary} bold>
              {line}
            </Text>
          </Text>
        </Box>
      ))}
      {layout.gap ? <Box width={inner} height={1} /> : null}
      {shown.map((detailRow, index) => (
        <Box key={`row-${scroll + index}`} width={inner} height={1}>
          <Text wrap="truncate-end">
            {detailRow.segments.map((part, partIndex) => (
              <Text
                key={partIndex}
                color={getToneColor(part.tone)}
                bold={part.bold}
              >
                {part.text}
              </Text>
            ))}
          </Text>
        </Box>
      ))}
    </Box>
  );
});
