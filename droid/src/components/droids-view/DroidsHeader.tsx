import { Box, Text } from 'ink';

import { COLORS } from '@/components/chat/themedColors';
import {
  DROIDS_HEADER_TABS_GAP,
  DROIDS_LIST_SUMMARY_SEPARATOR,
} from '@/components/droids-view/constants';
import { MachineGlyph } from '@/components/droids-view/DroidsList';
import type { DroidsListSharedLocation } from '@/components/droids-view/types';
import {
  getDroidsBranchPrefix,
  getMachineDaemonVersionLabel,
  layoutDroidsHeader,
} from '@/components/droids-view/utils';
import { getI18n } from '@/i18n';
import { displayWidth } from '@/utils/displayWidth';

interface DroidsHeaderProps {
  title: string;
  /** Beside the title when it has no tabs. */
  description?: string;
  /** Tabs beside the title, the active one highlighted. */
  tabs?: { labels: readonly string[]; activeIndex: number };
  /** The folder, branch and machine every listed droid shares. */
  shared: DroidsListSharedLocation;
  /** Whether the Status/Machine switch shows. */
  showGrouping: boolean;
  byMachine: boolean;
  width: number;
}

/** A droid list's title row: title, tabs or description, shared location and grouping switch. */
export function DroidsHeader({
  title,
  description,
  tabs,
  shared,
  showGrouping,
  byMachine,
  width,
}: DroidsHeaderProps) {
  const t = getI18n().t;
  const groupingLabels = {
    status: t('common:droidsView.groupingStatus'),
    machine: t('common:droidsView.groupingMachine'),
  };
  // A narrow row drops the gap before the tabs, then every tab but the
  // active one, so the active tab stays in view.
  const tabsWidth = displayWidth(
    tabs?.labels.join(DROIDS_LIST_SUMMARY_SEPARATOR) ?? ''
  );
  const tabsFit = tabsWidth <= width;
  const tabsGap =
    tabsFit && tabsWidth + DROIDS_HEADER_TABS_GAP.length <= width
      ? DROIDS_HEADER_TABS_GAP
      : '';
  const shownTabs = (tabs?.labels ?? [])
    .map((label, index) => ({ label, index }))
    .filter(({ index }) => tabsFit || index === tabs?.activeIndex);
  const header = layoutDroidsHeader({
    title,
    description: description ?? '',
    tabs: tabs?.labels.join(DROIDS_LIST_SUMMARY_SEPARATOR),
    location: [
      shared.folder,
      shared.branch === undefined
        ? undefined
        : `${getDroidsBranchPrefix()}${shared.branch}`,
    ]
      .filter(Boolean)
      .join(DROIDS_LIST_SUMMARY_SEPARATOR),
    machine: shared.machine?.name,
    machineVersion: getMachineDaemonVersionLabel(
      shared.machine?.entry?.daemonVersion
    ),
    grouping: showGrouping
      ? `${groupingLabels.status}${DROIDS_LIST_SUMMARY_SEPARATOR}${groupingLabels.machine}`
      : '',
    width,
  });
  const groupingOption = (label: string, active: boolean) => (
    <Text
      bold={active}
      color={active ? COLORS.text.primary : COLORS.text.muted}
    >
      {label}
    </Text>
  );
  return (
    <Box flexShrink={0} marginBottom={1} width={width}>
      {/* With tabs, the title shortens so they keep their place. */}
      <Box flexGrow={tabs ? 0 : 1} flexShrink={1}>
        <Text wrap="truncate-end">
          <Text bold color={COLORS.text.primary}>
            {title}
          </Text>
          {header.description ? (
            <Text color={COLORS.text.muted}>
              {'  '}
              {header.description}
            </Text>
          ) : null}
        </Text>
      </Box>
      {tabs ? (
        <Box flexGrow={1} flexShrink={0}>
          <Text>
            {tabsGap}
            {shownTabs.map(({ label, index }, position) => (
              <Text key={index}>
                {position > 0 ? (
                  <Text color={COLORS.text.muted}>
                    {DROIDS_LIST_SUMMARY_SEPARATOR}
                  </Text>
                ) : null}
                {index === tabs.activeIndex ? (
                  <Text
                    bold
                    color={COLORS.text.primary}
                    backgroundColor={COLORS.text.userBg}
                  >
                    {label}
                  </Text>
                ) : (
                  <Text color={COLORS.text.muted}>{label}</Text>
                )}
              </Text>
            ))}
          </Text>
        </Box>
      ) : null}
      {header.location || header.machineShown || showGrouping ? (
        <Box flexShrink={0} marginRight={1}>
          <Text color={COLORS.text.muted}>{header.location}</Text>
          {header.machineShown && shared.machine ? (
            <Text>
              <MachineGlyph
                machineId={shared.machine.id}
                machine={shared.machine.entry}
                startFailed={shared.machine.startFailed}
              />{' '}
              <Text color={COLORS.text.muted}>{shared.machine.name}</Text>
              {header.version ? (
                <Text color={COLORS.text.muted}> {header.version}</Text>
              ) : null}
            </Text>
          ) : null}
          <Text color={COLORS.text.muted}>
            {(header.location || header.machineShown) && showGrouping
              ? '  '
              : ''}
          </Text>
          {showGrouping ? (
            <Text>
              {groupingOption(groupingLabels.status, !byMachine)}
              <Text color={COLORS.text.muted}>
                {DROIDS_LIST_SUMMARY_SEPARATOR}
              </Text>
              {groupingOption(groupingLabels.machine, byMachine)}
            </Text>
          ) : null}
        </Box>
      ) : null}
    </Box>
  );
}
