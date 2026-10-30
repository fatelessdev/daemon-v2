import { Box, Text } from 'ink';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';

import { COLORS } from '@/components/chat/themedColors';
import { safeDroidText } from '@/components/droids-view/utils';
import { describeMissionMachines } from '@/components/mission-roster/utils';
import { useFeatureFlagValue } from '@/feature-flags/hooks';
import { getI18n } from '@/i18n';
import {
  formatChordLabelForFooter,
  getKeyboardChords,
} from '@/keyboard/keyboardChords';

import type { MissionMachine } from '@factory/common/session';

/** What a new mission's lead is for, shown above the composer. */
export function MissionIntro({
  title,
  machines,
  defaultMachineLabel,
}: {
  title: string | null | undefined;
  machines: readonly MissionMachine[];
  /** The machine agents run on when the lead names none, from the lead's tag. */
  defaultMachineLabel?: string;
}) {
  const t = getI18n().t;
  const offersMigrate = useFeatureFlagValue(FactoryFeatureFlags.MissionLedger);
  const where = describeMissionMachines(machines, defaultMachineLabel);
  const mission = safeDroidText(title ?? '');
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
          ? t('common:missionRoster.introWhere', {
              where: where.defaultMachine,
            })
          : t('common:missionRoster.introWhereWithOthers', {
              where: where.defaultMachine,
              others: where.otherMachines,
            })
      )}
      {term(
        t('common:missionRoster.introSteerTerm'),
        t('common:missionRoster.introSteer')
      )}
      {offersMigrate
        ? term(
            t('common:missionRoster.introLargeTasksTerm'),
            t('common:missionRoster.introLargeTasks')
          )
        : null}
    </Box>
  );
}
