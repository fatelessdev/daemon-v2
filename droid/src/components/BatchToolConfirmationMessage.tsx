import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { Box, Text, colorize, type CellPainter } from 'ink';
import { useContext, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  ToolConfirmationOutcome,
  ToolConfirmationType,
  type ApplyPatchToolConfirmationDetails,
  type AskUserConfirmationDetails,
  type CreateToolConfirmationDetails,
  type DroidShieldViolationConfirmationDetails,
  type EditToolConfirmationDetails,
  type ExecuteToolConfirmationDetails,
  type ExitSpecModeConfirmationDetails,
  type McpToolConfirmationDetails,
  type ProposeMissionConfirmationDetails,
  type SandboxViolationConfirmationDetails,
  type ToolConfirmationInfo,
} from '@factory/droid-sdk-core/protocol/droid';
import { AutonomyLevel } from '@factory/droid-sdk-core/protocol/shared';
import {
  TOOL_LLM_ID_FETCH_URL,
  TOOL_LLM_ID_WEB_SEARCH,
} from '@factory/droid-sdk-core/protocol/tools';
import { logException } from '@factory/logging';
import { impactLevelToNumber, isNewSessionOutcome } from '@factory/utils';

import {
  expandScriptConfirmations,
  isExpandableDiffTool,
} from '@/agent/tool-confirmation';
import type { ApprovedSpecNewSessionPayload } from '@/agent/types';
import { NEW_ASK_USER_FORM } from '@/components/askUser/state';
import { AskUserConfirmation } from '@/components/AskUserConfirmation';
import { MAX_DIFF_LINES } from '@/components/chat/constants';
import { COLORS } from '@/components/chat/themedColors';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { MouseTargetBox } from '@/components/common/MouseTargetBox';
import { DiffRenderer } from '@/components/DiffRenderer';
import { MissionProposalConfirmation } from '@/components/MissionProposalConfirmation';
import { PromptHostContext } from '@/components/PromptHostContext';
import { SandboxViolationPrompt } from '@/components/SandboxViolationPrompt';
import { SpecModeConfirmation } from '@/components/SpecModeConfirmation';
import {
  getFileChangeLabel,
  getFileChangeLabels,
} from '@/components/tools/file-change/utils';
import {
  InputAfterDraw,
  useKeypressProvider,
} from '@/contexts/KeypressProvider';
import { useDraft } from '@/hooks/permissionQueue';
import type { ApprovalDraft } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { isCtrlLetter } from '@/keyboard/keyEventMatcher';
import { resolveAskUserAnswers } from '@/services/AskUserAnswerStore';
import { JetBrainsIdeClient } from '@/services/JetBrainsIdeClient';
import { sessionConfigService } from '@/services/SessionConfigService';
import { VSCodeIdeClient } from '@/services/VSCodeIdeClient';
import { MissionProposalAction, SpecModeAction } from '@/types/enums';
import type { BatchToolConfirmationDetails } from '@/types/types';
import { getSubmittedExecuteCommand } from '@/utils/command-utils';
import {
  getDiffSummary,
  generateUnifiedDiff,
  smartTruncateDiff,
} from '@/utils/diff-utils';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import {
  getApplyPatchConfirmationFiles,
  getBuiltInNetworkToolInputPreview,
  getMcpConfirmationDisplayName,
} from '@/utils/tool-display';
import { truncateLongLine, truncateMiddle } from '@/utils/truncate';

interface BatchToolConfirmationMessageProps {
  confirmationDetails: BatchToolConfirmationDetails;
  ctrlCPressed?: boolean;
  isFocused?: boolean;
  width?: number;
  ideClient?: VSCodeIdeClient | JetBrainsIdeClient;
  onSpecNewSessionHandoff?: (payload: ApprovedSpecNewSessionPayload) => void;
  onEditorGuidance?: (message: string | null) => void;
  onReasoningCycle?: () => void;
  defaultAutonomyLevel?: AutonomyLevel;
  pendingPermissionCount: number;
  pendingPermissionTotal?: number;
  /** The queue entry's draft, which `useDraft` reads and writes. */
  draft?: ApprovalDraft;
}

function getExecuteRiskLabel(
  impactLevel: string | undefined,
  t: ReturnType<typeof getI18n>['t']
): string | undefined {
  if (impactLevel === 'low') {
    return t('common:batchConfirmation.commandRiskLow');
  }
  if (impactLevel === 'medium') {
    return t('common:batchConfirmation.commandRiskMedium');
  }
  if (impactLevel === 'high') {
    return t('common:batchConfirmation.commandRiskHigh');
  }
  return undefined;
}

function getMcpImpactLabel(
  impactLevel: string | undefined,
  t: ReturnType<typeof getI18n>['t']
): string | undefined {
  if (impactLevel === 'low') {
    return t('common:batchConfirmation.mcpImpactLow');
  }
  if (impactLevel === 'medium') {
    return t('common:batchConfirmation.mcpImpactMedium');
  }
  if (impactLevel === 'high') {
    return t('common:batchConfirmation.mcpImpactHigh');
  }
  return undefined;
}

/**
 * Rows a command's risk explanation may take in a host, which cuts a prompt
 * taller than itself from the top: the model writes the explanation, of any
 * length, between the command and the options.
 */
const HOSTED_RISK_REASON_ROWS = 3;

/** A border of blank cells: a side drawn with it shows as its background. */
const BLANK_BORDER = {
  topLeft: ' ',
  top: ' ',
  topRight: ' ',
  right: ' ',
  bottomRight: ' ',
  bottom: ' ',
  bottomLeft: ' ',
  left: ' ',
};

