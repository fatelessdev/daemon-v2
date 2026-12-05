import { isDeepStrictEqual } from 'node:util';

import { ToolConfirmationType } from '@factory/droid-sdk-core/protocol/droid';
import { TOOL_LLM_ID_EXECUTE } from '@factory/droid-sdk-core/protocol/tools';
import { autonomyAllows } from '@factory/utils/autonomy';

import { getConfirmationImpactLevel } from '@/agent/autonomy';
import {
  fileWriteTargets,
  peekDestination,
  resolveAgentPath,
} from '@/agent/file-edit/utils';
import type { McpPreparedInvocation } from '@/mcp/types';
import type { ApprovedScriptCallSite, ScriptRunApproval } from '@/repl/types';
import {
  mcpServerIdentityMatches,
  resolveCurrentMcpServerIdentity,
} from '@/services/mcp/mcpServerIdentity';
import { sessionConfigService } from '@/services/SessionConfigService';
import { getSettingsService } from '@/services/SettingsService';

import type {
  ScriptToolConfirmationCall,
  ToolConfirmationInfo,
} from '@factory/droid-sdk-core/protocol/droid';

/** Preserve prompt-time MCP authority without adding it to the wire confirmation. */
export const scriptMcpApprovalSnapshots = new WeakMap<
  ScriptToolConfirmationCall['confirmation'],
  Pick<ApprovedScriptCallSite, 'mcpInvocation' | 'mcpServerIdentity'>
>();

/** A nested call checked against the live policy. */
interface ScriptApprovalCall {
  toolName: string;
  input: Record<string, unknown>;
}

/** The confirmation a nested call takes now, as the prompt would show it. */
type ScriptApprovalConfirmation = Pick<
  ToolConfirmationInfo,
  'confirmationType' | 'details'
>;

/**
 * Whether an upfront approval can stand for the call under the live policy:
 * never a command the user's policy says to ask about, nor a call above the
 * org autonomy cap. Read at every check, so lowering the cap or adding a
 * command to the ask policy while a program runs reaches its next call.
 */
export function canApproveUpfront(
  call: ScriptApprovalCall,
  confirmation: ScriptApprovalConfirmation
): boolean {
  const isAskPolicyCommand =
    call.toolName === TOOL_LLM_ID_EXECUTE &&
    typeof call.input.command === 'string' &&
    sessionConfigService.isAlwaysAskCommand(call.input.command);
  return (
    !isAskPolicyCommand &&
    autonomyAllows(
      getConfirmationImpactLevel(confirmation),
      getSettingsService().getMaxAutonomyLevel()
    )
  );
}

/**
 * Whether the upfront approval of `site` still stands for a call whose
 * confirmation is now `confirmation`: an MCP call goes to the server, tool
 * and destination the row was approved for, and the live policy allows it
 * ({@link canApproveUpfront}). Two servers may register one LLM name, one
 * server's `a.b` and `a_b` resolve to one LLM name too, and a server
 * re-pointed at another command or URL keeps its name; a destination not
 * resolved, when the row was built or now, binds nothing, so the call asks
 * ({@link mcpServerIdentityMatches}). A row prepared on a
 * 2026-era connection also needs that invocation still current, which a
 * reload, reconnect or new tool listing ends; a 2025-era row has no
 * invocation, so only the destination binds it. Live state is read after
 * the destination lookup, so a cap lowered, an ask policy widened or an
 * invocation ended while it resolves still reaches the call.
 */
export async function upfrontApprovalStands(
  site: ApprovedScriptCallSite,
  call: ScriptApprovalCall,
  confirmation: ScriptApprovalConfirmation
): Promise<boolean> {
  const approved = site.confirmation;
  const { details } = confirmation;
  if (
    details.type === ToolConfirmationType.McpTool &&
    (approved.type !== ToolConfirmationType.McpTool ||
      approved.serverName !== details.serverName ||
      approved.actualToolName !== details.actualToolName ||
      (approved.serverName !== undefined &&
        !mcpServerIdentityMatches(
          site.mcpServerIdentity,
          await resolveCurrentMcpServerIdentity(approved.serverName)
        )) ||
      site.mcpInvocation?.isCurrent() === false)
  ) {
    return false;
  }
  return canApproveUpfront(call, confirmation);
}

/**
 * The call the user approved upfront that a runtime nested call matches, if
 * any. A match is what lets the bridge run the call without its own prompt,
 * bound to that call's preview, so it is exact: the approved input must
 * deep-equal the call's input, key for key, and an MCP call matches only
 * while its prepared definition is still current and it runs through the
 * same client, server, tool definition, and call definition the prompt was
 * built from. A call that matches nothing takes the normal per-call
 * confirmation path; nothing here grants it anything.
 */
export function findApprovedScriptCallSite(
  approval: ScriptRunApproval | undefined,
  toolName: string,
  input: Record<string, unknown>,
  mcpInvocation?: McpPreparedInvocation
): ApprovedScriptCallSite | undefined {
  return approval?.callSites.find(
    (site) =>
      site.toolName === toolName &&
      isDeepStrictEqual(site.input, input) &&
      ((!mcpInvocation && !site.mcpInvocation) ||
        (mcpInvocation !== undefined &&
          site.mcpInvocation?.isCurrent() === true &&
          site.mcpInvocation.client === mcpInvocation.client &&
          site.mcpInvocation.serverName === mcpInvocation.serverName &&
          isDeepStrictEqual(site.mcpInvocation.tool, mcpInvocation.tool) &&
          isDeepStrictEqual(
            site.mcpInvocation.callDefinition,
            mcpInvocation.callDefinition
          )))
  );
}

/**
 * The files a nested file mutation may write, as keys for ordering the
 * writes of one Script run: each path as the executors resolve it, with the
 * entry it names and the file it leads to now (see Destination), so two
 * paths to one file share a key, and a path that cannot be resolved is its
 * own; on macOS and Windows, lowercased. That fold is a platform policy, not a
 * probe of the volume: on a case-sensitive volume there, two distinct files
 * whose names differ only in case share a key, so the later write waits for
 * the earlier one and gets a fresh prompt it did not need. A key only orders
 * calls and voids a stale upfront binding, never admits one, so a malformed
 * input yielding fewer keys is still refused by the executor's own checks.
 */
export async function fileMutationTargets(
  toolId: string,
  input: Record<string, unknown>
): Promise<string[]> {
  const foldCase =
    process.platform === 'darwin' || process.platform === 'win32';
  const keys = await Promise.all(
    fileWriteTargets(toolId, input).map(async (filePath) => {
      const resolved = resolveAgentPath(filePath);
      const destination = await peekDestination(resolved).catch(
        () => undefined
      );
      return destination
        ? [resolved, destination.entry, destination.target]
        : [resolved];
    })
  );
  return [
    ...new Set(keys.flat().map((key) => (foldCase ? key.toLowerCase() : key))),
  ];
}
