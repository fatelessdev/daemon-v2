import { Box, Text } from 'ink';

import { TOOL_RESULT_PENDING_MARKER } from '@factory/common/sessionV2';
import {
  ToolExecutionLifecyclePhase,
  type ToolStreamingUpdate,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MCP_TOOL_NAME_SEPARATOR,
  TOOL_LLM_ID_EXECUTE,
} from '@factory/droid-sdk-core/protocol/tools';
import { toolResultDisplayText } from '@factory/utils/messages';

import { COLORS } from '@/components/chat/themedColors';
import { CollapsedToolGroupComponent } from '@/components/CollapsedToolGroup';
import { CallStopKind, NeverRunRowKind } from '@/components/enums';
import { InlineImages } from '@/components/InlineImages';
import { getCallStop, isProposalToolName } from '@/components/toolHeaderState';
import { FileChangeToolDisplay } from '@/components/tools/file-change/FileChangeToolDisplay';
import type { FileChangeDisplayInput } from '@/components/tools/file-change/types';
import { getFileChangePresentation } from '@/components/tools/file-change/utils';
import {
  describeToolCall,
  getExecuteSearchOverrides,
  getToolComponent,
} from '@/components/tools/registry';
import { ToolHeaderRenderMode } from '@/components/tools/registry/enums';
import { ProposalDisplay } from '@/components/tools/special/ProposalDisplay';
import {
  getToolDisplayHeaderWidth,
  getToolDisplayResultWidth,
  ToolDisplayGroup,
  ToolDisplayShell,
} from '@/components/tools/ToolDisplayShell';
import { ToolCallStatus } from '@/hooks/enums';
import { ProfiledRegion } from '@/profiling/ProfiledRegion';
import {
  areSearchToolsRolledIntoExecute,
  isExecuteStreamingPossibleSearch,
} from '@/services/ExecRuntimeConfigService';
import { parseConnectorToolName } from '@/tools/executors/client/connectors/connector-name';
import type {
  AssociatedHooksByPlacement,
  CollapsedToolGroup,
  ImageAttachment,
  ToolExecution,
} from '@/types/types';
import { getInnerPolicyRejectionReason } from '@/utils/error-messages';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import {
  useTranscriptShellSearchDialect,
  useTranscriptViewLevel,
} from '@/utils/transcriptView';

/**
 * What a call's body draws of its answer. A Script policy's refusal shows
 * only its reason, as the call's one-line row does, under every tool.
 */
function bodyAnswer<Result>(
  result: Result,
  isError: boolean | undefined
): Result | string {
  return isError && typeof result === 'string'
    ? (getInnerPolicyRejectionReason(result) ?? result)
    : result;
}

interface UnifiedToolDisplayProps {
  toolUseId?: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  status: ToolCallStatus;
  result?: string;
  images?: ImageAttachment[];
  isError?: boolean;
  executionPhase?: ToolExecutionLifecyclePhase;
  _startTime?: number;
  _endTime?: number;
  // Width (columns) available for rendering tool content
  contentWidth: number;
  progressUpdates?: ToolStreamingUpdate[];
  isDetailedView?: boolean;
  suppressProposalBody?: boolean;
  associatedHooks?: AssociatedHooksByPlacement;
  isAwaitingPermission?: boolean;
  hideHeader?: boolean;
  renderRegion?: 'static' | 'dynamic';
  /** Draws a proposal's body in the dynamic region too, for a display that clips it to its viewport. */
  drawProposalBody?: boolean;
  /** Pre-approval preview: tool components render proposal-tense status copy */
  isApprovalPreview?: boolean;
  approvalFiles?: FileChangeDisplayInput['approvalFiles'];
  /** A detailed view that draws only the call's input draws its result too. */
  showInputOnlyResult?: boolean;
  /** A Script made the call, so its result is the JSON of the value its tool returned. */
  isScriptOwned?: boolean;
  /** Lists every result a search's value holds, not the first ones and how many more. */
  listAllResults?: boolean;
  /** Under `hideHeader`, still draws the header's input, muted. */
  showHeaderInput?: boolean;
  /** See ToolComponentProps.outputLineLimit. */
  outputLineLimit?: number;
}