/**
 * Takes the rule off the rows of its box that hold nothing else. A border is
 * drawn on every row of its box, and a row of one styled blank is a row a
 * terminal's selection copies a space from, where the row was empty. Ink runs
 * this before the painters of the boxes around it, so a selection or a hover
 * tint a surface draws over the row is not yet there to be read as text.
 */
const clearRuleOnEmptyRows: CellPainter = (cells, { x, y, width, height }) => {
  const rule = colorize(' ', COLORS.text.muted, 'background');
  for (const row of cells.slice(Math.max(y, 0), Math.max(y + height, 0))) {
    const cell = row[x];
    const [style, ...others] = cell?.styles ?? [];
    if (
      cell &&
      style &&
      others.length === 0 &&
      `${style.code}${cell.value}${style.endCode}` === rule &&
      row
        .slice(x + 1, x + width)
        .every((right) => right.value === ' ' && right.styles.length === 0)
    ) {
      row[x] = { ...cell, styles: [] };
    }
  }
};

function getSanitizedCommandPreview(command: string, width: number): string {
  const sanitized = sanitizeTerminalDisplayText(command, {
    stripSgr: true,
  }).trim();
  const singleLine = sanitized.replace(/\r\n|\r|\n/g, ' ⏎ ');
  return truncateMiddle(singleLine, Math.max(20, width));
}

function cleanupTemporaryDiffFile(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    logException(error, 'Failed to clean up temporary VS Code diff file');
  }
}

function createTemporaryDiffCleanup(filePaths: string[]): () => void {
  let hasCleanedUp = false;

  return () => {
    if (hasCleanedUp) return;
    hasCleanedUp = true;
    filePaths.forEach(cleanupTemporaryDiffFile);
  };
}

function handleVSCodeDiffOpenError(error: unknown, cleanup?: () => void): void {
  logException(error, 'Failed to open diff in VS Code');
  cleanup?.();
}

function getVSCodeCommand(): string {
  return process.platform === 'win32' ? 'code.cmd' : 'code';
}

// Helper function to show diff in VS Code
function showDiffInVSCode(
  oldContent: string,
  newContent: string,
  fileName: string,
  originalFilePath?: string,
  onOpened?: () => void
): void {
  let cleanup: (() => void) | undefined;

  try {
    // If we have the original file path and it exists, use it as the base
    if (originalFilePath && fs.existsSync(originalFilePath)) {
      // Create only one temp file for the new content in system temp dir
      const tmpDir = os.tmpdir();
      const timestamp = Date.now();
      const baseName = path.basename(originalFilePath);
      const newFile = path.join(
        tmpDir,
        `factory-cli-${timestamp}-proposed-${baseName}`
      );

      // Write new content to temporary file
      fs.writeFileSync(newFile, newContent);

      cleanup = createTemporaryDiffCleanup([newFile]);

      // Open diff comparing original file to proposed changes
      const child = spawn(
        getVSCodeCommand(),
        ['--diff', originalFilePath, newFile],
        {
          stdio: 'inherit',
          shell: false,
          detached: false,
        }
      );
      child.once('spawn', () => {
        onOpened?.();
      });
      child.once('error', (error) => {
        handleVSCodeDiffOpenError(error, cleanup);
      });

      // Also set a timeout as fallback
      setTimeout(cleanup, 60000); // Clean up after 60 seconds as fallback

      return;
    }

    // Fallback: create both temp files in system temp dir
    const tmpDir = os.tmpdir();
    const timestamp = Date.now();
    const baseName = path.basename(fileName);
    const oldFile = path.join(
      tmpDir,
      `factory-cli-${timestamp}-old-${baseName}`
    );
    const newFile = path.join(
      tmpDir,
      `factory-cli-${timestamp}-new-${baseName}`
    );

    // Write content to temporary files
    fs.writeFileSync(oldFile, oldContent);
    fs.writeFileSync(newFile, newContent);

    cleanup = createTemporaryDiffCleanup([oldFile, newFile]);

    // Open diff in VS Code
    const child = spawn(getVSCodeCommand(), ['--diff', oldFile, newFile], {
      stdio: 'inherit',
      shell: false,
      detached: false,
    });
    child.once('spawn', () => {
      onOpened?.();
    });
    child.once('error', (error) => {
      handleVSCodeDiffOpenError(error, cleanup);
    });

    // Also set a timeout as fallback
    setTimeout(cleanup, 60000); // Clean up after 60 seconds as fallback
  } catch (error) {
    handleVSCodeDiffOpenError(error, cleanup);
  }
}

interface DiffPreviewBlockProps {
  oldContent: string;
  newContent: string;
  filePath?: string;
  label: string;
  vscodeOpened: boolean;
  showExpandedDiff: boolean;
  width: number;
  vsCodeSuffix: string;
  moreLinesLabel: (count: number) => string;
}

function DiffPreviewBlock({
  oldContent,
  newContent,
  filePath,
  label,
  vscodeOpened,
  showExpandedDiff,
  width,
  vsCodeSuffix,
  moreLinesLabel,
}: DiffPreviewBlockProps) {
  const diffLines = generateUnifiedDiff(oldContent, newContent, 2);
  const summary = getDiffSummary(diffLines);

  if (vscodeOpened) {
    return (
      <Text wrap="wrap">
        {label}: {summary} {vsCodeSuffix}
      </Text>
    );
  }

  let displayDiff = showExpandedDiff
    ? diffLines
    : smartTruncateDiff(diffLines, 2, 4);
  let hiddenLines = 0;

  if (!showExpandedDiff && displayDiff.length > MAX_DIFF_LINES) {
    hiddenLines = displayDiff.length - MAX_DIFF_LINES;
    displayDiff = displayDiff.slice(0, MAX_DIFF_LINES);
  }

  return (
    <Box flexDirection="column">
      <Text wrap="wrap">
        {label}: {summary}
      </Text>
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={COLORS.border}
        paddingX={0}
        marginTop={1}
      >
        <DiffRenderer
          diffLines={displayDiff}
          showLineNumbers
          maxWidth={width - 2}
          filePath={filePath}
        />
      </Box>
      {hiddenLines > 0 && (
        <Text color={COLORS.text.muted}>{moreLinesLabel(hiddenLines)}</Text>
      )}
    </Box>
  );
}

