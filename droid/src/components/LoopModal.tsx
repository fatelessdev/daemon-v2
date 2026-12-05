import { Box, Text } from 'ink';
import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { type CronRecord } from '@factory/droid-sdk-core/protocol/daemon';
import {
  compareCronRecords,
  cronExpressionToIntervalMs,
  formatCronCadence,
  formatCronCountdown,
  formatCronTime,
  isUserVisibleCron,
} from '@factory/utils/crons';

import {
  formatLoopInterval,
  getLoopIntervalParseErrorMessage,
  parseLoopInterval,
} from '@/commands/loop';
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
import { useCountdownTick } from '@/hooks/useCountdownTick';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { NamedKey } from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import type { KeyPress } from '@/keyboard/types';
import { LOOP_LIST_CHROME_ROWS } from '@/panes/constants';
import {
  DEFAULT_CADENCE_CHIPS,
  SESSION_LOOP_RECIPES,
} from '@/services/crons/constants';
import {
  createSessionCron,
  deleteCronAction,
  editCron,
  pauseCron,
  resumeCron,
} from '@/services/crons/cronActions';
import {
  formatCronStatusBadge,
  formatLoopActionError,
  previewPrompt,
  sanitizeDetailValue,
  shortId,
} from '@/services/crons/format';
import type { CronRecipe } from '@/services/crons/types';

type Focus = 'list' | 'chips' | 'custom' | 'prompt';
type FormMode = { kind: 'create' } | { kind: 'edit'; cronId: string };

interface LoopModalProps {
  width: number;
  scheduledTasks: CronRecord[];
  cronHistory?: CronRecord[];
  currentSessionId: string | null;
  currentSessionCwd: string;
  /** Effective pane height budget from PaneHost; sizes the visible-row count. */
  paneHeight?: number;
  onCancel: () => void;
  onChanged?: () => void;
  onCreated?: (cron: CronRecord) => void;
}

const PROMPT_MARKER_WIDTH = '> '.length;
const PROMPT_MAX_VISIBLE_ROWS = 3;
const MAX_RECENT_TEMPLATES = 3;
const DEFAULT_CHIP_INDEX = 0;
const CUSTOM_CHIP_INDEX = DEFAULT_CADENCE_CHIPS.findIndex(
  (chip) => chip.intervalMs === null
);

// Fixed visible-row count used when no pane height budget is threaded in (the
// modal is rendered outside a pane, e.g. an isolation test).
const LOOP_LIST_FALLBACK_ROWS = 6;
const LOOP_LIST_MIN_ROWS = 2;
const LOOP_LIST_ANCHOR_ROW = 2;

function parseCustomCadence(raw: string): {
  intervalMs: number | null;
  error: string | null;
} {
  const trimmed = raw.trim();
  if (!trimmed) return { intervalMs: null, error: null };
  const parsed = parseLoopInterval(trimmed);
  if (!parsed.ok) {
    return {
      intervalMs: null,
      error: getLoopIntervalParseErrorMessage(parsed.reason),
    };
  }
  return { intervalMs: parsed.intervalMs, error: null };
}

function sessionTasks(
  tasks: CronRecord[],
  currentSessionId: string | null
): CronRecord[] {
  return tasks.filter(
    (task) =>
      isUserVisibleCron(task) && task.scope.sessionId === currentSessionId
  );
}

function recentTemplateKey(cron: CronRecord): string {
  return [cron.schedule.expression, cron.payload.prompt].join('\u0000');
}

function getRecentTemplates(
  history: CronRecord[],
  visibleTasks: CronRecord[]
): CronRecord[] {
  const visibleKeys = new Set(visibleTasks.map(recentTemplateKey));
  const selectedKeys = new Set<string>();

  return history
    .filter((cron) => ['paused', 'cancelled', 'expired'].includes(cron.status))
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .filter((cron) => {
      const key = recentTemplateKey(cron);
      if (visibleKeys.has(key) || selectedKeys.has(key)) {
        return false;
      }
      selectedKeys.add(key);
      return true;
    })
    .slice(0, MAX_RECENT_TEMPLATES);
}

