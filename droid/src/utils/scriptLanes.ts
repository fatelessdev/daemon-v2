import { ToolOutputDisplay } from '@factory/common/cli';

import {
  drawsHookMessage,
  drawsHookSummary,
  drawsRowlessCall,
} from '@/components/hookDisplayUtils';
import { HookExecutionStatus, MessageType } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import type { CollapsedToolGroup, ToolExecution } from '@/types/types';
import { getScriptStepTitle } from '@/utils/toolOutputGrouping';
import {
  drawsNoTranscriptRow,
  isLiveTranscriptItem,
  isToolExecution,
} from '@/utils/transcriptLiveness';
import {
  buildTranscriptRenderUnits,
  collectAssociatedHooks,
} from '@/utils/transcriptRenderPlan';
import type {
  ScriptLane,
  TranscriptRenderContext,
  TranscriptRenderUnit,
} from '@/utils/types';
import { findPassedScriptTaskIds } from '@/utils/uiProjection';

type LaneContext = Pick<
  TranscriptRenderContext,
  'view' | 'toolOutputMode' | 'hookRowsShown'
>;

/**
 * The Script step a call is drawn in: the key that identifies the step, and
 * its title (see getScriptStepTitle).
 */
interface DrawnScriptStep {
  key: string;
  title: string;
}

/**
 * Reads the Script step of each call in one pass over a transcript:
 * undefined for a call in no step, and for one whose step's title would
 * take no cell. Two calls are in one step when one Script made both at one
 * step offset, so a run of a step's calls reads the step's title once, where
 * the run starts.
 */
function readScriptSteps(): (
  call: ToolExecution
) => DrawnScriptStep | undefined {
  let key: string | undefined;
  let step: DrawnScriptStep | undefined;
  return (call) => {
    const script = call.scriptExecution;
    if (script?.site === undefined || !script.step) {
      key = undefined;
      return undefined;
    }
    const callKey = `${script.outerToolUseId}:${script.step.offset}`;
    if (callKey !== key) {
      key = callKey;
      const title = getScriptStepTitle(script.step);
      step = title === undefined ? undefined : { key, title };
    }
    return step;
  };
}

/**
 * Whether a display draws Script lanes: wherever the chat draws each call's
 * own rows. Compact and Expanded both do, so a change between them moves no
 * printed row.
 */
function drawsScriptLanes({ view, toolOutputMode }: LaneContext): boolean {
  return (
    view.kind === 'chat' &&
    toolOutputMode !== ToolOutputDisplay.Concise &&
    toolOutputMode !== ToolOutputDisplay.Minimal
  );
}

/**
 * The Script Tasks a display seals at their calls: those whose launch row
 * `printed` holds, and those the conversation has passed (see
 * `findPassedScriptTaskIds`), which the commit plan may seal in this frame.
 * The printed launch row is the record of a seal: the row that passed a Task
 * can leave the list, as a withdrawn reply does, and scrollback keeps the
 * launch row. A passed Task is not sealed while a hook of its start
 * executes: its launch row would print that hook's row, which scrollback
 * cannot repaint, so the Task stays live at its call until the hook ends.
 * None where a call does not draw as a card of its own, so Concise and
 * Minimal hold a Task at its call.
 */
export function findSealedScriptTaskIds(
  items: readonly (HistoryMessage | ToolExecution)[],
  context: LaneContext,
  printed: readonly TranscriptRenderUnit[] | undefined
): ReadonlySet<string> {
  if (!drawsScriptLanes(context)) return new Set();
  const sealed = new Set(findPassedScriptTaskIds(items));
  // Only a Task that still runs draws differently for having been passed, so
  // the hooks are read only while one does.
  if (items.some((item) => sealed.has(item.id) && isLiveTranscriptItem(item))) {
    for (const [id, { before }] of collectAssociatedHooks(items).byToolId) {
      if (
        before.some((hook) => hook.hookStatus === HookExecutionStatus.Executing)
      ) {
        sealed.delete(id);
      }
    }
  }
  for (const unit of printed ?? []) {
    if (unit.kind === 'task-launch') sealed.add(unit.task.id);
  }
  return sealed;
}

/**
 * Whether a unit that draws for hooks alone draws a row, as its renderer
 * decides: a hook's row, the hook rows of a call the transcript draws no row
 * for, or hook rows that print after their call's rows did. Undefined for a
 * unit with rows of its own.
 */
