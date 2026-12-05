import { Box, Text } from 'ink';
import { useMemo, useRef, useState } from 'react';

import { COLORS } from '@/components/chat/themedColors';
import { TextInput } from '@/components/common/TextInput';
import { DROIDS_VIEW_AGE_TICK_MS } from '@/components/droids-view/constants';
import { DroidsHeader } from '@/components/droids-view/DroidsHeader';
import { DroidsList } from '@/components/droids-view/DroidsList';
import { DroidsListRegion } from '@/components/droids-view/DroidsListRegion';
import {
  DroidsListGrouping,
  DroidsListItemKind,
} from '@/components/droids-view/enums';
import type { DroidsListItem } from '@/components/droids-view/types';
import {
  applyDroidsListAction,
  buildDroidsListLines,
  filterDroidSections,
  getDroidsListLocation,
  getListedDroids,
  insertDroidsHints,
  resolveDroidsListKey,
  resolveDroidsListSelection,
  safeDroidText,
  windowDroidsListLines,
  withDroidsEscHint,
  withoutFolding,
  withGroupingToggled,
} from '@/components/droids-view/utils';
import {
  MISSION_ROSTER_AGENT_ROWS,
  MISSION_ROSTER_CHROME_ROWS,
  MISSION_ROSTER_FILTER_ROWS,
  MISSION_ROSTER_HEADER_ROWS,
  MISSION_ROSTER_PANE_BORDER_ROWS,
  MISSION_ROSTER_PANE_CHROME_COLUMNS,
} from '@/components/mission-roster/constants';
import { MissionRosterTab } from '@/components/mission-roster/enums';
import { MissionRosterDialogView } from '@/components/mission-roster/MissionRosterDialogView';
import { MissionSettings } from '@/components/mission-roster/MissionSettings';
import type { MissionRosterProps } from '@/components/mission-roster/types';
import {
  buildMissionRosterAgentItems,
  countMissionRosterDialogRows,
  getMissionRosterDialogHint,
  getMissionRosterDroids,
  getMissionRosterGroupLabel,
  getMissionRosterLeadItems,
  getMissionRosterRoots,
  getMissionRosterSections,
  getRosterCopyGroup,
  handleMissionRosterDialogKey,
  hasMissionRosterNotice,
  insertMissionRosterActionHints,
  isRosterRoot,
  showsMissionRosterMachines,
} from '@/components/mission-roster/utils';
import { PullRequestList } from '@/components/pull-requests/PullRequestList';
import { countShownPullRequests } from '@/components/pull-requests/utils';
import { KeypressLayer } from '@/contexts/enums';
import { useCountdownTick } from '@/hooks/useCountdownTick';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useMissionRosterWarmup } from '@/hooks/useMissionRosterWarmup';
import { useMountEffect } from '@/hooks/useMountEffect';
import { usePullRequestRows } from '@/hooks/usePullRequestRows';
import { useStableDroidRanks } from '@/hooks/useStableDroidRanks';
import { getI18n } from '@/i18n';
import { NamedKey } from '@/keyboard/enums';
import {
  formatChordLabelForFooter,
  getKeyboardChords,
  matchKeyboardChord,
} from '@/keyboard/keyboardChords';
import { isKey } from '@/keyboard/keyEventMatcher';
import type { KeyPress } from '@/keyboard/types';
import { DroidGroup } from '@/services/droids-view/enums';

const FILTER_INDENT = '  ';

const MISSION_ROSTER_TABS = Object.values(MissionRosterTab);

/**
 * The participants of the roster on screen, a mission's or a session's Task
 * subagents', in a pane under the composer: the lead pinned on top, unless
 * it is a session already on screen, then a filter and the agents grouped by
 * what each needs from the user. Enter opens one and Ctrl+K stops one; on a
 * mission's roster, Ctrl+R renames one, or the mission from the lead's row.
 * A mission's roster also has PRs and Settings tabs, which Tab cycles
 * through and Ctrl+S jumps to the latter of; whichever tab shows, the pane
 * keeps its pull requests' status current.
 */
