import { TOOL_LLM_ID_READ } from '@factory/droid-sdk-core/protocol/tools';

import { formatList } from '../format';
import { PROVIDER_NAME_LIST_MAX } from './constants';
import { ToolSummaryKey } from './enums';
import { isConnectorOrMcpToolName } from './parseMcpToolName';
import {
  getDistinctToolProviders,
  isExplorationToolCall,
} from './reduceToolCallSummaryGroups';

import type {
  ExecuteLoopSummary,
  ExplorationGroupingOptions,
  GroupableToolCall,
  SubagentTypeCount,
  ToolCallSummaryGroup,
  ToolProvider,
  ToolSummaryDescriptor,
  ToolSummaryGroupInput,
  ToolSummaryLabel,
  ToolSummaryPhrase,
  ToolSummaryPhrases,
  ToolSummaryTranslate,
} from './types';

const SKILL_TOOL_NAME = 'Skill';

function describeProviders(
  providers: ToolProvider[],
  callCount: number,
  isActive: boolean,
  extras: ToolSummaryPhrase[]
): ToolSummaryDescriptor {
  return {
    action: {
      key: isActive
        ? ToolSummaryKey.PerformingActionsIn
        : ToolSummaryKey.PerformedActionsIn,
      count: callCount,
    },
    lead: { providers },
    extras,
    actionLeadsList: false,
  };
}

/** The explored counts, lead first. */
type ExplorationCounts = readonly [ToolSummaryPhrase, ...ToolSummaryPhrase[]];

function describeExploration(
  [lead, ...otherCounts]: ExplorationCounts,
  isActive: boolean,
  extras: ToolSummaryPhrase[]
): ToolSummaryDescriptor {
  return {
    action: {
      key: isActive ? ToolSummaryKey.Exploring : ToolSummaryKey.Explored,
    },
    lead,
    extras: [...otherCounts, ...extras],
    actionLeadsList: true,
  };
}

function countExplorationCalls(
  explorationCount: number,
  isFileRun: boolean
): ExplorationCounts {
  return [
    {
      key: isFileRun ? ToolSummaryKey.Files : ToolSummaryKey.Searches,
      count: explorationCount,
    },
  ];
}

/** "2 files" for the Reads and "1 search" for the rest, files first. */
function countFilesAndSearches(
  explorationCalls: readonly GroupableToolCall[]
): ExplorationCounts {
  const fileCount = explorationCalls.filter(
    (toolCall) => toolCall.name === TOOL_LLM_ID_READ
  ).length;
  const searchCount = explorationCalls.length - fileCount;
  const files = { key: ToolSummaryKey.Files, count: fileCount };
  const searches = { key: ToolSummaryKey.Searches, count: searchCount };
  if (fileCount === 0) return [searches];
  return searchCount === 0 ? [files] : [files, searches];
}

function isReadOnlyRun(
  toolCalls: readonly GroupableToolCall[],
  options: ExplorationGroupingOptions
): boolean {
  return toolCalls.every(
    (toolCall) =>
      !isExplorationToolCall(toolCall, options) ||
      toolCall.name === TOOL_LLM_ID_READ
  );
}

/**
 * "Explored 4 files" for a run of Reads, "Explored 4 searches" otherwise.
 * Only the desktop/web transcript labels these runs, and it groups web
 * fetches with searches.
 */
export function describeExplorationRun(
  toolCalls: readonly GroupableToolCall[],
  isActive: boolean
): ToolSummaryDescriptor {
  const options: ExplorationGroupingOptions = { groupWebFetches: true };
  const explorationCount = toolCalls.filter((toolCall) =>
    isExplorationToolCall(toolCall, options)
  ).length;
  return describeExploration(
    countExplorationCalls(explorationCount, isReadOnlyRun(toolCalls, options)),
    isActive,
    []
  );
}

/** "Performed 3 actions in Linear and Slack" for a run of connector calls. */
export function describeProviderRun(
  providers: ToolProvider[],
  callCount: number,
  isActive: boolean
): ToolSummaryDescriptor {
  return describeProviders(providers, callCount, isActive, []);
}

/**
 * Describes the header of an exploration, skill or connector group (with any
 * thinking collapsed into it) as keys and counts. Returns null when the group
 * holds none of those calls.
 */