function drawsHookRowsAlone(
  unit: TranscriptRenderUnit,
  hookRowsShown: boolean | undefined
): boolean | undefined {
  if (unit.kind === 'associated-hooks') {
    return drawsHookSummary(unit.associatedHooks, hookRowsShown);
  }
  if (unit.kind !== 'item') return undefined;
  const { item } = unit;
  if (!isToolExecution(item)) {
    return item.messageType === MessageType.HookExecution
      ? drawsHookMessage(item, hookRowsShown)
      : undefined;
  }
  return drawsNoTranscriptRow(item.toolName)
    ? drawsRowlessCall(item, unit.associatedHooks, hookRowsShown)
    : undefined;
}

/**
 * The step a group of calls draws in: the one step all its calls are in,
 * and none where they are in more than one, so the group keeps the rows it
 * ran with. A group that draws the hook row of a call that printed before
 * it is in none either: a hook row stands beside a bar only with the call
 * that fired it.
 */
function readGroupStep(
  { tools, associatedHooks }: CollapsedToolGroup,
  stepOf: (call: ToolExecution) => DrawnScriptStep | undefined,
  hookRowsShown: boolean | undefined
): DrawnScriptStep | undefined {
  const step = stepOf(tools[0]);
  if (!step || tools.some((tool) => stepOf(tool)?.key !== step.key)) {
    return undefined;
  }
  const hooks = [
    ...(associatedHooks?.before ?? []),
    ...(associatedHooks?.after ?? []),
  ];
  if (!drawsHookSummary(hooks, hookRowsShown)) return step;
  const calls = new Set<string | undefined>(tools.map((tool) => tool.id));
  const lateHooks = hooks.filter((hook) => !calls.has(hook.hookToolCallId));
  return drawsHookSummary(lateHooks, hookRowsShown) ? undefined : step;
}

/**
 * The units as a display that draws lanes draws them, each call's unit
 * marked with its place on a Script lane. `units` come in the order the
 * display draws them and whole, since a lane makes a unit's rows depend on
 * the unit above it: the scrollback's printed units, or a plan drawn from
 * its first row to its last. A unit's place is read from the call or
 * message above it and nothing earlier: a title where a run of a step
 * starts, and `continue` on the rest of the run. A unit that draws for
 * hooks alone is on no lane, as a message is: where its rows draw they end
 * the run above, so no bar resumes under a row off the lane, and where it
 * draws none, as with hook rows hidden, the run goes on. A sealed Task's
 * launch row is on its call's lane.
 */
export function assignScriptLanes(
  units: TranscriptRenderUnit[],
  context: LaneContext
): TranscriptRenderUnit[] {
  if (!drawsScriptLanes(context)) return units;
  const stepOf = readScriptSteps();
  let above: string | undefined;
  return units.map((unit) => {
    const hookRowsDraw = drawsHookRowsAlone(unit, context.hookRowsShown);
    if (hookRowsDraw !== undefined) {
      if (hookRowsDraw) above = undefined;
      return unit;
    }
    let step: DrawnScriptStep | undefined;
    if (unit.kind === 'collapsed-group') {
      step = readGroupStep(unit.group, stepOf, context.hookRowsShown);
    } else if (unit.kind === 'item' && isToolExecution(unit.item)) {
      step = stepOf(unit.item);
    } else if (unit.kind === 'task-launch') {
      step = stepOf(unit.task);
    }
    const lane: ScriptLane | undefined =
      step &&
      (step.key === above
        ? { place: 'continue' }
        : { place: 'title', text: step.title });
    above = step?.key;
    // The signature takes the unit's place and never the title's text, which
    // the model wrote: the unit's id already names its first call, and so
    // its step.
    return lane
      ? { ...unit, lane, signature: `${unit.signature}|lane:${lane.place}` }
      : unit;
  });
}

/**
 * The units of `items` for a display that draws the whole plan in the plan's
 * order, each call on its Script lane.
 */
export function buildLanedTranscriptUnits(
  items: Array<HistoryMessage | ToolExecution>,
  context: TranscriptRenderContext
): TranscriptRenderUnit[] {
  return assignScriptLanes(buildTranscriptRenderUnits(items, context), context);
}
