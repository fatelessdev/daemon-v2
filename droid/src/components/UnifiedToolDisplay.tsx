import { Box } from 'ink';

import { TOOL_RESULT_PENDING_MARKER } from '@factory/common/sessionV2';
import {
  ToolExecutionLifecyclePhase,
  type ToolStreamingUpdate,
} from '@factory/droid-sdk-core/protocol/droid';
import { TOOL_LLM_ID_EXECUTE } from '@factory/droid-sdk-core/protocol/tools';
import { couldBecomeShellSearchCommand } from '@factory/utils/shell';

import { CollapsedToolGroupComponent } from '@/components/CollapsedToolGroup';
import { FileChangeToolDisplay } from '@/components/tools/file-change/FileChangeToolDisplay';
import type { FileChangeDisplayInput } from '@/components/tools/file-change/types';
import { getFileChangePresentation } from '@/components/tools/file-change/utils';
import { renderToolResultText } from '@/components/tools/implementations/DefaultTool';
import { getToolComponent, DefaultTool } from '@/components/tools/registry';
import { ToolHeaderRenderMode } from '@/components/tools/registry/enums';
import { ProposalDisplay } from '@/components/tools/special/ProposalDisplay';
import {
  ToolDisplayGroup,
  ToolDisplayShell,
} from '@/components/tools/ToolDisplayShell';
import { ToolCallStatus } from '@/hooks/enums';
import { ProfiledRegion } from '@/profiling/ProfiledRegion';
import {
  areSearchToolsRolledIntoExecute,
  getExecuteShellSearchDialect,
} from '@/services/ExecRuntimeConfigService';
import { parseConnectorToolName } from '@/tools/executors/client/connectors/connector-name';
import type {
  AssociatedHooksByPlacement,
  CollapsedToolGroup,
  ToolExecution,
} from '@/types/types';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import { formatJsonResultAsMarkdown } from '@/utils/tool-result-helpers';

interface UnifiedToolDisplayProps {
  toolUseId?: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  status: ToolCallStatus;
  result?: string;
  isError?: boolean;
  executionPhase?: ToolExecutionLifecyclePhase;
  _startTime?: number;
  _endTime?: number;
  // Optional width (columns) available for rendering tool content
  contentWidth?: number;
  progressUpdates?: ToolStreamingUpdate[];
  isDetailedView?: boolean;
  suppressProposalBody?: boolean;
  associatedHooks?: AssociatedHooksByPlacement;
  isAwaitingPermission?: boolean;
  hideHeader?: boolean;
  renderRegion?: 'static' | 'dynamic';
  /** Pre-approval preview: tool components render proposal-tense status copy */
  isApprovalPreview?: boolean;
  approvalFiles?: FileChangeDisplayInput['approvalFiles'];
}

