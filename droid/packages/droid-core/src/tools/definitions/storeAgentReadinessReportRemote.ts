import { DroidType } from '@factory/common/session';
import { ToolExecutionLocation } from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../create-tool';
import { SandboxSideEffect, Toolkit } from '../enums';
import {
  storeAgentReadinessReportRemoteInputSchema,
  storeAgentReadinessReportRemoteOutputSchema,
} from './schema';

// Tool ID constant - used both in tool definition and isToolEnabled check
const STORE_AGENT_READINESS_REPORT_TOOL_ID = 'store_agent_readiness_report';

export const storeAgentReadinessReportRemoteTool = createTool({
  id: STORE_AGENT_READINESS_REPORT_TOOL_ID,
  llmId: 'store_agent_readiness_report',
  displayName: 'Store Agent Readiness Report',
  description: `Stores agent readiness evaluation results for the given repository URL.

This tool is used by the Agent Readiness Droid to persist evaluation results after analyzing a repository's readiness for AI agents. It captures session context and, for Factory API storage, organization context.

Input:
- repoUrl: Repository URL (supports GitHub, GitLab, Bitbucket, etc.)
- report: Object with signal evaluations, each containing numerator, denominator, and rationale

Output:
- success: Boolean indicating if the report was stored successfully
- reportId: UUID of the created report (if successful)  
- message: Success or error message

The tool handles:
- Repository URL validation and credential sanitization
- Automatic context capture (session ID, organization ID)
- Factory API storage when available
- Repository-local storage in Airgap Mode or when the Factory API is unavailable
- Comprehensive error handling

When local fallback is used, the latest report is stored in the repository's .factory directory.`,
  executionLocation: ToolExecutionLocation.Client,
  isTopLevelTool: true,
  requiresConfirmation: false,
  inputSchema: storeAgentReadinessReportRemoteInputSchema,
  outputSchemas: {
    result: storeAgentReadinessReportRemoteOutputSchema,
  },
  isVisibleToUser: false, // Auto-available infrastructure tool, not user-selectable
  sideEffects: [
    SandboxSideEffect.ExternalService,
    SandboxSideEffect.FilesystemWrite,
  ],
  toolkit: Toolkit.Base,
  deferred: true,
  // Disabled by default, enabled in specific contexts:
  // 1. CLI: /readiness-report command or --only-tools (adds to enabledToolIds)
  // 2. CLI: Consistency test (caller sets ENABLE_READINESS_REPORT env var,
  //    which the CLI threads through IsToolEnabledParams.enableReadinessReport)
  // 3. Web: Agent readiness droid sessions (checks droidId)
  // 4. Delegations: enabledToolIds includes this tool
  isToolEnabled: ({ droidId, enabledToolIds, enableReadinessReport }) =>
    Boolean(enabledToolIds?.includes(STORE_AGENT_READINESS_REPORT_TOOL_ID)) ||
    droidId === DroidType.AGENT_READINESS ||
    Boolean(enableReadinessReport),
});
