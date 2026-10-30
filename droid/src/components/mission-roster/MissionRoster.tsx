import { Box, Text } from 'ink';
import { useMemo, useRef, useState } from 'react';

import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';

import { COLORS } from '@/components/chat/themedColors';
import { TextInput } from '@/components/common/TextInput';
import { ConfirmInterruptView } from '@/components/ConfirmInterruptView';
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
  getDroidMachineName,
  getDroidsListLocation,
  getDroidTitle,
  getListedDroids,
  insertDroidsHints,
  isDroidRunning,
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
  MISSION_ROSTER_DIALOG_CHROME_COLUMNS,
  MISSION_ROSTER_FILTER_ROWS,
  MISSION_ROSTER_HEADER_ROWS,
  MISSION_ROSTER_PANE_BORDER_ROWS,
  MISSION_ROSTER_PANE_CHROME_COLUMNS,
} from '@/components/mission-roster/constants';
import {
  MissionRosterDialogKind,
  MissionRosterTab,
} from '@/components/mission-roster/enums';
import { MissionSettings } from '@/components/mission-roster/MissionSettings';
import type {
  MissionRosterDialog,
  MissionRosterProps,
} from '@/components/mission-roster/types';
import {
  buildMissionRosterAgentItems,
  countMissionRosterDialogRows,
  getMissionRosterGroupLabel,
  getMissionRosterLeadItem,
  getRosterCopyGroup,
  hasMissionRosterNotice,
  insertMissionRosterActionHints,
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

type ActionableItem = Extract<
  DroidsListItem,
  { kind: DroidsListItemKind.Droid }
>;

/**
 * The participants of the roster on screen, a mission's or a session's Task
 * subagents', in a pane under the composer: the lead pinned on top, unless
 * it is a session already on screen, then a filter and the agents grouped by
 * what each needs from the user. Enter opens one; on a mission's roster,
 * Ctrl+K stops one and Ctrl+R renames it, or the mission from the lead's row.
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
  useMissionRosterWarmup(model, list.selectedId);

  const innerWidth = Math.max(0, width - MISSION_ROSTER_PANE_CHROME_COLUMNS);
  const showMachines = showsMissionRosterMachines(model);
  const byMachine =
    showMachines && list.grouping === DroidsListGrouping.Machine;
  // Agents keep their rows within a group while they work, from the first
  // listing on, and move only when they change groups.
  const { sections: rosterSections, compare: compareDroids } =
    useStableDroidRanks(model.roster.sections, model.loaded);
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
  const leadItem = getMissionRosterLeadItem(model, roster.currentSessionId);
  const leadItems = leadItem ? [leadItem] : [];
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
  const showsLead = leadItem !== null;
  const allSections = useMemo(
    () =>
      showsLead
        ? [
            { group: model.roster.lead.group, nodes: [model.roster.lead] },
            ...sections,
          ]
        : sections,
    [showsLead, model.roster.lead, sections]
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
        [model.roster.lead.droid, ...getListedDroids(model.roster.sections)],
        model.machinesById,
        !byMachine,
        roster.templateNames
      ),
    [model.roster, model.machinesById, byMachine, roster.templateNames]
  );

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
  // A session's subagents are acted on from the Droids view.
  const actionable =
    model.identity !== null && selected?.kind === DroidsListItemKind.Droid
      ? selected
      : undefined;
  const isLeadItem = (item: DroidsListItem) =>
    showsLead && item.id === model.roster.lead.droid.sessionId;

  /** Ctrl+R: the mission's title from the lead's row, else the agent's. */
  const openRename = (item: ActionableItem) => {
    const { droid } = item.node;
    const isLead = isLeadItem(item);
    const initial = isLead ? model.missionTitle : droid.title;
    roster.openDialog({
      kind: MissionRosterDialogKind.Rename,
      target: { sessionId: droid.sessionId, machineId: droid.machineId },
      title: isLead ? model.missionTitle : getDroidTitle(droid),
      initial,
      value: initial,
    });
  };

  /**
   * Ctrl+K asks before stopping a participant, or says why it can't. Every
   * participant reads as started elsewhere, so the Droids view's warning
   * that the stop affects everyone would only add noise here.
   */
  const openStop = (item: ActionableItem) => {
    const { droid } = item.node;
    const title = getDroidTitle(droid);
    const machine = getDroidMachineName(
      droid.machineId,
      model.machinesById.get(droid.machineId),
      roster.templateNames
    );
    // Its machine has to connect first, which only Enter does.
    if (item.node.group === DroidGroup.Unavailable) {
      roster.setFeedback(
        t('common:droidsView.stopUnreachable', { title, machine })
      );
      return;
    }
    if (!isDroidRunning(item.node)) {
      roster.setFeedback(t('common:droidsView.notRunning', { title }));
      return;
    }
    roster.openDialog({
      kind: MissionRosterDialogKind.Stop,
      target: { sessionId: droid.sessionId, machineId: droid.machineId },
      title,
      message: isLeadItem(item)
        ? t('common:missionRoster.stopLeadConfirm')
        : droid.machineId === LOCAL_MACHINE_ID
          ? t('common:droidsView.stopConfirm', { title })
          : t('common:droidsView.stopConfirmOn', { title, machine }),
    });
  };

  const handleDialogKey = (
    event: KeyPress,
    open: MissionRosterDialog
  ): boolean => {
    if (roster.saving) return true;
    if (matchKeyboardChord(event, 'escape')) {
      roster.setDialog(undefined);
      return true;
    }
    if (open.kind === MissionRosterDialogKind.Stop) {
      if (isKey(event, NamedKey.Return)) void roster.stop(open);
      return true;
    }
    // The rename editor on the Input layer takes the rest, Enter included.
    return false;
  };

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
    if (dialog) return handleDialogKey(event, dialog);
    if (handlePaneKey(event)) return true;
    if (hasTabs && isKey(event, NamedKey.Tab)) {
      setTab(MissionRosterTab.PullRequests);
      return true;
    }
    if (showMachines && matchKeyboardChord(event, 'ctrl-g')) {
      toggleGrouping();
      return true;
    }
    // Archiving lives in the Droids view, as do a session's subagents'
    // actions; here those keys do nothing.
    if (matchKeyboardChord(event, 'ctrl-x')) return true;
    if (matchKeyboardChord(event, 'ctrl-r')) {
      if (actionable) openRename(actionable);
      return true;
    }
    if (matchKeyboardChord(event, 'ctrl-k')) {
      if (actionable) openStop(actionable);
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
  const leadLines = buildDroidsListLines(leadItems, leadFocusedIndex);
  // The lead and the gap under it.
  const leadRows = showsLead ? leadLines.length + 1 : 0;
  const agentFocusedIndex = Math.max(-1, selectedIndex - leadItems.length);
  const agentLines = buildDroidsListLines(agentItems, agentFocusedIndex);
  const loadingAgents = !model.loaded && model.error === null;
  const outerRows = height - MISSION_ROSTER_PANE_BORDER_ROWS;
  const noticeRows = hasMissionRosterNotice(roster) ? 1 : 0;
  const dialogRows = countMissionRosterDialogRows(dialog, innerWidth);
  const roomWithLead =
    outerRows - MISSION_ROSTER_CHROME_ROWS - leadRows - noticeRows - dialogRows;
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
    roster.currentSessionId !== model.roster.lead.droid.sessionId;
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
  const hints =
    dialog?.kind === MissionRosterDialogKind.Stop
      ? t('common:droidsView.stopHint')
      : dialog?.kind === MissionRosterDialogKind.Rename
        ? t('common:droidsView.renameHint')
        : insertMissionRosterActionHints(
            list.query === '' ? listedHints : withDroidsEscHint(listedHints),
            [
              ...(actionable
                ? [
                    t('common:missionRoster.hintStop'),
                    t('common:missionRoster.hintRename'),
                  ]
                : []),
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
                  ? (filterDroidSections(
                      rosterSections,
                      query,
                      model.machinesById,
                      roster.templateNames
                    ).sections[0]?.nodes[0]?.droid.sessionId ??
                    previous.selectedId)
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
      {dialog?.kind === MissionRosterDialogKind.Stop ? (
        <Box flexShrink={0} flexDirection="column">
          <ConfirmInterruptView message={dialog.message} hint={null} />
        </Box>
      ) : null}
      {dialog?.kind === MissionRosterDialogKind.Rename ? (
        <Box
          flexShrink={0}
          flexDirection="column"
          marginTop={1}
          borderStyle="round"
          borderColor={COLORS.border}
          paddingX={1}
        >
          <Text wrap="truncate-end">
            {t('common:droidsView.rename', { title: dialog.title })}
          </Text>
          <TextInput
            width={Math.max(
              1,
              innerWidth - MISSION_ROSTER_DIALOG_CHROME_COLUMNS
            )}
            maxVisibleRows={1}
            value={dialog.value}
            onChange={(value) =>
              roster.setDialog((previous) =>
                previous?.kind === MissionRosterDialogKind.Rename
                  ? { ...previous, value }
                  : previous
              )
            }
            onSubmit={(value) => {
              void roster.rename({ ...dialog, value });
            }}
            focus={!roster.saving}
          />
        </Box>
      ) : null}
      <Box flexShrink={0} marginTop={1}>
        <Text color={COLORS.text.muted} wrap="truncate-end">
          {hints}
        </Text>
      </Box>
    </Box>
  );
}