interface DetailLine {
  readonly label: string;
  readonly value: string;
}

function buildDetailLines(
  cron: CronRecord,
  t: (key: string) => string
): DetailLine[] {
  const lines: DetailLine[] = [
    {
      label: t('loop.modal.detail.prompt'),
      value: sanitizeDetailValue(cron.payload.prompt),
    },
    {
      label: t('loop.modal.detail.target'),
      value: cron.payload.target.type,
    },
  ];
  if (cron.stats.lastRunAt) {
    const last = formatCronTime(cron.stats.lastRunAt);
    if (last) {
      lines.push({ label: t('loop.modal.detail.lastRun'), value: last });
    }
  }
  if (cron.stats.lastError) {
    lines.push({
      label: t('loop.modal.detail.lastError'),
      value: sanitizeDetailValue(cron.stats.lastError),
    });
  }
  return lines;
}

interface LoopRowProps {
  task: CronRecord;
  isSelected: boolean;
  isFocused: boolean;
  isExpanded: boolean;
  isConfirming: boolean;
  /** Drawn in place of the loop's own stop question. */
  confirmPrompt?: string;
  now: number;
}

export function LoopRow({
  task,
  isSelected,
  isFocused,
  isExpanded,
  isConfirming,
  confirmPrompt,
  now,
}: LoopRowProps) {
  const { t } = useTranslation('commands');
  const cadence = formatCronCadence(task.schedule.expression);
  const hasNoUpcomingRun =
    task.status === 'paused' || task.status === 'cancelled';
  const nextRun = hasNoUpcomingRun
    ? null
    : formatCronTime(task.schedule.nextRunAt);
  const countdown = hasNoUpcomingRun
    ? null
    : formatCronCountdown(task.schedule.nextRunAt, now);
  const whenSegment =
    task.status === 'paused'
      ? t('loop.modal.pausedBoundaryHint')
      : nextRun
        ? countdown
          ? `next ${nextRun} \u00b7 ${countdown}`
          : `next ${nextRun}`
        : null;
  const badge = formatCronStatusBadge(task.status);
  const accent = isConfirming
    ? COLORS.error
    : isSelected && isFocused
      ? COLORS.primary
      : COLORS.text.secondary;
  const muted = isConfirming ? COLORS.error : COLORS.text.muted;
  return (
    <Box flexDirection="column">
      <Box>
        <Text color={accent} bold={isSelected && isFocused}>
          {isSelected ? '\u25b8 ' : '  '}
        </Text>
        <Text color={accent}>{shortId(task.id)}</Text>
        <Text color={muted}>{'  '}</Text>
        <Text color={badge.color}>[{badge.label}]</Text>
        <Text color={muted}>{'  '}</Text>
        <Text color={muted}>{cadence.padEnd(10, ' ')}</Text>
        {whenSegment ? <Text color={muted}>{`  ${whenSegment}`}</Text> : null}
        <Text color={muted}>{'  \u00b7 '}</Text>
        <Text color={muted}>#{task.stats.fireCount}</Text>
        <Text color={muted}>{'  '}</Text>
        <Text color={accent}>{previewPrompt(task)}</Text>
      </Box>
      {isExpanded &&
        buildDetailLines(task, t).map((line) => (
          <Box key={`${task.id}-detail-${line.label}`} marginLeft={4}>
            <Text color={COLORS.text.muted}>{line.label}: </Text>
            <Text color={COLORS.text.secondary}>{line.value}</Text>
          </Box>
        ))}
      {isConfirming && (
        <Box marginLeft={2}>
          <Text color={COLORS.error}>
            {confirmPrompt ??
              t('loop.modal.stopConfirm', { id: shortId(task.id) })}
          </Text>
        </Box>
      )}
    </Box>
  );
}

interface RecipePickerProps {
  recipes: readonly CronRecipe[];
  hint: string;
}

