import { Box, Text } from 'ink';
import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { AutomationCreationSource } from '@factory/common/automations';
import { buildAutomationSlug } from '@factory/utils/automations';
import {
  compareCronRecords,
  formatCronCadence,
  formatCronTime,
} from '@factory/utils/crons';

import { COLORS } from '@/components/chat/themedColors';
import { CadenceChips } from '@/components/common/CadenceChips';
import {
  getBudgetedVisibleRowCount,
  getWindowedListSlice,
} from '@/components/common/getWindowedListSlice';
import {
  getMenuContentWidth,
  MenuContainer,
} from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { TextInput } from '@/components/common/TextInput';
import { LoopRow, useLoopControls } from '@/components/LoopModal';
import { useCountdownTick } from '@/hooks/useCountdownTick';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { NamedKey } from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import { AUTOMATIONS_LIST_CHROME_ROWS } from '@/panes/constants';
import { useMeasuredPaneContent } from '@/panes/PaneContentReportContext';
import {
  createLocalAutomation,
  getLocalAutomationHistory,
  pauseLocalAutomation,
  resumeLocalAutomation,
} from '@/services/automations/automationActions';
import { AUTOMATION_SCHEDULE_CHIPS } from '@/services/automations/constants';
import type { LocalAutomationRunRecord } from '@/services/automations/types';
import { previewPrompt, shortId } from '@/services/crons/format';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type {
  AutomationEntry,
  CronRecord,
} from '@factory/droid-sdk-core/protocol/daemon';
import type { ReactNode } from 'react';

type Focus =
  | 'name'
  | 'schedule'
  | 'scheduleCustom'
  | 'instructions'
  | 'visual'
  | 'memory'
  | 'submit';

/** Free-form prose fields: Up/Down move between their rows first. */
const GUIDANCE_FIELDS: ReadonlySet<Focus> = new Set([
  'instructions',
  'visual',
  'memory',
]);
const GUIDANCE_MAX_VISIBLE_ROWS = 3;

type Screen = 'browse' | 'paused' | 'details' | 'create';
type DetailsParent = 'browse' | 'paused';

/** One listed automation: a job, or a timer of the session. */
type ManagedAutomation =
  | { kind: 'job'; entry: AutomationEntry }
  | { kind: 'timer'; entry: CronRecord };

/** A job and a timer may share an id, so a row's key begins with its kind. */
function automationRowKey({ kind, entry }: ManagedAutomation): string {
  return `${kind}:${entry.id}`;
}

// A loop has no name: its id leads, then its prompt as /loop excerpts it.
function automationName({ kind, entry }: ManagedAutomation): string {
  return kind === 'timer'
    ? `${shortId(entry.id)} ${previewPrompt(entry)}`
    : entry.name;
}

type BrowseItem =
  | { kind: 'automation'; automation: ManagedAutomation }
  | { kind: 'create' }
  | { kind: 'paused' };

interface AutomationsModalProps {
  width: number;
  automations: AutomationEntry[];
  /** Already scoped to the current session and machine by the app. */
  sessionTimers: readonly CronRecord[];
  onTimersChanged: () => void;
  isLoading: boolean;
  /** Effective pane height budget from PaneHost; sizes the visible-row count. */
  paneHeight?: number;
  onCancel: () => void;
  onChanged: () => void;
  onOpenSession: (sessionId: string) => Promise<boolean>;
  /** A remote droid's machine, whose own automations are listed and changed. */
  machine?: { id: string; name: string };
}

// Fixed visible-row count used when no pane height budget is threaded in (the
// modal is rendered outside a pane, e.g. an isolation test).
const AUTOMATIONS_LIST_FALLBACK_ROWS = 10;
const AUTOMATIONS_LIST_MIN_ROWS = 3;
const AUTOMATIONS_LIST_ANCHOR_ROW = 4;
// The details screen renders the "Recent runs" header (plus its top margin)
// above the run list, so reserve those rows from the run window's budget.
const AUTOMATIONS_DETAIL_RUNS_HEADER_ROWS = 2;

const DEFAULT_CHIP_INDEX = 0;
const CUSTOM_CHIP_INDEX = AUTOMATION_SCHEDULE_CHIPS.findIndex(
  (chip) => chip.value === null
);

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function displayValue(value: string): string {
  return sanitizeTerminalDisplayText(value, { stripSgr: true });
}