export function UnifiedToolDisplay({
  toolUseId,
  toolName,
  toolInput,
  status,
  result,
  isError = false,
  executionPhase,
  _startTime,
  _endTime,
  contentWidth,
  progressUpdates,
  isDetailedView = false,
  suppressProposalBody = false,
  associatedHooks,
  isAwaitingPermission = false,
  hideHeader = false,
  renderRegion,
  isApprovalPreview = false,
  approvalFiles,
}: UnifiedToolDisplayProps) {
  const searchDisplayEnabled =
    toolName === TOOL_LLM_ID_EXECUTE && areSearchToolsRolledIntoExecute();
  const couldBecomeShellSearch =
    searchDisplayEnabled &&
    toolName === TOOL_LLM_ID_EXECUTE &&
    couldBecomeShellSearchCommand(
      toolInput.command,
      getExecuteShellSearchDialect()
    );
  if (
    toolName === TOOL_LLM_ID_EXECUTE &&
    executionPhase === ToolExecutionLifecyclePhase.StreamingInput &&
    couldBecomeShellSearch
  ) {
    return null;
  }

  const fileChangeResult =
    result === TOOL_RESULT_PENDING_MARKER ? undefined : result;
  const fileChanges = getFileChangePresentation({
    toolName,
    input: toolInput,
    result: fileChangeResult,
    isError,
    approvalFiles,
  });
  if (fileChanges) {
    return (
      <FileChangeToolDisplay
        changes={fileChanges}
        toolName={toolName}
        status={status}
        result={fileChangeResult}
        executionPhase={executionPhase}
        contentWidth={contentWidth}
        isDetailedView={isDetailedView}
        isApprovalPreview={isApprovalPreview}
        isAwaitingPermission={isAwaitingPermission}
        hideHeader={hideHeader}
        renderRegion={renderRegion}
        associatedHooks={associatedHooks}
      />
    );
  }
  const baseToolComponent = getToolComponent(toolName);

  const sanitizeParameterValue = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return sanitizeTerminalDisplayText(value);
    }

    if (Array.isArray(value)) {
      return value.map(sanitizeParameterValue);
    }

    if (value && typeof value === 'object') {
      const sanitizedObject: Record<string, unknown> = {};

      Object.entries(value).forEach(([key, nestedValue]) => {
        sanitizedObject[key] = sanitizeParameterValue(nestedValue);
      });

      return sanitizedObject;
    }

    return value;
  };

  const sanitizeParameters = (
    parameters: Record<string, unknown> | undefined
  ): Record<string, unknown> | undefined => {
    if (!parameters) {
      return parameters;
    }

    const sanitizedParameters: Record<string, unknown> = {};

    Object.entries(parameters).forEach(([key, value]) => {
      sanitizedParameters[key] = sanitizeParameterValue(value);
    });

    return sanitizedParameters;
  };

  const sanitizeOptional = (value: string | undefined): string | undefined =>
    value === undefined ? undefined : sanitizeTerminalDisplayText(value);
  const sanitizeToolResultContent = (value: unknown): unknown => {
    if (typeof value !== 'string') {
      return sanitizeParameterValue(value);
    }

    const sanitizedText = sanitizeTerminalDisplayText(value);
    try {
      const parsed = JSON.parse(sanitizedText);
      if (parsed && typeof parsed === 'object') {
        return JSON.stringify(sanitizeParameterValue(parsed));
      }
    } catch {
      return sanitizedText;
    }

    return sanitizedText;
  };
  const sanitizedToolInput = sanitizeParameterValue(toolInput) as Record<
    string,
    unknown
  >;
  const sanitizedResult = sanitizeOptional(result);
  const sanitizedProgressUpdates = progressUpdates?.map((update) => ({
    ...update,
    text: sanitizeOptional(update.text),
    error: sanitizeOptional(update.error),
    details: sanitizeOptional(update.details),
    valueSnippet: sanitizeOptional(update.valueSnippet),
    fullOutput: sanitizeOptional(update.fullOutput),
    parameters: sanitizeParameters(update.parameters),
  }));

  const effectiveBaseResult =
    sanitizedResult !== undefined &&
    sanitizedResult !== TOOL_RESULT_PENDING_MARKER
      ? sanitizedResult
      : undefined;
  const isCompleted =
    status === ToolCallStatus.Completed || status === ToolCallStatus.Error;
  const hasFinalizedExecuteInput =
    executionPhase !== undefined &&
    executionPhase !== ToolExecutionLifecyclePhase.StreamingInput;
  const canResolveDisplayOverride =
    toolName !== TOOL_LLM_ID_EXECUTE || isCompleted || hasFinalizedExecuteInput;
  const displayOverrideProps = {
    toolUseId,
    input: sanitizedToolInput,
    result: effectiveBaseResult,
    isError,
    contentWidth,
    progressUpdates: sanitizedProgressUpdates,
    hideHeader,
  };
  const displayOverrides =
    canResolveDisplayOverride &&
    (toolName !== TOOL_LLM_ID_EXECUTE || searchDisplayEnabled)
      ? baseToolComponent.getDisplayOverrides?.(displayOverrideProps)
      : undefined;
  const displayOverride =
    !searchDisplayEnabled && toolName === TOOL_LLM_ID_EXECUTE
      ? undefined
      : baseToolComponent.getDisplayOverrides
        ? displayOverrides?.length === 1
          ? displayOverrides[0]
          : undefined
        : canResolveDisplayOverride
          ? baseToolComponent.getDisplayOverride?.(displayOverrideProps)
          : undefined;

  const sanitizedDisplayOverride = displayOverride
    ? {
        toolName: displayOverride.toolName,
        input: sanitizeParameterValue(displayOverride.input) as Record<
          string,
          unknown
        >,
        ...(displayOverride.result !== undefined
          ? {
              result: sanitizeToolResultContent(
                displayOverride.result
              ) as typeof displayOverride.result,
            }
          : {}),
        ...(displayOverride.isError !== undefined
          ? { isError: displayOverride.isError }
          : {}),
      }
    : undefined;

  // Multi-op search chains (e.g. `ls src && rg foo`) render as stacked
  // Grep/Glob/LS exploration rows. Like Codex's "Explored" group, the combined
  // command output can't be attributed to individual ops so it is omitted here;
  // single-op remaps keep their result preview via sanitizedDisplayOverride.
  // Rows render in both regions so a live chain does not switch from Execute
  // to exploration rows when it moves into Static. A chain awaiting approval
  // keeps the raw command so the user sees exactly what they are approving.
  const searchRowOverrides =
    hideHeader || isAwaitingPermission ? undefined : displayOverrides;
  if (searchRowOverrides && searchRowOverrides.length > 1 && !isError) {
    const searchTools: ToolExecution[] = searchRowOverrides.map(
      (op, index) => ({
        id: `${toolUseId ?? 'execute-search'}-${index}`,
        toolName: op.toolName,
        toolInput: op.input,
        status:
          status === ToolCallStatus.Pending ||
          status === ToolCallStatus.Executing
            ? status
            : ToolCallStatus.Completed,
        isError: false,
      })
    );
    const searchGroups = searchTools.reduce<CollapsedToolGroup[]>(
      (groups, searchTool) => {
        const previous = groups.at(-1);
        if (previous?.toolName === searchTool.toolName) {
          previous.tools.push(searchTool);
          return groups;
        }

        groups.push({
          kind: 'collapsed-tool-group',
          id: `tool-group-${searchTool.id}`,
          toolName: searchTool.toolName,
          tools: [searchTool],
        });
        return groups;
      },
      []
    );

    return (
      <ProfiledRegion id="ToolDisplay:ExecuteSearchGroup">
        <ToolDisplayGroup
          associatedHooks={associatedHooks}
          isDetailedView={isDetailedView}
          contentWidth={contentWidth}
        >
          <Box flexDirection="column">
            {isDetailedView
              ? searchTools.map((searchTool, index) => (
                  <Box key={searchTool.id} marginTop={index === 0 ? 0 : 1}>
                    <UnifiedToolDisplay
                      toolUseId={searchTool.id}
                      toolName={searchTool.toolName}
                      toolInput={searchTool.toolInput}
                      status={searchTool.status}
                      contentWidth={contentWidth}
                      isDetailedView
                    />
                  </Box>
                ))
              : searchGroups.map((group, index) => (
                  <Box key={group.id} marginTop={index === 0 ? 0 : 1}>
                    <CollapsedToolGroupComponent
                      group={group}
                      contentWidth={contentWidth}
                    />
                  </Box>
                ))}
          </Box>
        </ToolDisplayGroup>
      </ProfiledRegion>
    );
  }
  const displayToolName = sanitizedDisplayOverride?.toolName ?? toolName;
  // MCP ("server___tool") and by-name connector ("app__capability") calls
  // share the external-tool render treatments: JSON results as markdown and
  // deferred empty pending results.
  const isExternalCatalogTool =
    displayToolName.includes('___') ||
    parseConnectorToolName(displayToolName) !== null;
  const toolComponent = sanitizedDisplayOverride
    ? getToolComponent(displayToolName)
    : baseToolComponent;
  const displayToolInput =
    sanitizedDisplayOverride?.input ?? sanitizedToolInput;
  const displayResult = sanitizedDisplayOverride?.result ?? sanitizedResult;
  const effectiveIsError = sanitizedDisplayOverride?.isError ?? isError;
  const effectiveResult =
    displayResult !== undefined && displayResult !== TOOL_RESULT_PENDING_MARKER
      ? displayResult
      : undefined;
  const usesDefaultTextRenderer =
    isDetailedView && toolComponent.renderDetailedView
      ? toolComponent.renderDetailedView === DefaultTool.renderDetailedView
      : toolComponent.renderResult === DefaultTool.renderResult;
  // Formatted JSON is final display text for the default text renderer, which
  // would otherwise show the raw payload as prose. A component with its own
  // renderer (the collapsed connector row) sees the result as written.
  const formattedExternalJson =
    usesDefaultTextRenderer &&
    !isError &&
    isExternalCatalogTool &&
    typeof effectiveResult === 'string'
      ? formatJsonResultAsMarkdown(effectiveResult)
      : undefined;

  // Get the header label for this tool
  const headerLabel = toolComponent.getHeaderLabel(displayToolInput);

  // If we have toolInput but no headerLabel from specific tool, try default.
  // Execute streams `summary` before `command`, and ExitSpecMode streams
  // `plan` before `title`; don't show that transient input as the label.
  const shouldUseDefaultHeaderLabel =
    toolComponent.suppressDefaultHeaderLabel !== true &&
    displayToolName !== TOOL_LLM_ID_EXECUTE &&
    displayToolName !== 'AskUser' &&
    displayToolName !== 'ProposeWorkstream' &&
    displayToolName !== 'ExitSpecMode';
  const finalLabel =
    headerLabel ||
    (shouldUseDefaultHeaderLabel
      ? DefaultTool.getHeaderLabel(displayToolInput)
      : '');
  const sanitizedLabel = sanitizeTerminalDisplayText(finalLabel);

  const hasProgressUpdates = Boolean(
    sanitizedProgressUpdates && sanitizedProgressUpdates.length > 0
  );
  // Render the result section when there's actual content, progress updates,
  // or the tool is still executing (so the component can show "Pending...").
  // MCP/connector tools and ConnectorSearch render their own empty-result
  // text, so skip the empty result row during pending/executing to avoid
  // flashing "No output returned" before the call finishes.
  const defersEmptyPendingResult =
    isExternalCatalogTool || displayToolName === 'ConnectorSearch';
  const shouldRenderResult =
    effectiveResult !== undefined ||
    hasProgressUpdates ||
    (!defersEmptyPendingResult &&
      (status === ToolCallStatus.Pending ||
        status === ToolCallStatus.Executing));

  const headerRenderMode = isDetailedView
    ? ToolHeaderRenderMode.Detailed
    : isAwaitingPermission
      ? ToolHeaderRenderMode.Confirmation
      : ToolHeaderRenderMode.Standard;

  // Get header parts if available (for mixed styling support)
  const headerParts = toolComponent.getHeaderParts?.(
    displayToolInput,
    contentWidth,
    headerRenderMode
  );
  const sanitizedHeaderParts = headerParts?.map((part) => ({
    ...part,
    text: sanitizeTerminalDisplayText(part.text),
  }));

  // Compute overflow text for the header line (e.g. "...47 more, Ctrl+O to view")
  // Compute overflow text for compact view
  const overflowText =
    !isDetailedView && effectiveResult
      ? toolComponent.getHeaderSuffix?.(effectiveResult, effectiveIsError)
      : undefined;
  const sanitizedOverflowText = sanitizeOptional(overflowText);

  // Get custom badge if available (e.g. Task tool uses subagent type as badge)
  const badge = toolComponent.getHeaderBadge?.(displayToolInput);
  const sanitizedBadge = badge
    ? {
        ...badge,
        text: sanitizeTerminalDisplayText(badge.text),
      }
    : undefined;

  // Approval proposal bodies (spec plans, mission proposals) render only
  // outside the dynamic region. The Static pin owns the body (CLI-1441);
  // Dynamic shows the header/title row only, because a blocked proposal now
  // legitimately waits in Dynamic (CLI-1433 contiguous-prefix) and a tall body
  // there would trip Ink's full clear-and-repaint path, while rendering
  // nothing (#12179's full-unit suppression) hid the proposal entirely.
  const proposalVariant =
    displayToolName === 'ExitSpecMode'
      ? ('spec' as const)
      : displayToolName === 'ProposeMission'
        ? ('mission' as const)
        : undefined;
  const shouldRenderProposalDisplay =
    proposalVariant !== undefined &&
    !suppressProposalBody &&
    renderRegion !== 'dynamic';

  return (
    <ToolDisplayGroup
      associatedHooks={associatedHooks}
      isDetailedView={isDetailedView}
      contentWidth={contentWidth}
    >
      <ToolDisplayShell
        toolName={displayToolName}
        toolInput={displayToolInput}
        status={status}
        result={result}
        isError={effectiveIsError}
        executionPhase={executionPhase}
        isAwaitingPermission={isAwaitingPermission}
        renderRegion={renderRegion}
        hideHeader={hideHeader}
        headerLabel={sanitizedLabel}
        headerParts={sanitizedHeaderParts}
        overflowText={sanitizedOverflowText}
        badge={sanitizedBadge}
        contentWidth={contentWidth}
        preview={
          <>
            {shouldRenderProposalDisplay && (
              <ProposalDisplay
                variant={proposalVariant}
                toolInput={displayToolInput}
                contentWidth={contentWidth}
              />
            )}

            {/* Tool-specific parameter preview (shown immediately) - but not for ExitSpecMode */}
            {(!displayResult || displayResult === TOOL_RESULT_PENDING_MARKER) &&
              toolComponent.renderPreview && (
                <>
                  {toolComponent.renderPreview(
                    displayToolInput,
                    headerRenderMode
                  )}
                </>
              )}
          </>
        }
      >
        {shouldRenderResult &&
          (formattedExternalJson !== undefined
            ? renderToolResultText({
                text: formattedExternalJson,
                isError: effectiveIsError,
                contentWidth,
                mode: isDetailedView ? 'detailed' : 'preview',
              })
            : isDetailedView && toolComponent.renderDetailedView
              ? toolComponent.renderDetailedView({
                  toolUseId,
                  input: displayToolInput,
                  result: effectiveResult,
                  isError: effectiveIsError,
                  contentWidth,
                  progressUpdates: sanitizedProgressUpdates,
                  hideHeader,
                  isApprovalPreview,
                })
              : toolComponent.renderResult({
                  toolUseId,
                  input: displayToolInput,
                  result: effectiveResult,
                  isError: effectiveIsError,
                  contentWidth,
                  progressUpdates: sanitizedProgressUpdates,
                  hideHeader,
                  isApprovalPreview,
                }))}
      </ToolDisplayShell>
    </ToolDisplayGroup>
  );
}
