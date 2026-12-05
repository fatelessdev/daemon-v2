/**
 * Leaf keys of the tool summary translations. Every surface keeps these
 * leaves under its own `toolSummary` block so the wording stays aligned.
 */
export enum ToolSummaryKey {
  Exploring = 'exploring',
  Explored = 'explored',
  Files = 'files',
  Searches = 'searches',
  Loading = 'loading',
  Loaded = 'loaded',
  Skills = 'skills',
  Performing = 'performing',
  Performed = 'performed',
  Actions = 'actions',
  PerformingActionsIn = 'performingActionsIn',
  PerformedActionsIn = 'performedActionsIn',
  Apps = 'apps',
  Times = 'times',
  ExtraLoadingSkills = 'extra.loadingSkills',
  ExtraLoadedSkills = 'extra.loadedSkills',
  ExtraThinking = 'extra.thinking',
  ExtraThought = 'extra.thought',
}

/** Action tools whose back-to-back calls, of any tool in the family, fold into one counted row. */
export enum ToolFamily {
  DecisionModel = 'decisionModel',
  EvalDatasets = 'evalDatasets',
  Loops = 'loops',
  ReadinessReports = 'readinessReports',
  Tasks = 'tasks',
}

/** How a call stands, in the order a step's counts list it. Cancellation is not failure. */
export enum ToolCallState {
  Failed = 'failed',
  Interrupted = 'interrupted',
  Running = 'running',
  Waiting = 'waiting',
  Done = 'done',
}

/**
 * Who reads a saved host stop text: the terminal's rows, groups and headers,
 * the desktop and web app's cards, or a row on either that draws a call on
 * one line with no body (the Workstream Control fold, a collapsed group's
 * entry, the desktop's compact row).
 */
export enum ToolCallReader {
  Terminal = 'terminal',
  Desktop = 'desktop',
  CompactRow = 'compact-row',
}