function formatRunDuration(durationMs: number | undefined): string | null {
  if (durationMs === undefined) {
    return null;
  }
  return `${Math.max(1, Math.round(durationMs / 1000))}s`;
}

interface DetailLine {
  readonly label: string;
  readonly value: string;
}

function buildAutomationDetailLines(
  automation: AutomationEntry,
  t: (key: string) => string
): DetailLine[] {
  const lines: DetailLine[] = [];
  if (automation.description) {
    lines.push({
      label: t('automations.modal.detail.description'),
      value: displayValue(automation.description),
    });
  }
  if (automation.schedule) {
    lines.push({
      label: t('automations.modal.detail.schedule'),
      value: displayValue(automation.schedule),
    });
  }
  lines.push({
    label: t('automations.modal.detail.status'),
    value: automation.status,
  });
  const nextRun = formatCronTime(automation.nextRunAt);
  if (nextRun) {
    lines.push({
      label: t('automations.modal.detail.nextRun'),
      value: nextRun,
    });
  }
  const lastRun = formatCronTime(automation.lastRunAt);
  if (lastRun) {
    lines.push({
      label: t('automations.modal.detail.lastRun'),
      value: lastRun,
    });
  }
  return lines;
}

interface AutomationRowProps {
  automation: ManagedAutomation;
  isSelected: boolean;
}

function AutomationRow({ automation, isSelected }: AutomationRowProps) {
  const accent = isSelected ? COLORS.primary : COLORS.text.secondary;
  const schedule =
    automation.kind === 'timer'
      ? formatCronCadence(automation.entry.schedule.expression)
      : automation.entry.schedule;
  return (
    <Text
      color={accent}
      // The window counts one row for each entry.
      wrap={automation.kind === 'timer' ? 'truncate-middle' : 'wrap'}
    >
      {`${isSelected ? '\u25b8' : ' '} ${displayValue(automationName(automation))} [${
        automation.entry.status
      }] ${schedule ? `\u00b7 ${displayValue(schedule)}` : ''}`}
    </Text>
  );
}

/** The open loop, drawn as /loop draws the row its cursor is on. */
function OpenLoop({
  loop,
  isStopAsked,
}: {
  loop: CronRecord;
  isStopAsked: boolean;
}) {
  const now = useCountdownTick();
  return (
    <LoopRow
      task={loop}
      isSelected
      isFocused
      // The question stands in for the lines, which may be taller than the pane.
      isExpanded={!isStopAsked}
      isConfirming={isStopAsked}
      now={now}
    />
  );
}

function FormTextField({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <Box flexDirection="column">
      <Text color={COLORS.text.muted}>{label}</Text>
      {children}
    </Box>
  );
}

