import { describeToolHeaderActivity } from '@/components/toolHeaderState';
import { AskUserTool } from '@/components/tools/implementations/AskUserTool';
import { ConnectAppTool } from '@/components/tools/implementations/ConnectAppTool';
import { createConnectorAppTool } from '@/components/tools/implementations/ConnectorAppTool';
import { ConnectorsTool } from '@/components/tools/implementations/ConnectorsTool';
import { DefaultTool } from '@/components/tools/implementations/DefaultTool';
import { createEvaluationTools } from '@/components/tools/implementations/EvaluationTools';
import { ExecuteTool } from '@/components/tools/implementations/ExecuteTool';
import { ExitSpecModeTool } from '@/components/tools/implementations/ExitSpecModeTool';
import { FetchUrlTool } from '@/components/tools/implementations/FetchUrlTool';
import { GlobTool } from '@/components/tools/implementations/GlobTool';
import { GrepTool } from '@/components/tools/implementations/GrepTool';
import { IdeDiagnosticsTool } from '@/components/tools/implementations/IdeDiagnosticsTool';
import { LSTool } from '@/components/tools/implementations/LSTool';
import { createMissionAgentTools } from '@/components/tools/implementations/MissionAgentTools';
import { ProposeMissionTool } from '@/components/tools/implementations/ProposeMissionTool';
import { createReadSessionTool } from '@/components/tools/implementations/ReadSessionTool';
import { ReadTool } from '@/components/tools/implementations/ReadTool';
import { SkillTool } from '@/components/tools/implementations/SkillTool';
import { StartMissionRunTool } from '@/components/tools/implementations/StartMissionRunTool';
import { TaskOutputTool } from '@/components/tools/implementations/TaskOutputTool';
import { TaskStopTool } from '@/components/tools/implementations/TaskStopTool';
import { TaskTool } from '@/components/tools/implementations/TaskTool';
import { TodoWriteTool } from '@/components/tools/implementations/TodoWrite';
import { ToolSearchTool } from '@/components/tools/implementations/ToolSearchTool';
import { WebSearchTool } from '@/components/tools/implementations/WebSearchTool';
import { ToolHeaderRenderMode } from '@/components/tools/registry/enums';
import type {
  ToolCallFacts,
  ToolCallPresentation,
  ToolCallPresentationContext,
  ToolComponent,
} from '@/components/tools/registry/types';
import { getToolHeaderPartsWidth } from '@/components/tools/ToolHeader';
import { parseConnectorToolName } from '@/tools/executors/client/connectors/connector-name';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import { formatJsonResultAsList } from '@/utils/tool-result-helpers';

/**
 * Tool display name to renderer. A `Map`, not an object literal: a tool named
 * `constructor`, `toString`, or `__proto__` is a legal MCP and IDE tool name
 * once the catalog sanitizes it, and on an object literal those lookups
 * return `Object.prototype` members rather than a renderer.
 */
const toolRegistry = new Map<string, ToolComponent>([
  ['Read', ReadTool],
  ['LS', LSTool],
  // Execute streams `summary` before `command`, and ExitSpecMode `plan`
  // before `title`; AskUser's header comes from its parts. Don't show their
  // raw input as the label. Set here because a renderer object holding a
  // non-function field fails factory/constants-file-organization.
  ['Execute', { ...ExecuteTool, suppressDefaultHeaderLabel: true }],
  ['Grep', GrepTool],
  ['Glob', GlobTool],
  ['ExitSpecMode', { ...ExitSpecModeTool, suppressDefaultHeaderLabel: true }],
  ['ProposeMission', ProposeMissionTool],
  ['StartMissionRun', StartMissionRunTool],
  ['getIdeDiagnostics', IdeDiagnosticsTool],
  ['TodoWrite', TodoWriteTool],
  ['WebSearch', WebSearchTool],
  ['FetchUrl', FetchUrlTool],
  ['ReadSession', createReadSessionTool()],
  ['Task', TaskTool],
  ['Skill', SkillTool],
  ['AskUser', { ...AskUserTool, suppressDefaultHeaderLabel: true }],
  ['TaskOutput', TaskOutputTool],
  ['TaskStop', TaskStopTool],
  ['ToolSearch', ToolSearchTool],
  ['ConnectorSearch', ConnectorsTool],
  ['ConnectApp', ConnectAppTool],
  ...createEvaluationTools(),
  ...Object.entries(createMissionAgentTools()),
]);