export function describeToolSummaryGroup({
  toolCalls,
  thinkingCount,
  isActive,
  groupWebFetches,
  countReadsAsFiles = false,
}: ToolSummaryGroupInput): ToolSummaryDescriptor | null {
  const explorationOptions: ExplorationGroupingOptions = { groupWebFetches };
  const explorationCalls = toolCalls.filter((toolCall) =>
    isExplorationToolCall(toolCall, explorationOptions)
  );
  const explorationCount = explorationCalls.length;
  const skillCount = toolCalls.filter(
    (toolCall) => toolCall.name === SKILL_TOOL_NAME
  ).length;
  const connectorCount = toolCalls.filter((toolCall) =>
    isConnectorOrMcpToolName(toolCall.name)
  ).length;
  if (explorationCount === 0 && skillCount === 0 && connectorCount === 0) {
    return null;
  }

  const thoughtPhrase: ToolSummaryPhrase = isActive
    ? { key: ToolSummaryKey.ExtraThinking }
    : { key: ToolSummaryKey.ExtraThought, count: thinkingCount };
  const skillPhrase: ToolSummaryPhrase = {
    key: isActive
      ? ToolSummaryKey.ExtraLoadingSkills
      : ToolSummaryKey.ExtraLoadedSkills,
    count: skillCount,
  };

  // Connector calls lead the label as actions in their provider; the native
  // calls beside them are listed after it, so a stray search keeps the
  // provider's name and logo on the group.
  if (connectorCount > 0) {
    const providers = getDistinctToolProviders(toolCalls);
    const extras: ToolSummaryPhrase[] = [];
    if (explorationCount > 0) {
      extras.push(
        ...(countReadsAsFiles
          ? countFilesAndSearches(explorationCalls)
          : countExplorationCalls(explorationCount, false))
      );
    }
    if (skillCount > 0) extras.push(skillPhrase);
    if (thinkingCount > 0) extras.push(thoughtPhrase);

    if (providers.length === 0) {
      return {
        action: {
          key: isActive ? ToolSummaryKey.Performing : ToolSummaryKey.Performed,
        },
        lead: { key: ToolSummaryKey.Actions, count: connectorCount },
        extras,
        actionLeadsList: false,
      };
    }
    return describeProviders(providers, connectorCount, isActive, extras);
  }

  const extras: ToolSummaryPhrase[] = [];
  if (explorationCount > 0 && skillCount > 0) extras.push(skillPhrase);
  if (thinkingCount > 0) extras.push(thoughtPhrase);

  if (explorationCount === 0) {
    return {
      action: {
        key: isActive ? ToolSummaryKey.Loading : ToolSummaryKey.Loaded,
      },
      lead: { key: ToolSummaryKey.Skills, count: skillCount },
      extras,
      actionLeadsList: true,
    };
  }

  // Unless Reads count as files, only a run of Reads without thoughts counts
  // files; anything else counts searches.
  return describeExploration(
    countReadsAsFiles
      ? countFilesAndSearches(explorationCalls)
      : countExplorationCalls(
          explorationCount,
          thinkingCount === 0 && isReadOnlyRun(toolCalls, explorationOptions)
        ),
    isActive,
    extras
  );
}

function translatePhrase(
  phrase: ToolSummaryPhrase,
  translate: ToolSummaryTranslate
): string {
  return phrase.count === undefined
    ? translate(phrase.key)
    : translate(phrase.key, { count: phrase.count });
}

/** Names up to two providers ("Linear and Slack") and counts beyond that. */
function formatToolProviderList(
  providers: readonly ToolProvider[],
  translate: ToolSummaryTranslate,
  locale: string
): string {
  return providers.length > PROVIDER_NAME_LIST_MAX
    ? translate(ToolSummaryKey.Apps, { count: providers.length })
    : formatList(
        providers.map((provider) => provider.displayName),
        locale
      );
}

/**
 * Translates a descriptor's parts on their own, for a surface that lists
 * them among clauses of its own instead of drawing one header.
 */
export function renderToolSummaryPhrases(
  descriptor: ToolSummaryDescriptor,
  translate: ToolSummaryTranslate,
  locale: string
): ToolSummaryPhrases {
  return {
    action: translatePhrase(descriptor.action, translate),
    lead:
      'providers' in descriptor.lead
        ? formatToolProviderList(descriptor.lead.providers, translate, locale)
        : translatePhrase(descriptor.lead, translate),
    extras: descriptor.extras.map((phrase) =>
      translatePhrase(phrase, translate)
    ),
  };
}

/**
 * Renders a descriptor with the surface's translations. List separators come
 * from the locale (`, ` or ` and ` in English, `、` in Japanese), so the
 * details after a leading action are read from the formatted string instead
 * of sliced at an assumed offset.
 */
export function renderToolSummaryLabel(
  descriptor: ToolSummaryDescriptor,
  translate: ToolSummaryTranslate,
  locale: string
): ToolSummaryLabel {
  const { action, lead, extras } = renderToolSummaryPhrases(
    descriptor,
    translate,
    locale
  );

  if (!descriptor.actionLeadsList) {
    const details = formatList([lead, ...extras], locale);
    return { action, details, label: `${action} ${details}` };
  }

  const leadLabel = `${action} ${lead}`;
  const label = formatList([leadLabel, ...extras], locale);
  if (!label.startsWith(leadLabel)) {
    return { action: label, details: '', label };
  }
  return {
    action,
    details: `${lead}${label.slice(leadLabel.length)}`,
    label,
  };
}

/** One loop iteration's summaries and how many times the loop ran. */
export function describeExecuteLoop<TCall extends GroupableToolCall>(
  group: Extract<ToolCallSummaryGroup<TCall>, { type: 'execute-group' }>
): ExecuteLoopSummary {
  return {
    summaries: group.summaries,
    times: Math.ceil(group.toolCalls.length / group.summaries.length),
  };
}

/** Counts subagents per type in first-seen order, e.g. 3 explorers then 2 workers. */
export function countSubagentTypes(
  subagentTypes: readonly string[]
): SubagentTypeCount[] {
  const counts = new Map<string, number>();
  for (const type of subagentTypes) {
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  return [...counts].map(([type, count]) => ({ type, count }));
}
