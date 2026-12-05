import {
  applyPatchCliTool,
  createCliTool,
  editCliTool,
  executeCliTool,
  HUMAN_INPUT_TOOL_LLM_IDS,
} from '@factory/droid-core/tools/definitions';
import { logWarn } from '@factory/logging';
import { isReadOnlyShellSearchCommand } from '@factory/utils/shell';

import {
  areSearchToolsRolledIntoExecute,
  getExecuteShellSearchDialect,
} from '@/services/ExecRuntimeConfigService';
import { getTUIToolRegistry } from '@/tools/registry';

import type { FactoryTool } from '@factory/droid-core/tools/types';

type ToolUseItem = {
  id: string;
  name: string;
  input: Record<string, unknown>;
};

type ToolUseSegment = {
  parallel: ToolUseItem[];
  sequential: ToolUseItem | null;
};

const APPROVAL_PROPOSAL_TOOL_NAMES = new Set([
  'ExitSpecMode',
  'ProposeMission',
]);

// Map LLM tool name -> registry tool id
export function buildLlmidToIdMap(): Record<string, string> {
  const registry = getTUIToolRegistry();
  const mapping: Record<string, string> = {};
  try {
    const tools = registry.getAllTools();

    for (const tool of tools) {
      const llmId = tool.llmId || tool.id;
      mapping[llmId] = tool.id;
    }
  } catch (error) {
    logWarn('[Tool] Failed to build llmId to id mapping', {
      error,
    });
  }
  return mapping;
}

// File-modifying tools (IDs)
export const FILE_MOD_TOOL_IDS = new Set<string>([
  createCliTool.id,
  editCliTool.id,
  applyPatchCliTool.id,
]);

// Execute runs as an ordered barrier because shell commands can have side
// effects. A fully recognized read-only search has none, so with search tools
// rolled into Execute it may overlap like the Grep/Glob/LS calls it replaces.
// Uses the same classifier and dialect as confirmation's read-only exemption.
function isSequentialForExecution(toolId: string, toolUse: ToolUseItem) {
  if (FILE_MOD_TOOL_IDS.has(toolId)) return true;
  if (toolId !== executeCliTool.id) return false;
  return !(
    areSearchToolsRolledIntoExecute() &&
    isReadOnlyShellSearchCommand(
      toolUse.input.command,
      getExecuteShellSearchDialect()
    )
  );
}

function segmentToolUses(
  toolUses: ToolUseItem[],
  isSequential: (toolId: string, toolUse: ToolUseItem) => boolean
) {
  const llmToId = buildLlmidToIdMap();
  const segments: ToolUseSegment[] = [];

  let currentParallel: ToolUseItem[] = [];
  for (const tu of toolUses) {
    const toolId = llmToId[tu.name] || tu.name;
    if (isSequential(toolId, tu)) {
      segments.push({ parallel: currentParallel, sequential: tu });
      currentParallel = [];
    } else {
      currentParallel.push(tu);
    }
  }
  if (currentParallel.length > 0) {
    segments.push({ parallel: currentParallel, sequential: null });
  }
  return segments;
}

// Compute segments of parallel vs sequential permission handling.
export function segmentToolUsesByConcurrency(toolUses: ToolUseItem[]) {
  return segmentToolUses(toolUses, (toolId) => FILE_MOD_TOOL_IDS.has(toolId));
}

// Callers must pass the hook-rewritten input that will actually run.
export function segmentToolUsesForExecution(toolUses: ToolUseItem[]) {
  return segmentToolUses(toolUses, isSequentialForExecution);
}

// Nested file mutations run one at a time, as direct ones do: Edit, Create
// and ApplyPatch read, change and rewrite whole files, so two in flight on
// one file both report success while the later write drops the earlier one.
// The tail is per session, as direct calls serialize per turn, so sessions
// hosted by one daemon do not wait on each other's edits. Direct and Script
// file edits share the tail, so neither can race the other on one file, even
// across a switch of tool execution mode. A direct edit holds the tail only
// while it runs: its prompt came before. A nested write holds it from when it
// starts, its start-time prompt included, so that prompt previews every
// earlier edit; the cost is that any edit queued behind it waits on the user.
const fileMutationTails = new Map<string, Promise<unknown>>();

function serializeFileMutation<T>(
  sessionId: string,
  run: () => Promise<T>
): Promise<T> {
  const previous = fileMutationTails.get(sessionId) ?? Promise.resolve();
  const next = previous.then(run, run);
  const tail: Promise<unknown> = next
    .catch(() => undefined)
    .finally(() => {
      if (fileMutationTails.get(sessionId) === tail) {
        fileMutationTails.delete(sessionId);
      }
    });
  fileMutationTails.set(sessionId, tail);
  return next;
}

/** Runs `run` behind the session's file edits when `tool` edits files. */
export function serializeIfFileMutation<T>(
  sessionId: string,
  tool: FactoryTool,
  run: () => Promise<T>
): Promise<T> {
  return FILE_MOD_TOOL_IDS.has(tool.id)
    ? serializeFileMutation(sessionId, run)
    : run();
}

function filterSegments(
  segments: ToolUseSegment[],
  keep: (toolUse: ToolUseItem) => boolean
): ToolUseSegment[] {
  return segments
    .map((segment) => ({
      parallel: segment.parallel.filter(keep),
      sequential:
        segment.sequential && keep(segment.sequential)
          ? segment.sequential
          : null,
    }))
    .filter(
      (segment) => segment.parallel.length > 0 || segment.sequential !== null
    );
}

function toolUsesInSegment(segment: ToolUseSegment): ToolUseItem[] {
  return segment.sequential
    ? [...segment.parallel, segment.sequential]
    : segment.parallel;
}

function toSequentialSegments(toolUses: ToolUseItem[]): ToolUseSegment[] {
  return toolUses.map((toolUse) => ({ parallel: [], sequential: toolUse }));
}

export function orderSegmentsForProposalPhases(
  segments: ToolUseSegment[],
  isGated: (toolUse: ToolUseItem) => boolean
): ToolUseSegment[] {
  const isProposal = (toolUse: ToolUseItem) =>
    APPROVAL_PROPOSAL_TOOL_NAMES.has(toolUse.name);
  const proposals = segments.flatMap(toolUsesInSegment).filter(isProposal);

  if (proposals.length === 0) {
    return segments;
  }

  const filterNonProposalSegments = (gated: boolean) =>
    filterSegments(
      segments,
      (toolUse) => !isProposal(toolUse) && isGated(toolUse) === gated
    );

  return [
    ...filterNonProposalSegments(false),
    ...toSequentialSegments(proposals),
    ...filterNonProposalSegments(true),
  ];
}

/**
 * Human-input tools run before the other calls in their batch, one at a
 * time. Their form takes over the input area, so nothing else may run while
 * the user answers: a running sibling would add rows and permission prompts
 * around the question, and ESC on the question must stop siblings before
 * they act. Apply this before `orderSegmentsForProposalPhases`, which keeps
 * ungated calls first, so the answer still comes ahead of an approval.
 */
export function runHumanInputFirst(
  segments: ToolUseSegment[]
): ToolUseSegment[] {
  const isHumanInput = (toolUse: ToolUseItem) =>
    HUMAN_INPUT_TOOL_LLM_IDS.has(toolUse.name);
  const humanInput = segments.flatMap(toolUsesInSegment).filter(isHumanInput);

  if (humanInput.length === 0) {
    return segments;
  }

  return [
    ...toSequentialSegments(humanInput),
    ...filterSegments(segments, (toolUse) => !isHumanInput(toolUse)),
  ];
}