// Their detailed views draw the result as plain text, never as Markdown.
const toolsDrawingResultAsWritten = new Set([
  'Read',
  'LS',
  'Execute',
  'Grep',
  'Glob',
  'WebSearch',
  'FetchUrl',
]);

/**
 * Whether `toolName`'s detailed view draws its result as written, so a copy
 * of it keeps every character, bullets, bars and rules included.
 */
export function drawsToolResultAsWritten(toolName: string): boolean {
  return toolsDrawingResultAsWritten.has(toolName);
}

export function getToolComponent(toolName: string): ToolComponent {
  const registered = toolRegistry.get(toolName);
  if (registered) {
    return registered;
  }

  // Connected apps' tools are named by their catalog ("app__capability") rather
  // than registered ahead of time, so their renderer is built per call. MCP
  // names ("server___tool") are rejected by this parser and keep the default
  // rendering.
  if (parseConnectorToolName(toolName)) {
    return createConnectorAppTool(toolName);
  }

  return DefaultTool;
}

/**
 * A call's header, from its tool's renderer: name or badge, label or parts
 * fitted to the row, overflow hint, state and whether the name shimmers,
 * sanitized for the terminal. It changes nothing, but it is not pure: the
 * Task and TaskStop renderers look up a resumed or stopped task's original
 * launch in the task stores.
 */
export function describeToolCall(
  call: ToolCallFacts,
  context: ToolCallPresentationContext
): ToolCallPresentation {
  const component = getToolComponent(call.toolName);
  const label =
    component.getHeaderLabel(call.input) ||
    (component.suppressDefaultHeaderLabel === true
      ? ''
      : DefaultTool.getHeaderLabel(call.input));
  const badge = component.getHeaderBadge?.(call.input);
  const sanitizedBadge = badge
    ? { ...badge, text: sanitizeTerminalDisplayText(badge.text) }
    : undefined;
  const parts = component
    .getHeaderParts?.(
      call.input,
      context.inputOnly
        ? context.headerWidth
        : getToolHeaderPartsWidth(
            context.headerWidth,
            call.toolName,
            sanitizedBadge
          ),
      context.renderMode,
      call.displayResult,
      call.isError
    )
    .map((part) => ({ ...part, text: sanitizeTerminalDisplayText(part.text) }));
  const overflowText =
    context.renderMode !== ToolHeaderRenderMode.Detailed && call.displayResult
      ? component.getHeaderSuffix?.(
          call.displayResult,
          call.isError,
          context.viewLevel
        )
      : undefined;

  return {
    toolName: call.toolName,
    badge: sanitizedBadge,
    label: sanitizeTerminalDisplayText(label),
    parts,
    overflowText:
      overflowText === undefined
        ? undefined
        : sanitizeTerminalDisplayText(overflowText),
    ...describeToolHeaderActivity({
      toolName: call.toolName,
      toolInput: call.input,
      status: call.status,
      executionPhase: call.executionPhase,
      result: call.result,
      isError: call.isError,
      isAwaitingPermission: context.isAwaitingPermission,
      renderRegion: context.renderRegion,
    }),
  };
}

/**
 * Whether `toolName`'s detailed view lays `result` out as the default
 * renderer's bullet list of a JSON object or array: drawn as written, its
 * rows beside the `↳` rather than under it.
 */
export function drawsToolResultAsJsonList(
  toolName: string,
  result: string
): boolean {
  return (
    getToolComponent(toolName).renderDetailedView ===
      DefaultTool.renderDetailedView &&
    formatJsonResultAsList(result) !== undefined
  );
}

// eslint-disable-next-line no-barrel-files/no-barrel-files
export { DefaultTool };