function RecipePicker({ recipes, hint }: RecipePickerProps) {
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={COLORS.text.secondary}>{hint}</Text>
      {recipes.map((recipe, index) => (
        <Box key={recipe.id}>
          <Text color={COLORS.primary}>{`  ${index + 1}.`}</Text>
          <Text color={COLORS.text.secondary}>{` ${recipe.label}`}</Text>
        </Box>
      ))}
    </Box>
  );
}

interface RecentTemplatePickerProps {
  templates: CronRecord[];
  isExpanded: boolean;
}

function RecentTemplatePicker({
  templates,
  isExpanded,
}: RecentTemplatePickerProps) {
  const { t } = useTranslation('commands');
  const noun = t('loop.modal.recentLoops');
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={COLORS.text.secondary}>
        {isExpanded
          ? t('loop.modal.recentExpanded', { noun })
          : t('loop.modal.recentCollapsed', {
              count: templates.length,
              noun,
            })}
      </Text>
      {isExpanded &&
        templates.map((template, index) => (
          <Box key={template.id}>
            <Text color={COLORS.primary}>{`  ${index + 1}.`}</Text>
            <Text color={COLORS.text.secondary}>
              {' '}
              {t('loop.modal.recentTemplate', {
                cadence: formatCronCadence(template.schedule.expression),
                prompt: previewPrompt(template),
              })}
            </Text>
          </Box>
        ))}
    </Box>
  );
}

interface LoopControlsOptions {
  /** The loops the host's keys can be for. */
  loops: readonly CronRecord[];
  /** The host's own lines: its error, its notice, its request that is out. */
  setError: (error: string | null) => void;
  setNotice: (notice: string | null) => void;
  setIsSubmitting: (isSubmitting: boolean) => void;
  /**
   * A request was answered: a pause or resume with the loop as the daemon now
   * has it, or null where it has none, and a stop with 'stopped'.
   */
  onChanged?: (answer: CronRecord | null | 'stopped') => void;
}

/**
 * A loop's keys wherever a LoopRow is drawn: p pauses or resumes it, d asks
 * whether to stop it, and y, n and Esc answer.
 */
export function useLoopControls({
  loops,
  setError,
  setNotice,
  setIsSubmitting,
  onChanged,
}: LoopControlsOptions) {
  const { t } = useTranslation('commands');
  const [stopId, setStopId] = useState<string | null>(null);
  // The question is the loop's it was asked of while the host lists that
  // loop: once it does not, the question is dropped, so it never comes back
  // with the loop.
  const asked = loops.find((loop) => loop.id === stopId);
  if (stopId !== null && !asked) setStopId(null);

  const togglePause = async (task: CronRecord) => {
    const isPaused = task.status === 'paused';
    const action = isPaused ? resumeCron : pauseCron;
    setError(null);
    setNotice(null);
    setIsSubmitting(true);
    try {
      const updated = await action(task.id, task.scope.sessionId);
      if (isPaused) {
        const nextRun = formatCronTime(updated?.schedule.nextRunAt);
        setNotice(
          nextRun
            ? t('loop.modal.resumedAtBoundary', { time: nextRun })
            : t('loop.modal.resumedBoundary')
        );
      }
      onChanged?.(updated);
    } catch (caughtError) {
      setError(formatLoopActionError(caughtError));
    } finally {
      setIsSubmitting(false);
    }
  };

  const stop = async (task: CronRecord) => {
    setError(null);
    setIsSubmitting(true);
    try {
      await deleteCronAction(task.id, task.scope.sessionId);
      onChanged?.('stopped');
    } catch (caughtError) {
      setError(formatLoopActionError(caughtError));
    } finally {
      setIsSubmitting(false);
      setStopId(null);
    }
  };

  return {
    /** The id of the loop whose stop question is out. */
    stopId: asked?.id ?? null,
    /**
     * Takes a key press, and says whether it was a loop's: an answer to the
     * question that is out, or else p or d for `loop`.
     */
    handleKey(event: KeyPress, loop: CronRecord | null): boolean {
      const char = plainChar(event);
      if (asked) {
        if (char === 'y' || char === 'Y') {
          void stop(asked);
        } else if (
          char === 'n' ||
          char === 'N' ||
          isKey(event, NamedKey.Escape)
        ) {
          setStopId(null);
        }
        return true;
      }
      if (!loop) return false;
      if (char === 'd') {
        setStopId(loop.id);
        return true;
      }
      if (char === 'p') {
        void togglePause(loop);
        return true;
      }
      return false;
    },
  };
}

