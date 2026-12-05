import { Box, Text } from 'ink';

import { MissionV2SessionKind } from '@factory/common/session';

import { COLORS } from '@/components/chat/themedColors';
import { dropLowestRanked } from '@/components/mission-control/utils/text';
import type { MissionRosterLineProps } from '@/components/mission-roster/types';
import {
  countActiveRosterSubagents,
  showsMissionRosterLine,
} from '@/components/mission-roster/utils';
import { Spinner } from '@/components/Spinner';
import { getWorkstreamControlChord } from '@/components/workstream-control/utils';
import type { MissionRosterModel } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { formatChordLabelForFooter } from '@/keyboard/keyboardChords';
import { DroidGroup } from '@/services/droids-view/enums';
import { displayWidth } from '@/utils/displayWidth';

import type { TFunction } from 'i18next';

interface LinePart {
  text: string;
  color?: string;
  bold?: boolean;
  /** Parts that go when the line is too wide, lowest first; others stay. */
  dropRank?: number;
}

const PART_SEPARATOR = ' · ';
const HINTS_GAP = '   ';

function joinedWidth(parts: readonly LinePart[]): number {
  return displayWidth(parts.map((part) => part.text).join(PART_SEPARATOR));
}

function lineWidth(
  status: readonly LinePart[],
  hints: readonly LinePart[]
): number {
  return (
    joinedWidth(status) +
    (hints.length > 0 ? HINTS_GAP.length + joinedWidth(hints) : 0)
  );
}

/** Drops the lowest ranked parts until the line fits in `width`. */
function fitLine(
  status: readonly LinePart[],
  hints: readonly LinePart[],
  width: number
): { status: LinePart[]; hints: LinePart[] } {
  const split = (shown: readonly LinePart[]) => {
    const kept = new Set(shown);
    return {
      status: status.filter((part) => kept.has(part)),
      hints: hints.filter((part) => kept.has(part)),
    };
  };
  return split(
    dropLowestRanked([...status, ...hints], (shown) => {
      const line = split(shown);
      return lineWidth(line.status, line.hints) <= width;
    })
  );
}

/** Why no agents are counted yet, or null once a listing found some. */
function getListingState(
  model: MissionRosterModel,
  t: TFunction
): LinePart | null {
  if (model.loaded) return null;
  return model.error === null
    ? { text: t('common:missionRoster.lineListing'), color: COLORS.text.muted }
    : { text: t('common:missionRoster.lineListFailed'), color: COLORS.warning };
}

/**
 * Whether the lead waits on the user from another session's screen. The
 * counts leave the lead out, and on its own screen its prompt is in view.
 */
function isLeadWaitingElsewhere({ identity, roster }: MissionRosterModel) {
  return (
    identity !== null &&
    identity.kind !== MissionV2SessionKind.Orchestrator &&
    roster.lead.group === DroidGroup.NeedsAttention
  );
}

/**
 * The mission's agents, the session on screen included, counted by what each
 * needs from the user; the idle count always shows, so the counts add up to
 * every agent that isn't archived. A lead waiting on the user away from its
 * screen leads the line, and the session on screen's Task subagents that
 * work or wait close it. The composer's border already names the mission.
 * The hints go first as the line narrows, then the subagent, idle and
 * working counts; who waits on the user, and the first part, always stay.
 */
function getMissionCounts(model: MissionRosterModel, t: TFunction): LinePart[] {
  const { counts } = model;
  const parts: LinePart[] = [];
  if (isLeadWaitingElsewhere(model)) {
    parts.push({
      text: t('common:missionRoster.lineLeadWaiting'),
      color: COLORS.warning,
    });
  }
  if (counts.needsYou > 0) {
    parts.push({
      text: t('common:missionRoster.lineNeedsYou', { count: counts.needsYou }),
      color: COLORS.warning,
    });
  }
  if (counts.working > 0) {
    parts.push({
      text: t('common:missionRoster.lineWorking', { count: counts.working }),
      dropRank: 4,
    });
  }
  parts.push({
    text: t('common:missionRoster.lineReady', { count: counts.ready }),
    dropRank: 3,
  });
  const subagents = countActiveRosterSubagents(model);
  if (subagents > 0) {
    parts.push({
      text: t('common:missionRoster.lineSubagentsWorking', {
        count: subagents,
      }),
      dropRank: 2,
    });
  }
  const [first, ...rest] = parts;
  return first ? [{ ...first, dropRank: undefined }, ...rest] : rest;
}

function getLine(
  model: MissionRosterModel,
  t: TFunction
): { status: LinePart[]; hints: LinePart[] } {
  const hints: LinePart[] = [
    { text: t('common:missionRoster.lineViewHint'), dropRank: 1 },
  ];
  // Only a mission's sessions open Workstream Control.
  if (model.identity) {
    hints.push({
      text: t('common:missionRoster.lineControlHint', {
        key: formatChordLabelForFooter(getWorkstreamControlChord().label),
      }),
      dropRank: 0,
    });
  }
  const listing = getListingState(model, t);
  if (listing) return { status: [listing], hints };
  if (model.identity) return { status: getMissionCounts(model, t), hints };
  // A subagent's permission prompt takes the composer's place, this line
  // included, so a session counts a subagent waiting on one as working.
  const { counts } = model;
  const working: LinePart = {
    text: t('common:sessionRoster.lineWorking', {
      count: counts.working + counts.needsYou,
    }),
    color: COLORS.primary,
    bold: true,
  };
  return { status: [working], hints };
}

/**
 * The mission under the composer, the same in every Missions 2.0 session:
 * its agents counted by what each needs from the user, ↓ opens the roster,
 * and the platform's Workstream Control chord opens the Overview.
 */
export function MissionRosterLine({
  model,
  width,
  openingTitle,
}: MissionRosterLineProps) {
  const t = getI18n().t;
  if (openingTitle !== undefined) {
    return (
      <Box marginLeft={1}>
        <Text color={COLORS.text.muted} wrap="truncate-end">
          <Spinner />{' '}
          {t('common:missionRoster.opening', { title: openingTitle })}
        </Text>
      </Box>
    );
  }
  if (!showsMissionRosterLine(model)) return null;
  const line = getLine(model, t);
  // The line sits one column in from the composer's edge.
  const { status, hints } = fitLine(line.status, line.hints, width - 1);
  return (
    <Box marginLeft={1}>
      <Text wrap="truncate-end">
        {status.map((part, index) => (
          <Text key={part.text}>
            {index > 0 ? PART_SEPARATOR : ''}
            <Text color={part.color} bold={part.bold}>
              {part.text}
            </Text>
          </Text>
        ))}
        {hints.length > 0 ? (
          <Text color={COLORS.text.muted}>
            {HINTS_GAP}
            {hints.map((part) => part.text).join(PART_SEPARATOR)}
          </Text>
        ) : null}
      </Text>
    </Box>
  );
}
