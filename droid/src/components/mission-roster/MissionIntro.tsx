import { Box, Text } from 'ink';

import { MissionDefaultsAccess } from '@/api/enums';
import { getMissionDefaultsAccess } from '@/api/missionDefaults';
import { COLORS } from '@/components/chat/themedColors';
import { safeDroidText } from '@/components/droids-view/utils';
import {
  describeMissionMachines,
  useMissionAgentMachines,
} from '@/components/mission-roster/utils';
import { getI18n } from '@/i18n';
import {
  formatChordLabelForFooter,
  getKeyboardChords,
} from '@/keyboard/keyboardChords';

import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

/** What a new mission's lead is for, shown above the composer. */
export function MissionIntro({
  title,
  leadTags,
}: {
  title: string | null | undefined;
  leadTags: readonly SessionTag[] | undefined;
}) {
  const t = getI18n().t;
  const { machines, defaultMachineLabel } = useMissionAgentMachines(leadTags);
  const where = describeMissionMachines(machines, defaultMachineLabel);
  const mission = safeDroidText(title ?? '');
  const defaultsAvailable =
    getMissionDefaultsAccess() === MissionDefaultsAccess.Available;
  const separator = t('common:missionRoster.introTermSeparator');
  const term = (lead: string, body: string) => (
    <Box marginTop={1}>
      <Text color={COLORS.text.primary}>
        <Text bold>{lead}</Text>
        {separator}
        {body}
      </Text>
    </Box>
  );
  return (
    <Box flexDirection="column" marginTop={1} paddingX={1}>
      <Text bold>
        {mission
          ? t('common:missionRoster.introWelcome', { mission })
          : t('common:missionRoster.introWelcomeUntitled')}
      </Text>
      <Box marginTop={1}>
        <Text color={COLORS.text.primary}>
          {t('common:missionRoster.introOrchestrator')}
        </Text>
      </Box>
      {term(
        t('common:missionRoster.introAgentsTerm'),
        t('common:missionRoster.introAgents', {
          rosterKey: formatChordLabelForFooter(
            getKeyboardChords().downArrow.label
          ),
        })
      )}
      {term(
        t('common:missionRoster.introWhereTerm'),
        where.otherMachines === undefined
          ? t(
              defaultsAvailable
                ? 'common:missionRoster.introWhere'
                : 'common:missionRoster.introWhereNoDefaults',
              { where: where.defaultMachine }
            )
          : t(
              defaultsAvailable
                ? 'common:missionRoster.introWhereWithOthers'
                : 'common:missionRoster.introWhereWithOthersNoDefaults',
              { where: where.defaultMachine, others: where.otherMachines }
            )
      )}
      {term(
        t('common:missionRoster.introSteerTerm'),
        t('common:missionRoster.introSteer')
      )}
      {term(
        t('common:missionRoster.introLargeTasksTerm'),
        t('common:missionRoster.introLargeTasks')
      )}
    </Box>
  );
}