// oxlint-disable-next-line react/no-giant-component, react/prefer-useReducer
export function LoopModal({
  width,
  scheduledTasks,
  cronHistory = [],
  currentSessionId,
  currentSessionCwd,
  paneHeight,
  onCancel,
  onChanged,
  onCreated,
}: LoopModalProps) {
  const { t } = useTranslation('commands');
  const now = useCountdownTick();

  const sortedTasks = useMemo(
    () =>
      sessionTasks(scheduledTasks, currentSessionId).toSorted(
        compareCronRecords
      ),
    [scheduledTasks, currentSessionId]
  );
  const recentTemplates = useMemo(
    () => getRecentTemplates(cronHistory, sortedTasks),
    [cronHistory, sortedTasks]
  );

  const [chipIndex, setChipIndex] = useState(DEFAULT_CHIP_INDEX);
  const [customCadence, setCustomCadence] = useState('');
  const [prompt, setPrompt] = useState('');
  const [promptRows, setPromptRows] = useState(1);
  // oxlint-disable react/rerender-state-only-in-handlers
  const [focus, setFocus] = useState<Focus>(
    sortedTasks.length > 0 ? 'list' : 'chips'
  );
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isStopAllAsked, setIsStopAllAsked] = useState(false);
  const [mode, setMode] = useState<FormMode>({ kind: 'create' });
  const [showRecent, setShowRecent] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // oxlint-enable react/rerender-state-only-in-handlers

  const selectedChip = DEFAULT_CADENCE_CHIPS[chipIndex];
  const isCustomChip = chipIndex === CUSTOM_CHIP_INDEX;
  const { intervalMs: customIntervalMs, error: customError } = useMemo(
    () => parseCustomCadence(customCadence),
    [customCadence]
  );
  const intervalMs = isCustomChip
    ? customIntervalMs
    : (selectedChip?.intervalMs ?? null);

  const effectiveFocus: Focus =
    sortedTasks.length === 0 && focus === 'list' ? 'chips' : focus;
  // Canonical menu-list selection (CLI-2129): keyed by cron id, so the cursor
  // follows the loop across refreshes and deletions instead of clamping
  // positionally; a deleted row falls back to the first loop.
  const {
    selectedIndex,
    selectedRow: selectedTask,
    handleArrow,
    selectKey,
  } = useMenuListSelection<CronRecord>({
    rows: sortedTasks,
    rowKey: (task) => task.id,
  });
  const loopControls = useLoopControls({
    loops: sortedTasks,
    setError,
    setNotice,
    setIsSubmitting,
    onChanged,
  });
  const isStopAsked = isStopAllAsked || loopControls.stopId !== null;
  const effectiveExpandedId =
    expandedId && sortedTasks.some((task) => task.id === expandedId)
      ? expandedId
      : null;

  // Window the scheduled-loop list to the pane's height budget so a long list
  // scrolls in place instead of overflowing the terminal and wiping the
  // transcript (falls back to a fixed count when rendered outside a pane).
  // Windowing is presentational only: keyboard navigation still operates over
  // the full `sortedTasks`/`selectedIndex`.
  const listVisibleCount = getBudgetedVisibleRowCount({
    paneHeight,
    // The chrome reserves one prompt row; further prompt rows come out of the
    // list.
    chromeRows: LOOP_LIST_CHROME_ROWS + promptRows - 1,
    fallbackRows: LOOP_LIST_FALLBACK_ROWS,
    minRows: LOOP_LIST_MIN_ROWS,
  });
  // The expanded row renders extra detail lines below it, so when a real budget
  // is in effect subtract those from the window (never below the min). Skipped
  // for the fallback so out-of-pane rendering keeps the fixed count.
  const expandedTask = effectiveExpandedId
    ? (sortedTasks.find((task) => task.id === effectiveExpandedId) ?? null)
    : null;
  const expandedDetailRows = expandedTask
    ? buildDetailLines(expandedTask, t).length
    : 0;
  const taskWindowVisibleCount =
    paneHeight === undefined
      ? listVisibleCount
      : Math.max(LOOP_LIST_MIN_ROWS, listVisibleCount - expandedDetailRows);
  const taskWindow = getWindowedListSlice({
    items: sortedTasks,
    selectedIndex,
    visibleCount: taskWindowVisibleCount,
    anchorRow: LOOP_LIST_ANCHOR_ROW,
  });

  const cycleChip = useCallback((direction: 1 | -1) => {
    setError(null);
    setChipIndex((prev) => {
      const len = DEFAULT_CADENCE_CHIPS.length;
      return (prev + direction + len) % len;
    });
  }, []);

  const cycleFocus = useCallback(
    (direction: 1 | -1) => {
      const sequence: Focus[] = ['list', 'chips'];
      if (isCustomChip) sequence.push('custom');
      sequence.push('prompt');
      const filtered =
        sortedTasks.length === 0
          ? sequence.filter((zone) => zone !== 'list')
          : sequence;
      const currentIdx = Math.max(0, filtered.indexOf(effectiveFocus));
      const nextIdx =
        (currentIdx + direction + filtered.length) % filtered.length;
      setFocus(filtered[nextIdx]);
      setError(null);
    },
    [effectiveFocus, isCustomChip, sortedTasks.length]
  );

  const recipes = SESSION_LOOP_RECIPES;

  const applyRecipe = useCallback((recipe: CronRecipe) => {
    const chipAtIndex = DEFAULT_CADENCE_CHIPS.findIndex(
      (chip) => chip.intervalMs === recipe.intervalMs
    );
    if (chipAtIndex >= 0) {
      setChipIndex(chipAtIndex);
      setCustomCadence('');
    } else {
      setChipIndex(CUSTOM_CHIP_INDEX);
      setCustomCadence(formatLoopInterval(recipe.intervalMs));
    }
    setPrompt(recipe.prompt);
    setFocus('prompt');
    setError(null);
  }, []);

  const resetForm = useCallback(() => {
    setPrompt('');
    setCustomCadence('');
    setChipIndex(DEFAULT_CHIP_INDEX);
    setMode({ kind: 'create' });
    setShowRecent(false);
    setNotice(null);
    setError(null);
  }, []);

  const prefillFromTask = useCallback((task: CronRecord) => {
    const intervalMsForExpr = cronExpressionToIntervalMs(
      task.schedule.expression
    );
    const chipForInterval =
      intervalMsForExpr === null
        ? -1
        : DEFAULT_CADENCE_CHIPS.findIndex(
            (chip) => chip.intervalMs === intervalMsForExpr
          );
    if (chipForInterval >= 0) {
      setChipIndex(chipForInterval);
      setCustomCadence('');
    } else if (intervalMsForExpr !== null) {
      setChipIndex(CUSTOM_CHIP_INDEX);
      setCustomCadence(formatLoopInterval(intervalMsForExpr));
    } else {
      setChipIndex(CUSTOM_CHIP_INDEX);
      setCustomCadence('');
    }
    setPrompt(task.payload.prompt);
  }, []);

  const applyRecentTemplate = useCallback(
    (task: CronRecord) => {
      prefillFromTask(task);
      setMode({ kind: 'create' });
      setShowRecent(false);
      setNotice(null);
      setFocus('prompt');
      setError(null);
    },
    [prefillFromTask]
  );

  const enterEditMode = useCallback(
    (task: CronRecord) => {
      prefillFromTask(task);
      setMode({ kind: 'edit', cronId: task.id });
      setShowRecent(false);
      setNotice(null);
      setFocus('prompt');
      setError(null);
    },
    [prefillFromTask]
  );

  const handleSubmit = useCallback(async () => {
    if (intervalMs === null) {
      setError(
        isCustomChip
          ? (customError ?? t('loop.modal.invalidInterval'))
          : t('loop.modal.invalidInterval')
      );
      return;
    }
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt) {
      setError(t('loop.modal.emptyPrompt'));
      return;
    }
    setError(null);
    setIsSubmitting(true);
    try {
      if (mode.kind === 'edit') {
        await editCron({
          cronId: mode.cronId,
          sessionId: currentSessionId,
          intervalMs,
          prompt: trimmedPrompt,
        });
        resetForm();
        setFocus('list');
        selectKey(null);
        onChanged?.();
        return;
      }
      if (!currentSessionId) {
        setError(t('loop.noActiveSession'));
        return;
      }
      const cron = await createSessionCron({
        sessionId: currentSessionId,
        sessionCwd: currentSessionCwd,
        intervalMs,
        prompt: trimmedPrompt,
      });
      onChanged?.();
      onCreated?.(cron);
      onCancel();
    } catch (caughtError) {
      setError(formatLoopActionError(caughtError));
    } finally {
      setIsSubmitting(false);
    }
  }, [
    currentSessionCwd,
    currentSessionId,
    customError,
    intervalMs,
    isCustomChip,
    mode,
    onCancel,
    onChanged,
    onCreated,
    prompt,
    resetForm,
    selectKey,
    t,
  ]);

  const handleStopAll = useCallback(async () => {
    setError(null);
    setIsSubmitting(true);
    try {
      await Promise.all(
        sortedTasks.map((task) =>
          deleteCronAction(task.id, task.scope.sessionId)
        )
      );
      onChanged?.();
    } catch (caughtError) {
      setError(formatLoopActionError(caughtError));
    } finally {
      setIsSubmitting(false);
      setIsStopAllAsked(false);
    }
  }, [onChanged, sortedTasks]);

  useKeypressHandler(
    (event) => {
      const char = plainChar(event);
      const keyedLoop = effectiveFocus === 'list' ? selectedTask : null;
      // The question about all of them stands before any one loop's keys.
      if (!isStopAllAsked && loopControls.handleKey(event, keyedLoop)) return;
      if (isKey(event, NamedKey.Escape)) {
        if (isStopAllAsked) {
          setIsStopAllAsked(false);
          return;
        }
        if (mode.kind === 'edit') {
          resetForm();
          setFocus(sortedTasks.length > 0 ? 'list' : 'chips');
          return;
        }
        if (effectiveExpandedId) {
          setExpandedId(null);
          return;
        }
        onCancel();
        return;
      }

      if (isStopAllAsked) {
        if (char === 'y' || char === 'Y') {
          void handleStopAll();
          return;
        }
        if (char === 'n' || char === 'N') {
          setIsStopAllAsked(false);
        }
        return;
      }

      if (
        mode.kind === 'create' &&
        recentTemplates.length > 0 &&
        effectiveFocus !== 'list' &&
        effectiveFocus !== 'prompt' &&
        effectiveFocus !== 'custom' &&
        char?.toLowerCase() === 'r'
      ) {
        setShowRecent((previous) => !previous);
        setError(null);
        setNotice(null);
        return;
      }

      // The prompt moves between its own rows and leaves only from an edge,
      // through its arrow callbacks.
      if (
        effectiveFocus !== 'list' &&
        effectiveFocus !== 'prompt' &&
        (isKey(event, NamedKey.UpArrow) || isKey(event, NamedKey.DownArrow))
      ) {
        cycleFocus(isKey(event, NamedKey.UpArrow) ? -1 : 1);
        return;
      }

      if (
        showRecent &&
        mode.kind === 'create' &&
        effectiveFocus !== 'prompt' &&
        effectiveFocus !== 'custom'
      ) {
        const idx = Number(char);
        if (
          Number.isInteger(idx) &&
          idx >= 1 &&
          idx <= recentTemplates.length
        ) {
          applyRecentTemplate(recentTemplates[idx - 1]);
          return;
        }
      }

      if (
        !showRecent &&
        sortedTasks.length === 0 &&
        effectiveFocus !== 'prompt' &&
        effectiveFocus !== 'custom'
      ) {
        const idx = Number(char);
        if (Number.isInteger(idx) && idx >= 1 && idx <= recipes.length) {
          applyRecipe(recipes[idx - 1]);
          return;
        }
      }

      if (effectiveFocus === 'list') {
        if (isKey(event, NamedKey.UpArrow)) {
          if (selectedIndex === 0) {
            cycleFocus(-1);
          } else {
            handleArrow(-1);
          }
          return;
        }
        if (isKey(event, NamedKey.DownArrow)) {
          if (selectedIndex === sortedTasks.length - 1) {
            cycleFocus(1);
          } else {
            handleArrow(1);
          }
          return;
        }
        if (isKey(event, NamedKey.Return) && selectedTask) {
          const isOpening = effectiveExpandedId !== selectedTask.id;
          setExpandedId(isOpening ? selectedTask.id : null);
          return;
        }
        if (char === 'D' && sortedTasks.length > 0) {
          setIsStopAllAsked(true);
          return;
        }
        if (char === 'e' && selectedTask) {
          enterEditMode(selectedTask);
          return;
        }
        return;
      }

      if (effectiveFocus === 'chips') {
        if (isKey(event, NamedKey.LeftArrow)) {
          cycleChip(-1);
          return;
        }
        if (isKey(event, NamedKey.RightArrow)) {
          cycleChip(1);
          return;
        }
        if (isKey(event, NamedKey.Return)) {
          cycleFocus(1);
        }
      }
    },
    { isActive: true }
  );

  const helpText = isStopAsked
    ? t('loop.modal.helpConfirm')
    : effectiveFocus === 'list'
      ? t('loop.modal.helpList')
      : effectiveFocus === 'chips'
        ? t('loop.modal.helpChips')
        : effectiveFocus === 'custom'
          ? t('loop.modal.helpCustom')
          : t('loop.modal.helpPrompt');

  return (
    <MenuContainer
      title={t('loop.modal.title')}
      helpText={helpText}
      width={width}
    >
      <Box flexDirection="column">
        {sortedTasks.length > 0 ? (
          <>
            <Text color={COLORS.text.secondary}>
              {t('loop.modal.scheduledTasksHeader')}
            </Text>
            <Box marginTop={1} flexDirection="column">
              {taskWindow.visibleItems.map((task, i) => {
                const index = taskWindow.windowStart + i;
                return (
                  <LoopRow
                    key={task.id}
                    task={task}
                    isSelected={index === selectedIndex}
                    isFocused={effectiveFocus === 'list'}
                    isExpanded={effectiveExpandedId === task.id}
                    isConfirming={
                      isStopAllAsked || loopControls.stopId === task.id
                    }
                    confirmPrompt={
                      !isStopAllAsked
                        ? undefined
                        : // Anchor the "stop all" confirm to the first VISIBLE
                          // row so it still shows when row 0 is scrolled out.
                          i === 0
                          ? t('loop.modal.stopAllConfirm')
                          : ''
                    }
                    now={now}
                  />
                );
              })}
            </Box>
            <Box marginTop={1}>
              <Text color={COLORS.text.muted}>{'\u2500'.repeat(38)}</Text>
            </Box>
          </>
        ) : (
          <>
            <Text color={COLORS.text.muted}>{t('loop.modal.emptyState')}</Text>
            {!showRecent && (
              <RecipePicker
                recipes={recipes}
                hint={t('loop.modal.recipeHint')}
              />
            )}
          </>
        )}

        <Box marginTop={1} flexDirection="column">
          <Text
            color={
              effectiveFocus !== 'list'
                ? COLORS.text.secondary
                : COLORS.text.muted
            }
            bold={effectiveFocus !== 'list'}
          >
            {mode.kind === 'edit'
              ? t('loop.modal.editingLabel', { id: shortId(mode.cronId) })
              : t('loop.modal.newLoopLabel')}
          </Text>
          {mode.kind === 'create' && recentTemplates.length > 0 && (
            <RecentTemplatePicker
              templates={recentTemplates}
              isExpanded={showRecent}
            />
          )}
          <Box marginTop={1} flexDirection="column">
            <Box>
              <Text
                color={
                  effectiveFocus === 'chips'
                    ? COLORS.text.secondary
                    : COLORS.text.muted
                }
              >
                {t('loop.modal.cadenceLabel')}{' '}
              </Text>
            </Box>
            <CadenceChips
              chips={DEFAULT_CADENCE_CHIPS}
              selectedIndex={chipIndex}
              isFocused={effectiveFocus === 'chips'}
            />
            {isCustomChip && (
              <Box marginTop={1} flexDirection="column">
                <Text
                  color={
                    effectiveFocus === 'custom'
                      ? COLORS.text.secondary
                      : COLORS.text.muted
                  }
                >
                  {t('loop.modal.customCadenceLabel')}
                </Text>
                <Box>
                  <Text
                    color={
                      effectiveFocus === 'custom'
                        ? COLORS.primary
                        : COLORS.text.muted
                    }
                  >
                    &gt;{' '}
                  </Text>
                  <TextInput
                    value={customCadence}
                    onChange={(next) => {
                      setCustomCadence(next);
                      if (error) setError(null);
                    }}
                    placeholder={t('loop.modal.customCadencePlaceholder')}
                    focus={effectiveFocus === 'custom' && !isStopAsked}
                  />
                </Box>
                {customError && <Text color={COLORS.error}>{customError}</Text>}
              </Box>
            )}
            <Box marginTop={1} flexDirection="column">
              <Text
                color={
                  effectiveFocus === 'prompt'
                    ? COLORS.text.secondary
                    : COLORS.text.muted
                }
              >
                {t('loop.modal.promptLabel')}
              </Text>
              <Box>
                <Text
                  color={
                    effectiveFocus === 'prompt'
                      ? COLORS.primary
                      : COLORS.text.muted
                  }
                >
                  &gt;{' '}
                </Text>
                <TextInput
                  multiline
                  width={Math.max(
                    1,
                    getMenuContentWidth(width) - PROMPT_MARKER_WIDTH
                  )}
                  value={prompt}
                  onChange={(next) => {
                    setPrompt(next);
                    if (error) setError(null);
                  }}
                  onSubmit={() => {
                    if (effectiveFocus === 'prompt') void handleSubmit();
                  }}
                  placeholder={t('loop.modal.promptPlaceholder')}
                  focus={effectiveFocus === 'prompt' && !isStopAsked}
                  maxVisibleRows={PROMPT_MAX_VISIBLE_ROWS}
                  onVisibleRowCountChange={setPromptRows}
                  onUpArrowAtTop={() => cycleFocus(-1)}
                  onDownArrowAtBottom={() => cycleFocus(1)}
                />
              </Box>
            </Box>
          </Box>
        </Box>

        {isSubmitting && (
          <Box marginTop={1}>
            <Text color={COLORS.primary}>{t('loop.modal.starting')}</Text>
          </Box>
        )}
        {error && (
          <Box marginTop={1}>
            <Text color={COLORS.error}>{error}</Text>
          </Box>
        )}
        {notice && (
          <Box marginTop={1}>
            <Text color={COLORS.success}>{notice}</Text>
          </Box>
        )}
      </Box>
    </MenuContainer>
  );
}