export function MissionRoster({
  roster,
  width,
  height,
  missionDefaults,
  onBack,
  onOpenDroidsView,
  onPastEnd,
}: MissionRosterProps) {
  const t = getI18n().t;
  const { model, list, updateList } = roster;
  const now = useCountdownTick(DROIDS_VIEW_AGE_TICK_MS);
  const selectionFallbackRef = useRef(0);
  const scrollOffsetRef = useRef(0);
  const leadScrollOffsetRef = useRef(0);
  const headingOrderRef = useRef<readonly string[]>([]);
  const [tab, setTab] = useState(MissionRosterTab.Agents);
  // A session's Task subagents open no pull requests of their own to list.
  const { pullRequestStatus } = model;
  const hasTabs = model.identity !== null;
  // Settings is open while the controller holds them, whichever tab Tab left.
  const activeTab = !hasTabs
    ? MissionRosterTab.Agents
    : roster.settings !== undefined
      ? MissionRosterTab.Settings
      : tab;
  useMountEffect(model.holdMachines);
  useMountEffect(model.holdPreviews);
  const pullRequests = usePullRequestRows(
    pullRequestStatus,
    model.roster.pullRequestSessions
  );
  const roots = useMemo(
    () => getMissionRosterRoots({ roster: model.roster }),
    [model.roster]
  );
  useMissionRosterWarmup(roots, model.machinesById, list.selectedId);

  const innerWidth = Math.max(0, width - MISSION_ROSTER_PANE_CHROME_COLUMNS);
  const showMachines = showsMissionRosterMachines(model);
  const byMachine =
    showMachines && list.grouping === DroidsListGrouping.Machine;
  // Agents, and the lead's Task subagents as theirs, keep their rows within
  // a group while they work, from the first listing on, and move only when
  // they change groups.
  const rootSections = useMemo(
    () => getMissionRosterSections({ roster: model.roster }),
    [model.roster]
  );
  const { sections: rankedSections, compare: compareDroids } =
    useStableDroidRanks(rootSections, model.loaded);
  const [leadSection, rosterSections] = useMemo(
    () => [rankedSections[0], rankedSections.slice(1)] as const,
    [rankedSections]
  );
  const lead = leadSection.nodes[0];
  const filterText = list.query.trim();
  const filtering = filterText !== '';
  const filtered = useMemo(
    () =>
      filterDroidSections(
        rosterSections,
        filterText,
        model.machinesById,
        roster.templateNames
      ),
    [rosterSections, filterText, model.machinesById, roster.templateNames]
  );
  // The lead stays pinned through a filter, which finds its Task subagents
  // as it does the agents'.
  const leadItems = getMissionRosterLeadItems(
    model,
    lead,
    list,
    roster.currentSessionId,
    roster.templateNames
  );
  const agentItems = useMemo(() => {
    // A filter shows every match, inside folded groups and machines too, so
    // the first match, not its heading, is what Enter opens.
    const built = buildMissionRosterAgentItems(
      model,
      filtered.sections,
      {
        ...list,
        expandedDroids: new Set([...list.expandedDroids, ...filtered.expanded]),
      },
      {
        headingOrder: headingOrderRef.current,
        compare: compareDroids,
        filtered: filtering,
      }
    );
    headingOrderRef.current = built.headingOrder;
    return built.items;
  }, [model, filtered, list, filtering, compareDroids]);
  const { sections } = filtered;
  const items = [...leadItems, ...agentItems];
  const showsLead = leadItems.length > 0;
  const allSections = useMemo(
    () => (showsLead ? [leadSection, ...sections] : sections),
    [showsLead, leadSection, sections]
  );
  const selectedIndex = resolveDroidsListSelection(
    items,
    allSections,
    list.selectedId,
    selectionFallbackRef.current
  );
  selectionFallbackRef.current = Math.max(0, selectedIndex);
  const selected = items[selectedIndex];
  // With one machine there is no column, so the title row names it instead.
  const location = useMemo(
    () =>
      getDroidsListLocation(
        getMissionRosterDroids({ roster: model.roster }),
        model.machinesById,
        !byMachine,
        roster.templateNames
      ),
    [model.roster, model.machinesById, byMachine, roster.templateNames]
  );

  /**
   * The first row that matches, as the pane lists them: the lead's Task
   * subagents, then the agents and theirs. The lead's own row is pinned, not
   * matched.
   */
  const firstFilterMatch = (query: string): string | undefined => {
    const { sections: kept, matched } = filterDroidSections(
      rankedSections,
      query,
      model.machinesById,
      roster.templateNames
    );
    return getListedDroids(kept).find(
      ({ sessionId }) =>
        sessionId !== lead.droid.sessionId && matched.has(sessionId)
    )?.sessionId;
  };

  const toggleGrouping = () => {
    updateList((previous) =>
      withGroupingToggled(
        previous,
        rosterSections,
        model.machinesById,
        compareDroids
      )
    );
  };

  const select = (index: number) => {
    const item = items[index];
    if (!item) return;
    updateList((previous) => ({ ...previous, selectedId: item.id }));
  };

  const copy = getRosterCopyGroup(model);
  const { dialog } = roster;
  const isMission = model.identity !== null;
  const isLeadItem = (item: DroidsListItem) =>
    showsLead && item.id === lead.droid.sessionId;
  const selectedDroid =
    selected?.kind === DroidsListItemKind.Droid ? selected : undefined;
  const participant =
    isMission && selectedDroid && isRosterRoot(selectedDroid.node)
      ? selectedDroid
      : undefined;
  // A session's own row and renaming its subagents are left to the Droids
  // view; its subagents are stopped here.
  const stoppable = isMission
    ? participant
    : selectedDroid && !isLeadItem(selectedDroid)
      ? selectedDroid
      : undefined;
  const renamable = participant;

  const close = () => {
    roster.cancel();
    onBack();
  };

  /** Esc, Alt+S and Ctrl+S, alike on every tab. */
  const handlePaneKey = (event: KeyPress): boolean => {
    if (matchKeyboardChord(event, 'escape')) {
      // The filter shows on the Agents tab only, so Esc clears it there.
      if (activeTab === MissionRosterTab.Agents && list.query !== '') {
        updateList((previous) => ({ ...previous, query: '' }));
      } else {
        close();
      }
      return true;
    }
    if (onOpenDroidsView && matchKeyboardChord(event, 'droids-view-toggle')) {
      // The roster reopens on its Agents tab.
      roster.closeSettings();
      onOpenDroidsView();
      return true;
    }
    if (matchKeyboardChord(event, 'ctrl-s')) {
      if (model.identity !== null) roster.openSettings();
      return true;
    }
    return false;
  };

  const handleKey = (event: KeyPress): boolean => {
    if (matchKeyboardChord(event, 'ctrl-c')) return false;
    if (roster.feedback !== undefined) roster.setFeedback(undefined);
    if (dialog) return handleMissionRosterDialogKey(event, dialog, roster);
    if (handlePaneKey(event)) return true;
    if (hasTabs && isKey(event, NamedKey.Tab)) {
      setTab(MissionRosterTab.PullRequests);
      return true;
    }
    if (showMachines && matchKeyboardChord(event, 'ctrl-g')) {
      toggleGrouping();
      return true;
    }
    // Archiving lives in the Droids view and Workstream Control's Agents
    // tab; here Ctrl+X does nothing.
    if (matchKeyboardChord(event, 'ctrl-x')) return true;
    if (matchKeyboardChord(event, 'ctrl-r')) {
      if (renamable) roster.openRename(renamable.node);
      return true;
    }
    if (matchKeyboardChord(event, 'ctrl-k')) {
      if (stoppable) roster.openStop(stoppable.node);
      return true;
    }
    const resolved = resolveDroidsListKey(
      event,
      items,
      selectedIndex,
      showMachines
    );
    const action = filtering ? withoutFolding(resolved) : resolved;
    // Keys left unhandled, typing among them, reach the filter on the Input
    // layer.
    return applyDroidsListAction(action, {
      update: updateList,
      select,
      toggleGrouping,
      pastEnd: () => onPastEnd?.(),
      connectMachine: (heading) => {
        void roster
          .connectMachine(heading.machineId, heading.machine)
          .then((unreachable) => {
            if (unreachable) roster.setFeedback(unreachable);
          });
      },
      open: (item) => {
        void roster.open(item.node);
      },
    });
  };
  useKeypressHandler(handleKey, {
    layer: KeypressLayer.Navigation,
    isActive: activeTab === MissionRosterTab.Agents,
  });

  const notice = roster.feedback ?? model.error ?? undefined;
  const leadFocusedIndex =
    selectedIndex < leadItems.length ? selectedIndex : -1;
  const outerRows = height - MISSION_ROSTER_PANE_BORDER_ROWS;
  const noticeRows = hasMissionRosterNotice(roster) ? 1 : 0;
  const dialogRows = countMissionRosterDialogRows(dialog, innerWidth);
  const listsRoom =
    outerRows - MISSION_ROSTER_CHROME_ROWS - noticeRows - dialogRows;
  const agentFocusedIndex = Math.max(-1, selectedIndex - leadItems.length);
  const agentLines = buildDroidsListLines(agentItems, agentFocusedIndex);
  // Below the gap under the lead, the agents, or the line saying there are
  // none, keep up to half the room. The lead's own row stays in the rest;
  // its preview and an expanded lead's subagents scroll under it.
  const agentsKeep = Math.min(
    Math.max(1, agentLines.length),
    Math.ceil((listsRoom - 1) / 2)
  );
  const leadItemLines = buildDroidsListLines(leadItems, leadFocusedIndex);
  const leadWindow = windowDroidsListLines(
    leadItemLines.slice(1),
    leadFocusedIndex,
    Math.max(MISSION_ROSTER_AGENT_ROWS, listsRoom - 1 - agentsKeep) - 1,
    leadScrollOffsetRef.current
  );
  leadScrollOffsetRef.current = leadWindow.offset;
  const leadLines = [...leadItemLines.slice(0, 1), ...leadWindow.lines];
  // The lead and the gap under it.
  const leadRows = showsLead ? leadLines.length + 1 : 0;
  const loadingAgents = !model.loaded && model.error === null;
  const roomWithLead = listsRoom - leadRows;
  // A dialog names what it acts on, so a pane too short for it drops the
  // pinned lead and the filter while it is open rather than clip it.
  const compact =
    dialog !== undefined && roomWithLead < MISSION_ROSTER_AGENT_ROWS;
  const listRows = Math.max(
    1,
    compact
      ? roomWithLead + leadRows + MISSION_ROSTER_FILTER_ROWS
      : roomWithLead
  );
  const windowed = windowDroidsListLines(
    agentLines,
    agentFocusedIndex,
    listRows,
    scrollOffsetRef.current
  );
  scrollOffsetRef.current = windowed.offset;
  const listProps = {
    width: innerWidth,
    now,
    machines: model.machinesById,
    shown: location.shown,
    widest: location.widest,
    byMachine,
    templateNames: roster.templateNames,
    onScreenSessionId: roster.currentSessionId,
    opening: roster.opening,
    groupLabel: (group: DroidGroup) => getMissionRosterGroupLabel(model, group),
  };
  // The machine headings group only the agents; the lead is pinned above
  // them, so it keeps its own machine cell.
  const leadListProps = byMachine
    ? {
        ...listProps,
        byMachine: false,
        shown: { ...location.shown, machine: true },
      }
    : listProps;
  // From an agent, Enter on the lead's row goes back to it.
  const backToLead =
    showsLead &&
    selectedIndex === 0 &&
    roster.currentSessionId !== lead.droid.sessionId;
  const listHints =
    selected?.kind === DroidsListItemKind.Heading ||
    selected?.kind === DroidsListItemKind.MachineHeading
      ? // A filter ignores folds.
        filtering
        ? t('common:droidsView.hintsLoadingOlder')
        : t('common:droidsView.hintsHeading')
      : backToLead
        ? t(`common:${copy}.hintsPaneLead`)
        : t('common:missionRoster.hintsPane');
  // A mission's Tab switches tabs, so Ctrl+G alone groups its agents.
  const hintCopy = hasTabs ? 'missionRoster' : 'droidsView';
  const droidsViewHints = onOpenDroidsView
    ? [
        t('common:droidsView.footerHint', {
          key: formatChordLabelForFooter(
            getKeyboardChords().droidsViewToggle.label
          ),
        }),
      ]
    : [];
  const listedHints = insertDroidsHints(listHints, [
    ...(showMachines
      ? [
          byMachine
            ? t(`common:${hintCopy}.hintGroupByStatus`)
            : t(`common:${hintCopy}.hintGroupByMachine`),
        ]
      : []),
    ...(hasTabs ? [t('common:missionRoster.hintTabPullRequests')] : []),
    ...droidsViewHints,
  ]);
  const hints = dialog
    ? getMissionRosterDialogHint(dialog)
    : insertMissionRosterActionHints(
        list.query === '' ? listedHints : withDroidsEscHint(listedHints),
        [
          ...(stoppable ? [t('common:missionRoster.hintStop')] : []),
          ...(renamable ? [t('common:missionRoster.hintRename')] : []),
        ],
        innerWidth
      );
  const frameProps = {
    flexDirection: 'column',
    width,
    height,
    borderStyle: 'round',
    borderColor: COLORS.border,
    paddingX: 1,
    overflow: 'hidden',
  } as const;
  const pullRequestCount = loadingAgents
    ? undefined
    : countShownPullRequests(pullRequests.rows);
  const header = (
    <DroidsHeader
      title={model.missionTitle}
      description={
        hasTabs
          ? undefined
          : t('common:missionRoster.lineDroids', { count: model.counts.total })
      }
      tabs={
        hasTabs
          ? {
              labels: [
                t('common:missionRoster.tabAgentsCount', {
                  count: model.counts.total,
                }),
                pullRequestCount === undefined
                  ? t('common:missionRoster.tabPullRequests')
                  : t('common:missionRoster.tabPullRequestsCount', {
                      count: pullRequestCount,
                    }),
                t('common:missionRoster.tabSettings'),
              ],
              activeIndex: MISSION_ROSTER_TABS.indexOf(activeTab),
            }
          : undefined
      }
      shared={location.shared}
      // Ctrl+G is in the hints; the title row keeps its room for the tabs.
      showGrouping={showMachines && !hasTabs}
      byMachine={byMachine}
      width={innerWidth}
    />
  );
  const handlePullRequestKey = (event: KeyPress): boolean => {
    if (roster.feedback !== undefined) roster.setFeedback(undefined);
    if (handlePaneKey(event)) return true;
    if (isKey(event, NamedKey.Tab)) {
      roster.openSettings();
      return true;
    }
    return false;
  };
  if (activeTab === MissionRosterTab.Settings) {
    return (
      <MissionSettings
        roster={roster}
        width={width}
        height={height}
        header={header}
        missionDefaults={missionDefaults}
        onTab={() => {
          roster.closeSettings();
          setTab(MissionRosterTab.Agents);
        }}
        onPaneKey={handlePaneKey}
      />
    );
  }
  if (activeTab === MissionRosterTab.PullRequests) {
    return (
      <Box {...frameProps}>
        {header}
        <PullRequestList
          pullRequests={pullRequests}
          loading={loadingAgents}
          ownerLabel={t('common:missionRoster.pullRequestColumnAgent')}
          emptyText={t('common:missionRoster.pullRequestsEmpty')}
          width={innerWidth}
          height={outerRows - MISSION_ROSTER_HEADER_ROWS}
          now={now}
          notice={notice}
          hints={insertDroidsHints(t('common:missionRoster.hintsPane'), [
            t('common:missionRoster.hintTabSettings'),
            ...droidsViewHints,
          ])}
          onKey={handlePullRequestKey}
          onPastEnd={onPastEnd}
          // An unloaded participant's new pull request reaches the roster
          // only on a relist, which a remote daemon that pushes state, or a
          // lead the listing leaves out, never prompts.
          hold={model.holdPullRequests}
        />
      </Box>
    );
  }
  return (
    <Box {...frameProps}>
      {header}
      {showsLead && !compact ? (
        <Box flexShrink={0} flexDirection="column" marginBottom={1}>
          <DroidsList
            {...leadListProps}
            items={leadItems}
            lines={leadLines}
            focusedIndex={leadFocusedIndex}
          />
        </Box>
      ) : null}
      {compact ? null : (
        <Box flexShrink={0} marginBottom={1}>
          <Text color={COLORS.text.muted}>{FILTER_INDENT}</Text>
          {/* MISSION_ROSTER_CHROME_ROWS budgets the filter one row. */}
          <TextInput
            width={Math.max(1, innerWidth - FILTER_INDENT.length)}
            maxVisibleRows={1}
            focus={!dialog}
            value={list.query}
            onChange={(query) =>
              updateList((previous) => ({
                ...previous,
                query,
                // Typing looks for an agent, so Enter opens the first match.
                selectedId: query.trim()
                  ? (firstFilterMatch(query) ?? previous.selectedId)
                  : previous.selectedId,
              }))
            }
            placeholder={t('common:missionRoster.filterPlaceholder')}
          />
        </Box>
      )}
      <DroidsListRegion
        {...listProps}
        items={agentItems}
        lines={windowed.lines}
        focusedIndex={agentFocusedIndex}
        emptyText={
          filtering
            ? t('common:missionRoster.noMatch', { query: filterText })
            : t(`common:${copy}.empty`)
        }
        loadingText={
          loadingAgents ? t('common:missionRoster.lineListing') : undefined
        }
      />
      {notice !== undefined ? (
        <Box flexShrink={0}>
          <Text color={COLORS.warning} wrap="truncate-end">
            {safeDroidText(notice)}
          </Text>
        </Box>
      ) : null}
      {/* countMissionRosterDialogRows budgets the dialogs' rows. */}
      {dialog ? (
        <MissionRosterDialogView
          roster={roster}
          dialog={dialog}
          width={innerWidth}
        />
      ) : null}
      <Box flexShrink={0} marginTop={1}>
        <Text color={COLORS.text.muted} wrap="truncate-end">
          {hints}
        </Text>
      </Box>
    </Box>
  );
}