export function AutomationsModal({
  width,
  automations,
  sessionTimers,
  onTimersChanged,
  isLoading,
  paneHeight,
  onCancel,
  onChanged,
  onOpenSession,
  machine,
}: AutomationsModalProps) {
  const { t } = useTranslation('commands');
  const machineId = machine?.id;
  // Timers lead in /loop's order; jobs follow in the order of their names as
  // saved.
  const sortedAutomations = useMemo<ManagedAutomation[]>(
    () => [
      ...sessionTimers
        .toSorted(compareCronRecords)
        .map((entry) => ({ kind: 'timer' as const, entry })),
      ...automations
        .toSorted((left, right) => left.name.localeCompare(right.name))
        .map((entry) => ({ kind: 'job' as const, entry })),
    ],
    [automations, sessionTimers]
  );
  const activeAutomations = useMemo(
    () =>
      sortedAutomations.filter(
        (automation) => automation.entry.status !== 'paused'
      ),
    [sortedAutomations]
  );
  const pausedAutomations = useMemo(
    () =>
      sortedAutomations.filter(
        (automation) => automation.entry.status === 'paused'
      ),
    [sortedAutomations]
  );
  const browseItems = useMemo<BrowseItem[]>(
    () => [
      ...activeAutomations.map((automation) => ({
        kind: 'automation' as const,
        automation,
      })),
      { kind: 'create' as const },
      ...(pausedAutomations.length > 0 ? [{ kind: 'paused' as const }] : []),
    ],
    [activeAutomations, pausedAutomations.length]
  );
  const [screen, setScreen] = useState<Screen>('browse');
  // The lists window to the pane budget; only the create form sizes the pane.
  const contentRef = useMeasuredPaneContent(screen === 'create');
  const [focus, setFocus] = useState<Focus>('name');
  // The open entry's kind is kept with its id, which a job and a timer may
  // share.
  const [detailAutomationKey, setDetailAutomationKey] = useState<{
    kind: ManagedAutomation['kind'];
    id: string;
  } | null>(null);
  const [detailsParent, setDetailsParent] = useState<DetailsParent>('browse');
  const [runHistory, setRunHistory] = useState<
    Record<string, LocalAutomationRunRecord[]>
  >({});
  const [historyLoadingId, setHistoryLoadingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [chipIndex, setChipIndex] = useState(DEFAULT_CHIP_INDEX);
  const [customSchedule, setCustomSchedule] = useState('');
  const [instructions, setInstructions] = useState('');
  const [visualDescription, setVisualDescription] = useState('');
  const [memoryStrategy, setMemoryStrategy] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The kind whose request is out. A timer's says /loop's word, and offers no
  // key under the frame until it settles.
  const [submitting, setSubmitting] = useState<
    ManagedAutomation['kind'] | null
  >(null);

  const selectedChip = AUTOMATION_SCHEDULE_CHIPS[chipIndex];
  const isCustomChip = chipIndex === CUSTOM_CHIP_INDEX;
  const detailAutomation = sortedAutomations.find(
    ({ kind, entry }) =>
      kind === detailAutomationKey?.kind && entry.id === detailAutomationKey.id
  );
  const detailRuns =
    detailAutomationKey?.kind === 'job'
      ? (runHistory[detailAutomationKey.id] ?? [])
      : [];
  // An open timer is /loop's row, under /loop's keys.
  const isTimerOpen =
    screen === 'details' && detailAutomationKey?.kind === 'timer';
  const openLoop =
    isTimerOpen && detailAutomation?.kind === 'timer'
      ? detailAutomation.entry
      : null;
  // One request at a time: while it is out no key is the loop's.
  const keyedLoop = submitting ? null : openLoop;
  const loopControls = useLoopControls({
    loops: keyedLoop ? [keyedLoop] : [],
    setError,
    setNotice,
    setIsSubmitting: (isOut) => setSubmitting(isOut ? 'timer' : null),
    onChanged: (answer) => {
      onTimersChanged();
      if (answer === 'stopped') {
        // Not left to the list, which would call the loop gone, nor on a
        // Paused list that Esc went back to and the stop emptied.
        setScreen('browse');
        setNotice(null);
      } else if (answer) {
        // Back follows the answer, not the list's last read, as a job's does.
        setDetailsParent(answer.status === 'paused' ? 'paused' : 'browse');
      }
    },
  });
  // The list alone says an open timer is gone: once it no longer holds the
  // timer and no request of the timer's is out, whose answer may yet close
  // the details itself.
  if (isTimerOpen && !detailAutomation && submitting !== 'timer') {
    setScreen('browse');
    setError(null);
    setNotice(t('automations.modal.timerUnavailable'));
  }

  // Canonical menu-list selection (CLI-2129): one instance per screen's list,
  // keyed by automation/run id so the cursor follows rows across refreshes; a
  // vanished row falls back to the first row of that list.
  const {
    selectedIndex: browseIndex,
    selectedRow: selectedBrowseItem,
    handleArrow: handleBrowseArrow,
    selectKey: selectBrowseKey,
  } = useMenuListSelection<BrowseItem>({
    rows: browseItems,
    rowKey: (item) =>
      item.kind === 'automation'
        ? automationRowKey(item.automation)
        : item.kind,
  });
  const {
    selectedIndex: pausedIndex,
    handleArrow: handlePausedArrow,
    selectKey: selectPausedKey,
  } = useMenuListSelection<ManagedAutomation>({
    rows: pausedAutomations,
    rowKey: automationRowKey,
  });
  const {
    selectedIndex: runIndex,
    selectedRow: selectedRun,
    handleArrow: handleRunArrow,
    selectKey: selectRunKey,
  } = useMenuListSelection<LocalAutomationRunRecord>({
    rows: detailRuns,
    rowKey: (run) => run.runId,
  });

  const selectedAutomation =
    screen === 'details'
      ? detailAutomation
      : screen === 'paused'
        ? pausedAutomations[pausedIndex]
        : selectedBrowseItem?.kind === 'automation'
          ? selectedBrowseItem.automation
          : undefined;

  // Window each list to the pane's height budget so long lists scroll in place
  // instead of overflowing the terminal (falls back to a fixed count outside a
  // pane). Only one screen renders at a time, so the active/paused lists share
  // the whole budget; the details screen splits it between the detail lines and
  // the run list.
  const listVisibleCount = getBudgetedVisibleRowCount({
    paneHeight,
    chromeRows: AUTOMATIONS_LIST_CHROME_ROWS,
    fallbackRows: AUTOMATIONS_LIST_FALLBACK_ROWS,
    minRows: AUTOMATIONS_LIST_MIN_ROWS,
  });
  // Jobs an earlier read left stay undrawn while they are read again.
  const listedActive = isLoading
    ? activeAutomations.filter(({ kind }) => kind === 'timer')
    : activeAutomations;
  const activeWindow = getWindowedListSlice({
    items: listedActive,
    // Selection can rest on the create/paused actions (index past the active
    // list); clamp so the window shows the tail of the active list then.
    selectedIndex: Math.min(
      browseIndex,
      Math.max(0, activeAutomations.length - 1)
    ),
    // Loops and jobs each stand under a heading, and the chrome counts one.
    visibleCount:
      listVisibleCount > 1 &&
      listedActive[0]?.kind === 'timer' &&
      listedActive.at(-1)?.kind === 'job'
        ? listVisibleCount - 1
        : listVisibleCount,
    anchorRow: AUTOMATIONS_LIST_ANCHOR_ROW,
  });
  const pausedWindow = getWindowedListSlice({
    items: pausedAutomations,
    selectedIndex: pausedIndex,
    visibleCount: listVisibleCount,
    anchorRow: AUTOMATIONS_LIST_ANCHOR_ROW,
  });
  const detailLines =
    detailAutomation?.kind === 'job'
      ? buildAutomationDetailLines(detailAutomation.entry, t)
      : [];
  const visibleDetailLines = detailLines.slice(
    0,
    Math.max(0, listVisibleCount)
  );
  const detailRunsWindow = getWindowedListSlice({
    items: detailRuns,
    selectedIndex: runIndex,
    visibleCount: Math.max(
      0,
      listVisibleCount -
        visibleDetailLines.length -
        AUTOMATIONS_DETAIL_RUNS_HEADER_ROWS
    ),
    anchorRow: AUTOMATIONS_LIST_ANCHOR_ROW,
  });

  const formFields = useMemo<Focus[]>(
    () => [
      'name',
      'schedule',
      ...(isCustomChip ? (['scheduleCustom'] as const) : []),
      'instructions',
      'visual',
      'memory',
      'submit',
    ],
    [isCustomChip]
  );

  const handleFieldChange =
    (setter: (value: string) => void) => (value: string) => {
      setter(value);
      setError(null);
      setNotice(null);
    };

  const cycleFormFocus = useCallback(
    (direction: 1 | -1) => {
      const currentIndex = formFields.indexOf(focus);
      const nextIndex =
        (Math.max(0, currentIndex) + direction + formFields.length) %
        formFields.length;
      setFocus(formFields[nextIndex]);
    },
    [focus, formFields]
  );

  const cycleChip = useCallback((direction: 1 | -1) => {
    setError(null);
    setNotice(null);
    setChipIndex((previous) => {
      const length = AUTOMATION_SCHEDULE_CHIPS.length;
      return (previous + direction + length) % length;
    });
  }, []);

  const openDetails = useCallback(
    async (
      { kind, entry: automation }: ManagedAutomation,
      parent: DetailsParent
    ) => {
      setDetailAutomationKey({ kind, id: automation.id });
      setDetailsParent(parent);
      selectRunKey(null);
      setScreen('details');
      setError(null);
      setNotice(null);
      if (
        // Runs are a job's.
        kind === 'timer' ||
        !automation.isValid ||
        runHistory[automation.id] !== undefined ||
        historyLoadingId === automation.id
      ) {
        return;
      }
      setHistoryLoadingId(automation.id);
      try {
        const runs = await getLocalAutomationHistory(automation.id, machineId);
        setRunHistory((previous) => ({ ...previous, [automation.id]: runs }));
      } catch (caughtError) {
        setError(formatError(caughtError));
      } finally {
        setHistoryLoadingId((current) =>
          current === automation.id ? null : current
        );
      }
    },
    [historyLoadingId, machineId, runHistory, selectRunKey]
  );

  const handleCreate = useCallback(async () => {
    const trimmedName = name.trim();
    const trimmedSchedule = isCustomChip
      ? customSchedule.trim()
      : (selectedChip?.value ?? '');
    if (!trimmedName) {
      setError(t('automations.modal.emptyName'));
      return;
    }
    if (!trimmedSchedule) {
      setError(t('automations.modal.emptySchedule'));
      return;
    }
    setError(null);
    setNotice(null);
    setSubmitting('job');
    try {
      await createLocalAutomation(
        {
          id: buildAutomationSlug(trimmedName),
          name: trimmedName,
          schedule: trimmedSchedule,
          ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
          ...(visualDescription.trim()
            ? { visualDescription: visualDescription.trim() }
            : {}),
          ...(memoryStrategy.trim()
            ? { memoryStrategy: memoryStrategy.trim() }
            : {}),
          creationSource: AutomationCreationSource.CliMenu,
        },
        machineId
      );
      setName('');
      setInstructions('');
      setVisualDescription('');
      setMemoryStrategy('');
      setCustomSchedule('');
      setChipIndex(DEFAULT_CHIP_INDEX);
      setFocus('name');
      selectBrowseKey(null);
      setScreen('browse');
      setNotice(t('automations.modal.created'));
      onChanged();
    } catch (caughtError) {
      setError(formatError(caughtError));
    } finally {
      setSubmitting(null);
    }
  }, [
    customSchedule,
    instructions,
    isCustomChip,
    machineId,
    memoryStrategy,
    name,
    onChanged,
    selectBrowseKey,
    selectedChip,
    t,
    visualDescription,
  ]);

  const handleTogglePaused = useCallback(async () => {
    if (
      selectedAutomation?.kind !== 'job' ||
      !selectedAutomation.entry.isValid
    ) {
      return;
    }
    setError(null);
    setNotice(null);
    setSubmitting('job');
    try {
      if (selectedAutomation.entry.status === 'paused') {
        await resumeLocalAutomation(selectedAutomation.entry.id, machineId);
        setDetailsParent('browse');
        setNotice(t('automations.modal.resumed'));
      } else {
        await pauseLocalAutomation(selectedAutomation.entry.id, machineId);
        setDetailsParent('paused');
        setNotice(t('automations.modal.paused'));
      }
      onChanged();
    } catch (caughtError) {
      setError(formatError(caughtError));
    } finally {
      setSubmitting(null);
    }
  }, [machineId, onChanged, selectedAutomation, t]);

  const handleOpenRun = useCallback(async () => {
    const run = selectedRun;
    if (!run) return;
    if (!run.sessionId) {
      setNotice(t('automations.modal.detail.noSession'));
      return;
    }
    setError(null);
    setNotice(t('automations.modal.detail.openingSession'));
    setSubmitting('job');
    try {
      const opened = await onOpenSession(run.sessionId);
      if (!opened) {
        setNotice(null);
        setError(t('automations.modal.detail.sessionUnavailable'));
      }
    } catch (caughtError) {
      setNotice(null);
      setError(formatError(caughtError));
    } finally {
      setSubmitting(null);
    }
  }, [selectedRun, onOpenSession, t]);

  useKeypressHandler(
    (event) => {
      const char = plainChar(event);
      if (loopControls.handleKey(event, keyedLoop)) return;
      if (isKey(event, NamedKey.Escape)) {
        if (screen === 'browse') {
          onCancel();
        } else if (screen === 'details') {
          setScreen(detailsParent);
          setError(null);
          setNotice(null);
        } else {
          setScreen('browse');
          setError(null);
          setNotice(null);
        }
        return;
      }
      // A timer's keys are /loop's alone.
      if (submitting || isTimerOpen) return;

      if (screen === 'browse') {
        if (isKey(event, NamedKey.UpArrow)) {
          handleBrowseArrow(-1);
          return;
        }
        if (isKey(event, NamedKey.DownArrow)) {
          handleBrowseArrow(1);
          return;
        }
        if (isKey(event, NamedKey.Return)) {
          if (selectedBrowseItem?.kind === 'automation') {
            void openDetails(selectedBrowseItem.automation, 'browse');
          } else if (selectedBrowseItem?.kind === 'create') {
            setScreen('create');
            setFocus('name');
            setError(null);
            setNotice(null);
          } else if (selectedBrowseItem?.kind === 'paused') {
            setScreen('paused');
            selectPausedKey(null);
            setError(null);
            setNotice(null);
          }
        }
        return;
      }

      if (screen === 'paused') {
        if (isKey(event, NamedKey.UpArrow)) {
          handlePausedArrow(-1);
          return;
        }
        if (isKey(event, NamedKey.DownArrow)) {
          handlePausedArrow(1);
          return;
        }
        if (isKey(event, NamedKey.Return) && selectedAutomation) {
          void openDetails(selectedAutomation, 'paused');
        }
        return;
      }

      if (screen === 'details') {
        if (char === 'p' || char === 'P') {
          void handleTogglePaused();
          return;
        }
        if (isKey(event, NamedKey.UpArrow)) {
          handleRunArrow(-1);
          return;
        }
        if (isKey(event, NamedKey.DownArrow)) {
          handleRunArrow(1);
          return;
        }
        if (isKey(event, NamedKey.Return)) {
          void handleOpenRun();
        }
        return;
      }

      if (focus === 'schedule') {
        if (isKey(event, NamedKey.LeftArrow)) {
          cycleChip(-1);
          return;
        }
        if (isKey(event, NamedKey.RightArrow)) {
          cycleChip(1);
          return;
        }
        if (isKey(event, NamedKey.Return)) {
          cycleFormFocus(1);
          return;
        }
      }
      if (focus === 'submit' && isKey(event, NamedKey.Return)) {
        void handleCreate();
        return;
      }
      // A guidance field leaves only from an edge row, through its arrow
      // callbacks.
      if (
        GUIDANCE_FIELDS.has(focus) &&
        (isKey(event, NamedKey.UpArrow) || isKey(event, NamedKey.DownArrow))
      ) {
        return;
      }
      if (isKey(event, NamedKey.UpArrow)) {
        cycleFormFocus(-1);
        return;
      }
      if (isKey(event, NamedKey.DownArrow) || isKey(event, NamedKey.Tab)) {
        cycleFormFocus(1);
      }
    },
    { isActive: true }
  );

  const title =
    screen === 'details' && detailAutomation
      ? t('automations.modal.detail.title', {
          name: displayValue(automationName(detailAutomation)),
        })
      : screen === 'paused'
        ? t('automations.modal.pausedTitle')
        : screen === 'create'
          ? t('automations.modal.createTitle')
          : machine
            ? t('automations.modal.remoteTitle', { machine: machine.name })
            : t('automations.modal.title');
  const helpText =
    screen === 'browse'
      ? t('automations.modal.helpBrowse')
      : screen === 'paused'
        ? t('automations.modal.helpPaused')
        : screen === 'details'
          ? !isTimerOpen
            ? t('automations.modal.helpDetail')
            : loopControls.stopId
              ? t('loop.modal.helpConfirm')
              : t('automations.modal.helpTimer')
          : focus === 'schedule'
            ? t('automations.modal.helpSchedule')
            : GUIDANCE_FIELDS.has(focus)
              ? t('automations.modal.helpGuidance')
              : t('automations.modal.helpCreate');
  const guidanceInputProps = {
    multiline: true,
    width: getMenuContentWidth(width),
    maxVisibleRows: GUIDANCE_MAX_VISIBLE_ROWS,
    onUpArrowAtTop: () => cycleFormFocus(-1),
    onDownArrowAtBottom: () => cycleFormFocus(1),
  } as const;

  // A window's rows: the chat's loops, which lead, apart from the jobs.
  const drawRows = (
    { windowStart, visibleItems }: typeof activeWindow,
    selectedIndex: number
  ) => {
    const rows = visibleItems.map((automation, i) => (
      <AutomationRow
        key={automationRowKey(automation)}
        automation={automation}
        isSelected={windowStart + i === selectedIndex}
      />
    ));
    const loopCount = visibleItems.filter(
      ({ kind }) => kind === 'timer'
    ).length;
    return { loops: rows.slice(0, loopCount), jobs: rows.slice(loopCount) };
  };
  const activeRows = drawRows(activeWindow, browseIndex);
  const pausedRows = drawRows(pausedWindow, pausedIndex);
  const loopsHeader = (
    <Text color={COLORS.text.secondary}>
      {t('loop.modal.scheduledTasksHeader')}
    </Text>
  );

  return (
    <Box ref={contentRef} flexDirection="column" flexShrink={0}>
      <MenuContainer
        title={title}
        helpText={submitting === 'timer' ? '' : helpText}
        width={width}
      >
        <Box flexDirection="column">
          {openLoop && (
            <OpenLoop
              loop={openLoop}
              isStopAsked={loopControls.stopId !== null}
            />
          )}

          {screen === 'browse' && (
            <Box flexDirection="column">
              {activeRows.loops.length > 0 && loopsHeader}
              {activeRows.loops}
              {isLoading ? (
                <Text color={COLORS.text.muted}>
                  {t('automations.modal.loading')}
                </Text>
              ) : (
                <>
                  {(activeRows.jobs.length > 0 ||
                    activeRows.loops.length === 0) && (
                    <Text color={COLORS.text.secondary}>
                      {t('automations.modal.activeHeader')}
                    </Text>
                  )}
                  {activeAutomations.length > 0 ? (
                    activeRows.jobs
                  ) : (
                    <Text color={COLORS.text.muted}>
                      {t('automations.modal.noActive')}
                    </Text>
                  )}
                  <Box marginTop={1} flexDirection="column">
                    <Text
                      color={
                        browseIndex === activeAutomations.length
                          ? COLORS.primary
                          : COLORS.text.secondary
                      }
                    >
                      {`${browseIndex === activeAutomations.length ? '\u25b8' : ' '} ${t('automations.modal.createAction')}`}
                    </Text>
                    {pausedAutomations.length > 0 && (
                      <Text
                        color={
                          browseIndex === activeAutomations.length + 1
                            ? COLORS.primary
                            : COLORS.text.secondary
                        }
                      >
                        {`${browseIndex === activeAutomations.length + 1 ? '\u25b8' : ' '} ${t('automations.modal.pausedAction', { count: pausedAutomations.length })}`}
                      </Text>
                    )}
                  </Box>
                </>
              )}
            </Box>
          )}

          {screen === 'paused' && (
            // The chrome counts a heading and actions this list does not
            // draw: its loops' heading and the blank row take their rows.
            <Box flexDirection="column">
              {pausedRows.loops.length > 0 && loopsHeader}
              {pausedRows.loops}
              {pausedRows.loops.length > 0 && pausedRows.jobs.length > 0 && (
                <Text> </Text>
              )}
              {pausedRows.jobs}
            </Box>
          )}

          {screen === 'details' && detailAutomation?.kind === 'job' && (
            <Box flexDirection="column">
              {visibleDetailLines.map((line) => (
                <Box key={`${detailAutomation.entry.id}-detail-${line.label}`}>
                  <Text color={COLORS.text.muted}>{line.label}: </Text>
                  <Text color={COLORS.text.secondary}>{line.value}</Text>
                </Box>
              ))}
              <Box marginTop={1} flexDirection="column">
                <Text color={COLORS.text.secondary}>
                  {t('automations.modal.detail.recentRuns')}
                </Text>
                {historyLoadingId === detailAutomation.entry.id ? (
                  <Text color={COLORS.text.muted}>
                    {t('automations.modal.detail.loadingRuns')}
                  </Text>
                ) : detailRuns.length > 0 ? (
                  detailRunsWindow.visibleItems.map((run, i) => {
                    const index = detailRunsWindow.windowStart + i;
                    const startedAt =
                      formatCronTime(run.startedAt) ?? run.startedAt;
                    const duration = formatRunDuration(run.durationMs);
                    const runText = duration
                      ? t('automations.modal.detail.runLineWithDuration', {
                          status: run.status,
                          startedAt,
                          duration,
                        })
                      : t('automations.modal.detail.runLine', {
                          status: run.status,
                          startedAt,
                        });
                    return (
                      <Text
                        key={run.runId}
                        color={
                          index === runIndex
                            ? COLORS.primary
                            : COLORS.text.secondary
                        }
                      >
                        {`${index === runIndex ? '\u25b8' : ' '} ${runText}${
                          run.sessionId
                            ? t('automations.modal.detail.openSessionSuffix')
                            : ''
                        }`}
                      </Text>
                    );
                  })
                ) : (
                  <Text color={COLORS.text.muted}>
                    {t('automations.modal.detail.noRuns')}
                  </Text>
                )}
              </Box>
            </Box>
          )}

          {screen === 'create' && (
            <Box flexDirection="column">
              <Text color={COLORS.text.secondary}>
                {t('automations.modal.createIntro')}
              </Text>
              <Box marginTop={1} flexDirection="column">
                <FormTextField label={t('automations.modal.nameLabel')}>
                  <TextInput
                    value={name}
                    onChange={handleFieldChange(setName)}
                    placeholder={t('automations.modal.namePlaceholder')}
                    focus={focus === 'name'}
                    onSubmit={() => setFocus('schedule')}
                  />
                </FormTextField>
                <Text color={COLORS.text.muted}>
                  {t('automations.modal.scheduleLabel')}
                </Text>
                <CadenceChips
                  chips={AUTOMATION_SCHEDULE_CHIPS}
                  selectedIndex={chipIndex}
                  isFocused={focus === 'schedule'}
                />
                {isCustomChip && (
                  <FormTextField
                    label={t('automations.modal.scheduleCustomLabel')}
                  >
                    <TextInput
                      value={customSchedule}
                      onChange={handleFieldChange(setCustomSchedule)}
                      placeholder={t(
                        'automations.modal.scheduleCustomPlaceholder'
                      )}
                      focus={focus === 'scheduleCustom'}
                      onSubmit={() => setFocus('instructions')}
                    />
                  </FormTextField>
                )}
              </Box>
              <Box marginTop={1} flexDirection="column">
                <Text color={COLORS.text.secondary}>
                  {t('automations.modal.guidanceHeader')}
                </Text>
                <FormTextField label={t('automations.modal.instructionsLabel')}>
                  <TextInput
                    {...guidanceInputProps}
                    value={instructions}
                    onChange={handleFieldChange(setInstructions)}
                    placeholder={t('automations.modal.instructionsPlaceholder')}
                    focus={focus === 'instructions'}
                    onSubmit={() => setFocus('visual')}
                  />
                </FormTextField>
                <FormTextField label={t('automations.modal.visualLabel')}>
                  <TextInput
                    {...guidanceInputProps}
                    value={visualDescription}
                    onChange={handleFieldChange(setVisualDescription)}
                    placeholder={t('automations.modal.visualPlaceholder')}
                    focus={focus === 'visual'}
                    onSubmit={() => setFocus('memory')}
                  />
                </FormTextField>
                <FormTextField label={t('automations.modal.memoryLabel')}>
                  <TextInput
                    {...guidanceInputProps}
                    value={memoryStrategy}
                    onChange={handleFieldChange(setMemoryStrategy)}
                    placeholder={t('automations.modal.memoryPlaceholder')}
                    focus={focus === 'memory'}
                    onSubmit={() => setFocus('submit')}
                  />
                </FormTextField>
              </Box>
              <Box marginTop={1}>
                <Text
                  bold={focus === 'submit'}
                  color={
                    focus === 'submit' ? COLORS.primary : COLORS.text.secondary
                  }
                >
                  {`${focus === 'submit' ? '\u25b8' : ' '} ${t('automations.modal.createSubmit')}`}
                </Text>
              </Box>
            </Box>
          )}

          {submitting && (
            <Text color={COLORS.primary}>
              {submitting === 'timer'
                ? t('loop.modal.starting')
                : t('automations.modal.saving')}
            </Text>
          )}
          {notice && <Text color={COLORS.success}>{notice}</Text>}
          {error && <Text color={COLORS.error}>{error}</Text>}
        </Box>
      </MenuContainer>
    </Box>
  );
}