export function UnifiedToolDisplay({
  toolUseId,
  toolName,
  toolInput,
  status,
  result,
  images,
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
  drawProposalBody = false,
  isApprovalPreview = false,
  approvalFiles,
  showInputOnlyResult,
  isScriptOwned,
  listAllResults,
  showHeaderInput,
  outputLineLimit,
}: UnifiedToolDisplayProps) {
  const viewLevel = useTranscriptViewLevel();
  const shellSearchDialect = useTranscriptShellSearchDialect();
  const searchDisplayEnabled =
    toolName === TOOL_LLM_ID_EXECUTE && areSearchToolsRolledIntoExecute();
  if (
    isExecuteStreamingPossibleSearch(
      { toolName, toolInput, executionPhase },
      shellSearchDialect
    )
  ) {
    return null;
  }

  const fileChangeResult =
    result === TOOL_RESULT_PENDING_MARKER ? undefined : result;
  const fileChanges = getFileChangePresentation({
    toolName,
    input: toolInput,
    result: bodyAnswer(fileChangeResult, isError),
    isError,
    approvalFiles,
  });
  if (fileChanges) {
    return (
      <FileChangeToolDisplay
        changes={fileChanges}
        status={status}
        result={fileChangeResult}
        executionPhase={executionPhase}
        contentWidth={contentWidth}
        isDetailedView={isDetailedView}
        isApprovalPreview={isApprovalPreview}
        isAwaitingPermission={isAwaitingPermission}
        hideHeader={hideHeader}
        showHeaderInput={showHeaderInput}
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
    shellSearchDialect,
  };
  const displayOverrides = canResolveDisplayOverride
    ? toolName === TOOL_LLM_ID_EXECUTE
      ? getExecuteSearchOverrides(displayOverrideProps)
      : baseToolComponent.getDisplayOverrides?.(displayOverrideProps)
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
  // keeps the raw command so the user sees exactly what they are approving,
  // and a settled chain that never ran keeps it so its rows claim no run.
  const neverRan =
    effectiveBaseResult === undefined &&
    getCallStop({ status, executionPhase, isError }) !== undefined;
  const searchRowOverrides =
    hideHeader || isAwaitingPermission || neverRan
      ? undefined
      : displayOverrides;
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
  const hasProgressUpdates = Boolean(
    sanitizedProgressUpdates && sanitizedProgressUpdates.length > 0
  );
  // Render the result section when there's actual content, progress updates,
  // or the tool is still executing (so the component can show "Pending...").
  // MCP ("server___tool"), by-name connector ("app__capability"), and
  // ConnectorSearch calls render their own empty-result text, so skip the
  // empty result row during pending/executing to avoid flashing "No output
  // returned" before the call finishes.
  const defersEmptyPendingResult =
    displayToolName.includes(MCP_TOOL_NAME_SEPARATOR) ||
    parseConnectorToolName(displayToolName) !== null ||
    displayToolName === 'ConnectorSearch';
  const headerRenderMode = isDetailedView
    ? ToolHeaderRenderMode.Detailed
    : isAwaitingPermission
      ? ToolHeaderRenderMode.Confirmation
      : ToolHeaderRenderMode.Standard;

  const inputOnly = hideHeader && showHeaderInput;
  const headerContext = {
    headerWidth: getToolDisplayHeaderWidth(contentWidth),
    renderMode: headerRenderMode,
    isAwaitingPermission,
    renderRegion,
    viewLevel,
    inputOnly,
  };
  const presentation = describeToolCall(
    {
      toolName: displayToolName,
      input: displayToolInput,
      status,
      executionPhase,
      result,
      displayResult: effectiveResult,
      isError: effectiveIsError,
    },
    headerContext
  );
  // An opened shell search sits under a row that already names the search, so
  // its input line shows the command it ran, as an opened command does.
  const commandInput =
    inputOnly && sanitizedDisplayOverride && toolName === TOOL_LLM_ID_EXECUTE
      ? describeToolCall(
          {
            toolName,
            input: sanitizedToolInput,
            status,
            executionPhase,
            result,
            displayResult: effectiveResult,
            isError: effectiveIsError,
          },
          headerContext
        )
      : undefined;
  const shellPresentation = commandInput
    ? { ...presentation, label: commandInput.label, parts: commandInput.parts }
    : presentation;
  // The shell draws the interruption notice itself; the tool's own row for a
  // call that never ran, or the host's answer, goes in its body. A hook's
  // reason can echo the call's own input, so it keeps no styling or links.
  const { neverRunRow } = presentation;
  const ownRowStop =
    neverRunRow?.kind !== NeverRunRowKind.OwnRow
      ? undefined
      : neverRunRow.stop.kind === CallStopKind.Interrupted
        ? neverRunRow.stop
        : {
            ...neverRunRow.stop,
            reason: sanitizeTerminalDisplayText(neverRunRow.stop.reason, {
              stripSgr: true,
            }),
          };
  const bodyResult = bodyAnswer(effectiveResult, effectiveIsError);
  const shouldRenderResult =
    effectiveResult !== undefined ||
    hasProgressUpdates ||
    ownRowStop !== undefined ||
    (!defersEmptyPendingResult &&
      (status === ToolCallStatus.Pending ||
        status === ToolCallStatus.Executing));

  // Approval proposal bodies (spec plans, mission proposals) render only
  // outside the dynamic region. The Static pin owns the body (CLI-1441);
  // Dynamic shows the header/title row only, because a blocked proposal now
  // legitimately waits in Dynamic (CLI-1433 contiguous-prefix) and a tall body
  // there would trip Ink's full clear-and-repaint path, while rendering
  // nothing (#12179's full-unit suppression) hid the proposal entirely.
  const proposalVariant = isProposalToolName(displayToolName)
    ? displayToolName === 'ExitSpecMode'
      ? ('spec' as const)
      : ('mission' as const)
    : undefined;
  const shouldRenderProposalDisplay =
    proposalVariant !== undefined &&
    !suppressProposalBody &&
    (renderRegion !== 'dynamic' || drawProposalBody);
  const resultWidth = getToolDisplayResultWidth(contentWidth);

  return (
    <ToolDisplayGroup
      associatedHooks={associatedHooks}
      isDetailedView={isDetailedView}
      contentWidth={contentWidth}
    >
      <ToolDisplayShell
        presentation={shellPresentation}
        isApprovalPreview={isApprovalPreview}
        hideHeader={hideHeader}
        showHeaderInput={showHeaderInput}
        contentWidth={contentWidth}
        preview={
          <>
            {shouldRenderProposalDisplay && (
              <ProposalDisplay
                variant={proposalVariant}
                toolInput={displayToolInput}
                // The approval details hand a tool the terminal's whole
                // width, so there a proposal fits inside the shell's margin.
                // The transcript's width already leaves the margin room.
                contentWidth={
                  isApprovalPreview
                    ? getToolDisplayHeaderWidth(contentWidth)
                    : contentWidth
                }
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
        {neverRunRow?.kind === NeverRunRowKind.HostAnswer ? (
          <Text color={COLORS.error}>
            ↳ {toolResultDisplayText(bodyResult)}
          </Text>
        ) : (
          shouldRenderResult &&
          (isDetailedView && toolComponent.renderDetailedView
            ? toolComponent.renderDetailedView({
                toolUseId,
                input: displayToolInput,
                result: bodyResult,
                isError: effectiveIsError,
                contentWidth: resultWidth,
                progressUpdates: sanitizedProgressUpdates,
                hideHeader,
                isApprovalPreview,
                showInputOnlyResult,
                isScriptOwned,
                listAllResults,
                callStop: ownRowStop,
                outputLineLimit,
              })
            : toolComponent.renderResult({
                toolUseId,
                input: displayToolInput,
                result: bodyResult,
                isError: effectiveIsError,
                contentWidth: resultWidth,
                progressUpdates: sanitizedProgressUpdates,
                hideHeader,
                isApprovalPreview,
                callStop: ownRowStop,
              }))
        )}
        {images && <InlineImages images={images} maxCols={resultWidth} />}
      </ToolDisplayShell>
    </ToolDisplayGroup>
  );
}