function isBuiltInNetworkTool(toolInfo: ToolConfirmationInfo): boolean {
  return (
    toolInfo.toolName === TOOL_LLM_ID_WEB_SEARCH ||
    toolInfo.toolName === TOOL_LLM_ID_FETCH_URL
  );
}

function getMaxExecuteRiskDetails(
  tools: ToolConfirmationInfo[]
): ExecuteToolConfirmationDetails | undefined {
  return tools.reduce<ExecuteToolConfirmationDetails | undefined>(
    (max, tool) => {
      const details = tool.details as ExecuteToolConfirmationDetails;
      if (!max) return details;
      return impactLevelToNumber(details.impactLevel) >
        impactLevelToNumber(max.impactLevel)
        ? details
        : max;
    },
    undefined
  );
}

function BatchToolConfirmation({
  confirmationDetails,
  ctrlCPressed,
  isFocused = true,
  width = 60,
  ideClient,
  onSpecNewSessionHandoff,
  onEditorGuidance,
  onReasoningCycle,
  defaultAutonomyLevel,
  pendingPermissionCount,
  pendingPermissionTotal,
  draft,
}: BatchToolConfirmationMessageProps) {
  const { t } = useTranslation();
  const hosted = useContext(PromptHostContext);
  const {
    tools: requestedTools,
    onConfirm,
    options,
    subagentSessionTitle,
  } = confirmationDetails;
  const tools = expandScriptConfirmations(requestedTools);
  const permissionQueueTotal = Math.max(
    pendingPermissionTotal ?? pendingPermissionCount,
    pendingPermissionCount
  );
  const permissionQueuePosition = Math.min(
    permissionQueueTotal,
    Math.max(1, permissionQueueTotal - pendingPermissionCount + 1)
  );
  const hasPermissionQueue = permissionQueueTotal > 1;
  const [openedDiffPaths, setOpenedDiffPaths] = useState<string[]>([]);
  const [highlight, setHighlight] = useDraft(draft, 'highlight');
  const [showExpandedDiff = false, setShowExpandedDiff] = useDraft(
    draft,
    'expandedDiff'
  );
  const [askUserForm = NEW_ASK_USER_FORM, setAskUserForm] = useDraft(
    draft,
    'askUser'
  );
  const keypressProvider = useKeypressProvider();

  // Check if there are any tools with diffs that can be expanded
  const hasDiffTools = tools.some(isExpandableDiffTool);

  // Handle VS Code diff opening for edit, create, and apply patch tools
  const [vscodeOpened] = useState(() => {
    // A host has no IDE client to close the diffs, and mounts prompts again
    // and for other sessions, so only the main chat opens them in the IDE.
    if (hosted) return false;
    const editToolsVsc = tools.filter(
      (tool) => tool.confirmationType === ToolConfirmationType.Edit
    );
    const createToolsVsc = tools.filter(
      (tool) => tool.confirmationType === ToolConfirmationType.Create
    );
    const applyPatchToolsVsc = tools.filter(
      (tool) => tool.confirmationType === ToolConfirmationType.ApplyPatch
    );

    if (
      editToolsVsc.length === 0 &&
      createToolsVsc.length === 0 &&
      applyPatchToolsVsc.length === 0
    )
      return false;

    // Use MCP client if available and connected
    if (ideClient?.isConnected()) {
      // Handle edit tools
      editToolsVsc.forEach((tool) => {
        const editDetails = tool.details as EditToolConfirmationDetails;
        if (
          editDetails.oldContent !== undefined &&
          editDetails.newContent !== undefined &&
          editDetails.filePath
        ) {
          ideClient
            .openDiff(editDetails.filePath, editDetails.newContent)
            .then(() => {
              setOpenedDiffPaths((prev) => [...prev, editDetails.filePath!]);
            })
            .catch((error) => {
              logException(error, 'Failed to open diff via MCP');
            });
        }
      });

      // Handle create tools - open diff from empty to new content
      createToolsVsc.forEach((tool) => {
        const createDetails = tool.details as CreateToolConfirmationDetails;
        if (createDetails.content && createDetails.filePath) {
          ideClient
            .openDiff(createDetails.filePath, createDetails.content)
            .then(() => {
              setOpenedDiffPaths((prev) => [...prev, createDetails.filePath!]);
            })
            .catch((error) => {
              logException(error, 'Failed to open diff via MCP for create');
            });
        }
      });

      // Handle apply patch tools (one diff per file in the patch).
      // Deletes open too (content -> empty) so every file of a mixed patch
      // is reviewable in the IDE before approval.
      applyPatchToolsVsc.forEach((tool) => {
        const patchDetails = tool.details as ApplyPatchToolConfirmationDetails;
        getApplyPatchConfirmationFiles(patchDetails).forEach((file) => {
          if (
            file.oldContent !== undefined &&
            file.newContent !== undefined &&
            file.filePath
          ) {
            ideClient
              .openDiff(file.filePath, file.newContent)
              .then(() => {
                setOpenedDiffPaths((prev) => [...prev, file.filePath]);
              })
              .catch((error) => {
                logException(
                  error,
                  'Failed to open diff via MCP for apply patch'
                );
              });
          }
        });
      });

      return true;
    }

    // Fallback to old method if MCP not available
    if (process.env.FACTORY_VSCODE_MCP_PORT && !ideClient?.isConnected()) {
      // Handle edit tools
      editToolsVsc.forEach((tool) => {
        const editDetails = tool.details as EditToolConfirmationDetails;
        if (
          editDetails.oldContent !== undefined &&
          editDetails.newContent !== undefined
        ) {
          showDiffInVSCode(
            editDetails.oldContent,
            editDetails.newContent,
            editDetails.fileName,
            editDetails.filePath,
            () => {
              if (editDetails.filePath) {
                const filePath = editDetails.filePath;
                setOpenedDiffPaths((prev) => [...prev, filePath]);
              }
            }
          );
        }
      });

      // Handle create tools - show diff from empty to new content
      createToolsVsc.forEach((tool) => {
        const createDetails = tool.details as CreateToolConfirmationDetails;
        if (createDetails.content) {
          showDiffInVSCode(
            '', // empty content for new file
            createDetails.content,
            createDetails.fileName,
            createDetails.filePath,
            () => {
              if (createDetails.filePath) {
                const filePath = createDetails.filePath;
                setOpenedDiffPaths((prev) => [...prev, filePath]);
              }
            }
          );
        }
      });

      // Handle apply patch tools - show diff from old to new content
      // (one diff per file in the patch, deletes included as content -> empty)
      applyPatchToolsVsc.forEach((tool) => {
        const patchDetails = tool.details as ApplyPatchToolConfirmationDetails;
        getApplyPatchConfirmationFiles(patchDetails).forEach((file) => {
          if (file.oldContent !== undefined && file.newContent !== undefined) {
            showDiffInVSCode(
              file.oldContent,
              file.newContent,
              file.fileName,
              file.filePath,
              () => {
                setOpenedDiffPaths((prev) => [...prev, file.filePath]);
              }
            );
          }
        });
      });

      return true;
    }

    return false;
  });

  // Per-file open state: a file's inline diff stays visible until ITS
  // openDiff resolves, so one failed/slow IDE open can't hide a preview
  // behind a false "opened in VS Code" claim.
  const isDiffOpenInVSCode = (filePath?: string): boolean =>
    filePath !== undefined && openedDiffPaths.includes(filePath);

  // Check confirmation types for routing to specialized components
  const hasExitSpecMode = tools.some(
    (tool) => tool.confirmationType === ToolConfirmationType.ExitSpecMode
  );

  const hasProposeMission = tools.some(
    (tool) => tool.confirmationType === ToolConfirmationType.ProposeMission
  );

  const hasAskUser = tools.some(
    (tool) => tool.confirmationType === ToolConfirmationType.AskUser
  );

  const hasSandboxViolation = tools.some(
    (tool) => tool.confirmationType === ToolConfirmationType.SandboxViolation
  );

  // Whether this component delegates to a specialized sub-component (early return).
  // The useMenuListSelection hook must be called consistently regardless of early
  // returns to avoid React "fewer hooks" errors. We disable it when delegating.
  const isDelegated =
    (hasAskUser && tools.length === 1) ||
    (hasProposeMission && tools.length === 1) ||
    (hasExitSpecMode && tools.length === 1) ||
    (hasSandboxViolation && tools.length === 1);

  // The first answer is the one sent: the queue and the card drop a later
  // one while it is on its way, and a failed send draws the form anew. The
  // highlight moves to it, so the retry offers the option that was sent.
  const answeredRef = useRef(false);
  const handleConfirm = async (outcome: ToolConfirmationOutcome) => {
    if (!answeredRef.current) {
      answeredRef.current = true;
      if (options.some((option) => option.value === outcome)) {
        setHighlight(outcome);
      }
    }
    if (openedDiffPaths.length > 0 && ideClient?.isConnected()) {
      openedDiffPaths.forEach((filePath) => {
        ideClient.closeDiff(filePath).catch((error) => {
          logException(error, 'Failed to close diff via MCP');
        });
      });
    }

    if (outcome === ToolConfirmationOutcome.Cancel) {
      await onConfirm(outcome, []);
    } else {
      const allToolIds = requestedTools.map((tool) => tool.toolUseId);
      await onConfirm(outcome, allToolIds);
    }
  };

  const confirmOption = (option: (typeof options)[number]) => {
    void handleConfirm(option.value as ToolConfirmationOutcome);
  };

  const takesInput = !isDelegated && isFocused && keypressProvider.isEnabled;
  const { selectedIndex, hoverRow, pressRow } = useMenuListSelection({
    rows: options,
    rowKey: (option) => option.value,
    anchorKey: highlight,
    onIndexChange: (index) => {
      // Once answered, the form may still be drawn while the answer is sent;
      // the highlight stays on the answer, which a failed send brings back.
      if (answeredRef.current) return;
      setHighlight(options[index]?.value);
    },
    onSelect: confirmOption,
    onCancel: () => {
      void handleConfirm(ToolConfirmationOutcome.Cancel);
    },
    onAdditionalKey: (event) => {
      if (!hasDiffTools || !isCtrlLetter(event, 'o')) {
        return false;
      }
      setShowExpandedDiff(!showExpandedDiff);
      return true;
    },
    isActive: takesInput,
    enableCharKeys: false,
  });

  if (hasAskUser && tools.length === 1) {
    const askTool = tools[0];
    if (askTool.confirmationType !== ToolConfirmationType.AskUser) {
      return null;
    }
    const askDetails = askTool.details as AskUserConfirmationDetails;

    const handleComplete = async (
      answers: Array<{ index: number; question: string; answer: string }>
    ) => {
      resolveAskUserAnswers(askTool.toolUseId, answers);
      await onConfirm(ToolConfirmationOutcome.ProceedOnce, [askTool.toolUseId]);
    };

    const handleCancel = async () => {
      await onConfirm(ToolConfirmationOutcome.Cancel, []);
    };

    return (
      <AskUserConfirmation
        questions={askDetails.parsed?.questions || []}
        parseError={
          askDetails.parseError ||
          (!askDetails.parsed?.questions?.length
            ? { message: 'No questions found' }
            : undefined)
        }
        onComplete={handleComplete}
        onCancel={handleCancel}
        isFocused={isFocused}
        width={width}
        state={askUserForm}
        onStateChange={setAskUserForm}
      />
    );
  }

  if (hasProposeMission && tools.length === 1) {
    const missionTool = tools[0];
    if (missionTool.confirmationType !== ToolConfirmationType.ProposeMission) {
      return null;
    }
    const missionDetails =
      missionTool.details as ProposeMissionConfirmationDetails;

    const handleMissionConfirm = async (
      action: MissionProposalAction,
      comment?: string
    ) => {
      let outcome: ToolConfirmationOutcome;

      switch (action) {
        case MissionProposalAction.Approve:
        case MissionProposalAction.ApproveWithComment:
          outcome = ToolConfirmationOutcome.ProceedOnce;
          break;
        case MissionProposalAction.Reject:
          outcome = ToolConfirmationOutcome.Cancel;
          break;
        default:
          outcome = ToolConfirmationOutcome.ProceedOnce;
      }

      await onConfirm(outcome, [missionTool.toolUseId], comment);
    };

    const handleMissionCancel = async () => {
      await onConfirm(ToolConfirmationOutcome.Cancel, []);
    };

    return (
      <MissionProposalConfirmation
        title={missionDetails.title}
        onConfirm={handleMissionConfirm}
        onCancel={handleMissionCancel}
        isFocused={isFocused}
        width={width}
        draft={draft}
      />
    );
  }

  // Handle ExitSpecMode with custom component
  if (hasExitSpecMode && tools.length === 1) {
    const specTool = tools[0];
    if (specTool.confirmationType !== ToolConfirmationType.ExitSpecMode) {
      // Should never happen, but handle gracefully
      return null;
    }
    const specDetails = specTool.details as ExitSpecModeConfirmationDetails;

    const handleSpecConfirm = async (
      action: SpecModeAction,
      comment?: string,
      autonomyLevel?: AutonomyLevel,
      editedSpecContent?: string
    ) => {
      // New-session handoff bypasses the normal ToolExecutor/AgentLoop path.
      // We don't call onConfirm() — instead stopAgentWithTimeout() in app.tsx
      // cancels the agent, which cleans up the pending confirmation promise
      // via ToolExecutor.dispose(). The spec is saved in app.tsx's handler.
      if (action === SpecModeAction.ApproveNewSession) {
        onSpecNewSessionHandoff?.({
          plan: specDetails.plan,
          title: specDetails.title,
          filePath: '',
          userComment: comment,
          autonomyLevel,
        });
        return;
      }

      // Map spec actions to tool confirmation outcomes
      let outcome: ToolConfirmationOutcome;

      switch (action) {
        case SpecModeAction.Approve:
          outcome = ToolConfirmationOutcome.ProceedOnce;
          break;
        case SpecModeAction.ApproveLow:
          outcome = ToolConfirmationOutcome.ProceedAutoRunLow;
          break;
        case SpecModeAction.ApproveMedium:
          outcome = ToolConfirmationOutcome.ProceedAutoRunMedium;
          break;
        case SpecModeAction.ApproveHigh:
          outcome = ToolConfirmationOutcome.ProceedAutoRunHigh;
          break;
        case SpecModeAction.Edit:
          outcome = ToolConfirmationOutcome.ProceedEdit;
          break;
        case SpecModeAction.Reject:
          outcome = ToolConfirmationOutcome.Cancel;
          break;
        default:
          outcome = ToolConfirmationOutcome.ProceedOnce;
      }

      await onConfirm(
        outcome,
        [specTool.toolUseId],
        comment,
        editedSpecContent
      );
    };

    const handleSpecCancel = async () => {
      await onConfirm(ToolConfirmationOutcome.Cancel, []);
    };

    return (
      <SpecModeConfirmation
        key={specTool.toolUseId}
        // Only a handler can start the new session.
        allowedOutcomes={options
          .map((option) => option.value)
          .filter(
            (outcome) =>
              onSpecNewSessionHandoff !== undefined ||
              !isNewSessionOutcome(outcome)
          )}
        title={specDetails.title}
        plan={specDetails.plan}
        onConfirm={handleSpecConfirm}
        onCancel={handleSpecCancel}
        onEditorGuidance={onEditorGuidance}
        onReasoningCycle={onReasoningCycle}
        defaultAutonomyLevel={defaultAutonomyLevel}
        isFocused={isFocused}
        width={width}
        contextSavingsPercent={specDetails.contextSavingsPercent}
        ctrlCPressed={ctrlCPressed}
        draft={draft}
      />
    );
  }

  // Handle SandboxViolation with custom prompt
  if (hasSandboxViolation && tools.length === 1) {
    const sandboxTool = tools[0];
    if (
      sandboxTool.confirmationType !== ToolConfirmationType.SandboxViolation
    ) {
      return null;
    }
    const sandboxDetails =
      sandboxTool.details as SandboxViolationConfirmationDetails;

    return (
      <SandboxViolationPrompt
        details={sandboxDetails}
        options={options}
        toolUseId={sandboxTool.toolUseId}
        onConfirm={onConfirm}
        isFocused={isFocused}
        width={width}
        draft={draft}
      />
    );
  }

  // Group tools by type for better display
  const editTools = tools.filter(
    (tool) => tool.confirmationType === ToolConfirmationType.Edit
  );
  const createTools = tools.filter(
    (tool) => tool.confirmationType === ToolConfirmationType.Create
  );
  const applyPatchTools = tools.filter(
    (tool) => tool.confirmationType === ToolConfirmationType.ApplyPatch
  );
  const patchFiles = applyPatchTools.flatMap((tool) => {
    const details = tool.details as ApplyPatchToolConfirmationDetails;
    const labels = getFileChangeLabels({
      toolName: 'ApplyPatch',
      input: { input: details.patchContent },
    });
    return getApplyPatchConfirmationFiles(details).map((file, index) => ({
      ...file,
      key: `${tool.toolUseId}-${index}`,
      label: `${labels?.[index] ?? getFileChangeLabel('unknown')} ${sanitizeTerminalDisplayText(file.fileName)}`,
    }));
  });
  const executeTools = tools.filter(
    (tool) => tool.confirmationType === ToolConfirmationType.Execute
  );
  const sandboxViolationTools = tools.filter(
    (tool) => tool.confirmationType === ToolConfirmationType.SandboxViolation
  );
  const droidShieldViolationTools = tools.filter(
    (tool) =>
      tool.confirmationType === ToolConfirmationType.DroidShieldViolation
  );
  const mcpTools = tools.filter(
    (tool) => tool.confirmationType === ToolConfirmationType.McpTool
  );
  const maxExecuteRiskTool = getMaxExecuteRiskDetails(executeTools);
  const maxExecuteRiskLabel = getExecuteRiskLabel(
    maxExecuteRiskTool?.impactLevel,
    t
  );
  const onlyBuiltInNetworkTools =
    executeTools.length > 0 && executeTools.every(isBuiltInNetworkTool);
  const executeToolsHeader = onlyBuiltInNetworkTools
    ? maxExecuteRiskLabel
      ? t('common:batchConfirmation.builtInToolsHeaderWithRisk', {
          count: executeTools.length,
          risk: maxExecuteRiskLabel,
        })
      : t('common:batchConfirmation.builtInToolsHeader', {
          count: executeTools.length,
        })
    : maxExecuteRiskLabel
      ? t('common:batchConfirmation.commandsHeaderWithRisk', {
          count: executeTools.length,
          risk: maxExecuteRiskLabel,
        })
      : t('common:batchConfirmation.commandsHeader', {
          count: executeTools.length,
        });
  const baseHelpText = showExpandedDiff
    ? t('common:batchConfirmation.helpExpanded')
    : hasDiffTools && !vscodeOpened
      ? t('common:batchConfirmation.helpWithDiff')
      : t('common:batchConfirmation.helpDefault');
  // Approval details (Alt+E) belong to the main chat, so a host leaves out
  // their hint.
  const approvalHelpText = hosted
    ? baseHelpText
    : `${baseHelpText} · ${t('common:batchConfirmation.approvalDetailsHint')}`;

  // const exitSpecModeTools = tools.filter(
  //   (tool) => tool.confirmationType === ToolConfirmationType.ExitSpecMode
  // );

  return (
    <Box flexDirection="column" width={width}>
      {/* Shows queue position and relayed subagent labels when present. */}
      {(hasPermissionQueue || subagentSessionTitle) && (
        <Box flexDirection="column" marginTop={1} marginLeft={2}>
          {hasPermissionQueue && (
            <Text color={COLORS.text.muted} wrap="wrap">
              {t('common:batchConfirmation.permissionQueuePosition', {
                current: permissionQueuePosition,
                total: permissionQueueTotal,
                defaultValue: 'Approval {{current}} of {{total}}',
              })}
            </Text>
          )}
          {subagentSessionTitle && (
            <Text color={COLORS.primary} bold wrap="wrap">
              {sanitizeTerminalDisplayText(subagentSessionTitle, {
                stripSgr: true,
              }).trim()}
            </Text>
          )}
        </Box>
      )}
      {/* Tool list - only add margin if there's content to show */}
      <Box
        flexDirection="column"
        marginBottom={
          editTools.length > 0 ||
          createTools.length > 0 ||
          applyPatchTools.length > 0
            ? 1
            : 0
        }
      >
        {executeTools.length > 0 && (
          <Box flexDirection="column">
            {/* Only show category header for multiple items */}
            {executeTools.length > 1 && (
              <Box marginLeft={2}>
                <Text color={COLORS.primary}>{executeToolsHeader}</Text>
              </Box>
            )}
            {executeTools.map((tool, index) => {
              const executeDetails =
                tool.details as ExecuteToolConfirmationDetails;
              const isBuiltInNetwork = isBuiltInNetworkTool(tool);
              const command =
                getSubmittedExecuteCommand(tool.toolName, tool.toolInput) ??
                executeDetails.fullCommand;
              const decision = isBuiltInNetwork
                ? undefined
                : sessionConfigService.evaluateCommandPolicy(command).decision;
              let baseTitle: string;
              let preview: string;
              if (isBuiltInNetwork) {
                baseTitle =
                  tool.toolName === TOOL_LLM_ID_WEB_SEARCH
                    ? t('common:batchConfirmation.webSearchToApprove')
                    : t('common:batchConfirmation.fetchUrlToApprove');
                preview =
                  getBuiltInNetworkToolInputPreview(
                    tool.toolName,
                    tool.toolInput
                  ) ??
                  (tool.toolName === TOOL_LLM_ID_WEB_SEARCH
                    ? 'Web search'
                    : 'Unknown URL');
              } else {
                baseTitle =
                  decision === 'allow'
                    ? t('common:batchConfirmation.commandToApproveAllowlisted')
                    : t('common:batchConfirmation.commandToApprove');
                preview = command;
              }
              const riskLabel = getExecuteRiskLabel(
                executeDetails.impactLevel,
                t
              );
              const titleLabel = riskLabel
                ? `${baseTitle} · ${riskLabel}`
                : baseTitle;
              const riskReason =
                typeof executeDetails.riskLevelReason === 'string'
                  ? sanitizeTerminalDisplayText(
                      executeDetails.riskLevelReason,
                      {
                        stripSgr: true,
                      }
                    ).trim()
                  : '';
              const indent = 2;
              return (
                <Box
                  key={tool.toolUseId}
                  flexDirection="column"
                  marginLeft={indent}
                  marginTop={
                    (subagentSessionTitle || hasPermissionQueue) && index === 0
                      ? 0
                      : 1
                  }
                >
                  <Text
                    color={decision === 'ask' ? COLORS.error : COLORS.primary}
                    wrap="wrap"
                  >
                    {titleLabel}
                  </Text>
                  <Text color={COLORS.text.muted} wrap="wrap">
                    ↳ {getSanitizedCommandPreview(preview, width - 4)}
                  </Text>
                  {riskReason.length > 0 && (
                    // The explanation can be the model's own text, so a rule in
                    // the indent marks its rows apart from the options box. The
                    // rule is a blank cell's background: a copy, and a terminal
                    // without colour, get the rows without it. A column
                    // stretches the text to the box, so it wraps where it does
                    // without the rule.
                    <Box
                      flexDirection="column"
                      borderStyle={BLANK_BORDER}
                      borderLeftBackgroundColor={COLORS.text.muted}
                      borderTop={false}
                      borderRight={false}
                      borderBottom={false}
                      paddingLeft={indent - 1}
                      marginLeft={-indent}
                      paintCells={clearRuleOnEmptyRows}
                    >
                      {hosted ? (
                        // Cut to what its rows hold; the box keeps it to them
                        // where wrapping at words takes a row more.
                        <Box
                          maxHeight={HOSTED_RISK_REASON_ROWS}
                          overflow="hidden"
                        >
                          <Text color={COLORS.text.muted} wrap="wrap">
                            {truncateLongLine(
                              `${t('common:batchConfirmation.commandRiskReasonHeader')} ${riskReason.replace(/\s*\n\s*/g, ' ')}`,
                              HOSTED_RISK_REASON_ROWS * Math.max(20, width - 4)
                            )}
                          </Text>
                        </Box>
                      ) : (
                        <Text color={COLORS.text.muted} wrap="wrap">
                          {t(
                            'common:batchConfirmation.commandRiskReasonHeader'
                          )}{' '}
                          {riskReason}
                        </Text>
                      )}
                    </Box>
                  )}
                </Box>
              );
            })}
          </Box>
        )}
        {editTools.length > 0 && (
          <Box flexDirection="column">
            {/* Only show category header for multiple items */}
            {editTools.length > 1 && (
              <Text color={COLORS.primary}>
                {t('common:batchConfirmation.fileEditsHeader', {
                  count: editTools.length,
                })}
              </Text>
            )}
            {editTools.map((tool) => {
              const editDetails = tool.details as EditToolConfirmationDetails;
              const editLabel = t('common:batchConfirmation.editFile', {
                fileName: editDetails.fileName,
              });

              return (
                <Box key={tool.toolUseId} flexDirection="column">
                  {typeof editDetails.oldContent !== 'string' ||
                  typeof editDetails.newContent !== 'string' ? (
                    <Text wrap="wrap" color={COLORS.text.muted}>
                      {editLabel} (
                      {t('common:batchConfirmation.previewUnavailable')})
                    </Text>
                  ) : (
                    <Box flexDirection="column">
                      <DiffPreviewBlock
                        oldContent={editDetails.oldContent}
                        newContent={editDetails.newContent}
                        filePath={editDetails.filePath}
                        label={editLabel}
                        vscodeOpened={isDiffOpenInVSCode(editDetails.filePath)}
                        showExpandedDiff={showExpandedDiff}
                        width={width}
                        vsCodeSuffix={t(
                          'common:batchConfirmation.vsCodeSuffix'
                        )}
                        moreLinesLabel={(count) =>
                          t('common:batchConfirmation.moreLines', { count })
                        }
                      />
                    </Box>
                  )}
                </Box>
              );
            })}
          </Box>
        )}

        {createTools.length > 0 && (
          <Box flexDirection="column">
            {/* Only show category header for multiple items */}
            {createTools.length > 1 && (
              <Text color={COLORS.primary}>
                {t('common:batchConfirmation.fileCreationsHeader', {
                  count: createTools.length,
                })}
              </Text>
            )}
            {createTools.map((tool) => {
              const createDetails =
                tool.details as CreateToolConfirmationDetails;

              return (
                <Box key={tool.toolUseId} flexDirection="column">
                  {typeof createDetails.content === 'string' && (
                    <Box flexDirection="column">
                      <DiffPreviewBlock
                        oldContent=""
                        newContent={createDetails.content}
                        filePath={createDetails.filePath}
                        label={t('common:batchConfirmation.createFile', {
                          fileName: createDetails.fileName,
                        })}
                        vscodeOpened={isDiffOpenInVSCode(
                          createDetails.filePath
                        )}
                        showExpandedDiff={showExpandedDiff}
                        width={width}
                        vsCodeSuffix={t(
                          'common:batchConfirmation.vsCodeSuffix'
                        )}
                        moreLinesLabel={(count) =>
                          t('common:batchConfirmation.moreLines', { count })
                        }
                      />
                    </Box>
                  )}
                </Box>
              );
            })}
          </Box>
        )}

        {applyPatchTools.length > 0 && (
          <Box flexDirection="column">
            {/* Only show category header for multiple items */}
            {applyPatchTools.length > 1 && (
              <Text color={COLORS.primary}>
                {t('common:batchConfirmation.patchesHeader', {
                  count: applyPatchTools.length,
                })}
              </Text>
            )}
            {patchFiles.map((file) => (
              <Box key={file.key} flexDirection="column">
                {typeof file.oldContent === 'string' &&
                typeof file.newContent === 'string' ? (
                  <DiffPreviewBlock
                    oldContent={file.oldContent}
                    newContent={file.newContent}
                    filePath={file.filePath}
                    label={file.label}
                    vscodeOpened={isDiffOpenInVSCode(file.filePath)}
                    showExpandedDiff={showExpandedDiff}
                    width={width}
                    vsCodeSuffix={t('common:batchConfirmation.vsCodeSuffix')}
                    moreLinesLabel={(count) =>
                      t('common:batchConfirmation.moreLines', { count })
                    }
                  />
                ) : (
                  // If we couldn't compute the diff, just show the file
                  <Text wrap="wrap">{file.label}</Text>
                )}
              </Box>
            ))}
          </Box>
        )}

        {sandboxViolationTools.length > 0 && (
          <Box flexDirection="column">
            {sandboxViolationTools.map((tool) => {
              const details =
                tool.details as SandboxViolationConfirmationDetails;
              return (
                <Box key={tool.toolUseId} flexDirection="column">
                  <Text wrap="wrap">
                    <Text color={COLORS.highlightDanger}>
                      {t('common:sandbox.label')}
                    </Text>{' '}
                    {details.violatingToolName}: {details.operationType} →{' '}
                    {details.target}
                  </Text>
                  <Text color={COLORS.text.muted} wrap="wrap">
                    {details.reason}
                  </Text>
                </Box>
              );
            })}
          </Box>
        )}

        {droidShieldViolationTools.length > 0 && (
          <Box flexDirection="column">
            {droidShieldViolationTools.map((tool) => {
              const details =
                tool.details as DroidShieldViolationConfirmationDetails;
              return (
                <Box key={tool.toolUseId} flexDirection="column">
                  <Text color={COLORS.warning} bold wrap="wrap">
                    {t('common:droidShield.approvalRequired')}
                  </Text>
                  <Text color={COLORS.text.muted} wrap="wrap">
                    ↳ {getSanitizedCommandPreview(details.command, width - 4)}
                  </Text>
                  <Text color={COLORS.text.muted} wrap="wrap">
                    {details.reason}
                  </Text>
                </Box>
              );
            })}
          </Box>
        )}

        {mcpTools.length > 0 && (
          <Box flexDirection="column">
            {mcpTools.map((tool) => {
              const mcpDetails = tool.details as McpToolConfirmationDetails;
              const impactLabel = getMcpImpactLabel(mcpDetails.impactLevel, t);
              const displayToolName = getMcpConfirmationDisplayName(mcpDetails);
              const titleLabel = impactLabel
                ? `${t('common:batchConfirmation.toolToApprove')} · ${impactLabel}`
                : t('common:batchConfirmation.toolToApprove');
              return (
                <Box
                  key={tool.toolUseId}
                  flexDirection="column"
                  marginLeft={2}
                  marginTop={1}
                >
                  <Text color={COLORS.primary} wrap="wrap">
                    {titleLabel}
                  </Text>
                  <Text color={COLORS.text.muted} wrap="wrap">
                    ↳ {displayToolName}
                  </Text>
                </Box>
              );
            })}
          </Box>
        )}
      </Box>

      {/* Expanded diff hint */}
      {showExpandedDiff && (
        <Box marginBottom={1}>
          <Text color={COLORS.text.muted}>
            {t('common:batchConfirmation.collapseDiffHint')}
          </Text>
        </Box>
      )}

      {/* Options */}
      <MenuContainer
        helpText={approvalHelpText}
        marginTop={0}
        showDefaultHelp={false}
        paddingX={0}
      >
        {options.map((option, index) => {
          const isSelected = index === selectedIndex;
          return (
            <MouseTargetBox
              key={option.value}
              // A click answers as Enter on the option does.
              onPress={pressRow && (() => pressRow(index))}
              onHover={() => hoverRow(index)}
            >
              <Text
                bold={isSelected}
                color={isSelected ? COLORS.text.primary : COLORS.text.muted}
              >
                {'  '}
                {option.label}
              </Text>
            </MouseTargetBox>
          );
        })}
      </MenuContainer>
    </Box>
  );
}

interface ShownApprovalProps extends BatchToolConfirmationMessageProps {
  /** The session it is answered in, for `InputAfterDraw`. */
  place?: string;
  /** The request it asks under. */
  request?: string;
}

/**
 * An approval takes no key or press read before it was shown: nobody answers
 * a request they have not seen.
 */
export function BatchToolConfirmationMessage({
  place,
  request,
  ...form
}: ShownApprovalProps) {
  return (
    <InputAfterDraw place={place} prompt={request}>
      <BatchToolConfirmation {...form} />
    </InputAfterDraw>
  );
}
