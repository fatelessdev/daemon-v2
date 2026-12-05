/**
 * Shared sandbox enforcement for tool executors.
 *
 * Encapsulates the check → prompt → allow/deny → persist pattern used by
 * every file- and network-tool executor, eliminating ~20 lines of duplication
 * per tool.
 */

import { SandboxOperationType } from '@factory/droid-sdk-core/protocol/droid';
import { ToolAbortError } from '@factory/logging/errors';
import { assertNever } from '@factory/utils/errors';
import { raceWithAbort } from '@factory/utils/function';

import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { handleAllowAlways } from '@/sandbox/allowAlwaysPersistence';
import { SandboxPromptResult } from '@/sandbox/enums';
import { requestSandboxPermission } from '@/sandbox/SandboxPermissionPrompt';
import type {
  SandboxPermissionRequestFn,
  SandboxViolation,
} from '@/sandbox/types';
import { getSandboxService } from '@/services/SandboxService';
import type { CliClientToolDependencies } from '@/tools/types';

import type { MessageAuthor } from '@factory/droid-sdk-core/protocol/sessionV2';

// Serialize sandbox prompts so parallel tools don't overwrite each other's
// _pendingConfirmation slot in ToolExecutor.
interface SandboxPromptQueue {
  pending: Promise<void>;
}
const sharedPromptQueue: SandboxPromptQueue = {
  pending: Promise.resolve(),
};
const sandboxPromptQueueDescriptor = createAgentServiceDescriptor({
  name: 'SandboxPromptQueue',
  lifecycle: 'agent',
  create: (): SandboxPromptQueue => ({ pending: Promise.resolve() }),
});

/**
 * End a tool's wait with ToolAbortError when its signal aborts, regardless of
 * the signal's reason. Observe the promise even if the signal already aborted.
 */
export function untilAborted<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined
): Promise<T> {
  return raceWithAbort(promise, signal).catch((error: unknown) => {
    throw signal?.aborted ? new ToolAbortError() : error;
  });
}

/**
 * Run `fn` once every sandbox prompt queued before it in this agent has
 * settled. `fn` should recheck its violations: an earlier answer, such as
 * "Allow always", may already cover them. Aborted calls reject with
 * ToolAbortError without prompting or waiting for an unanswered prompt.
 */
export function withSandboxPromptLock<T>(
  fn: () => Promise<T>,
  signal: AbortSignal | undefined
): Promise<T> {
  const queue =
    getAgentScopedService(sandboxPromptQueueDescriptor) ?? sharedPromptQueue;
  const result = queue.pending.then(() => {
    if (signal?.aborted) throw new ToolAbortError();
    return untilAborted(fn(), signal);
  });
  // Swallow errors so the queue continues after rejections
  queue.pending = result.then(
    () => {},
    () => {}
  );
  return untilAborted(result, signal);
}

type ToolSandboxAccess = (
  | {
      allowed: true;
      /** Read paths approved once, scoped to this one tool call. */
      scopedReadPaths: string[];
    }
  | {
      allowed: false;
      message: string;
      /**
       * Whether a permission request answered with a denial, which an
       * automatic cancellation also is. False when policy or a missing prompt
       * denied the access.
       */
      permissionRequestDenied: boolean;
    }
) & {
  /** Who answered the last sandbox prompt, when the response names them. */
  respondedBy?: MessageAuthor;
};

/**
 * Ask about each of a tool call's sandbox violations in turn, persisting
 * "Allow always" answers, and stop at the first denial. Violations nobody can
 * approve (tool policy, protected paths, higher-level policy, or no prompt
 * function) are denied without asking.
 */
export async function requestToolSandboxAccess({
  toolUseId,
  toolName,
  toolInput,
  violations,
  requestPermissionFn,
  abortSignal,
}: {
  toolUseId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  violations: readonly SandboxViolation[];
  requestPermissionFn?: CliClientToolDependencies['requestPermissionFn'];
  // Required so no caller can drop its call's interrupt by omission: a
  // prompt without it outlives the batch and blocks the batch's settlement.
  abortSignal: AbortSignal | undefined;
}): Promise<ToolSandboxAccess> {
  let permissionRequestDenied = false;
  let respondedBy: MessageAuthor | undefined;
  const promptFn: SandboxPermissionRequestFn | undefined =
    requestPermissionFn &&
    (async (batch) => {
      const result = await requestPermissionFn(batch, abortSignal);
      permissionRequestDenied = !result.approvedToolIds.includes(toolUseId);
      respondedBy = result.respondedBy ?? respondedBy;
      return result;
    });
  const scopedReadPaths: string[] = [];
  for (const violation of violations) {
    permissionRequestDenied = false;
    const result = await requestSandboxPermission(
      toolUseId,
      toolName,
      toolInput,
      violation,
      promptFn
    );
    switch (result) {
      case SandboxPromptResult.Deny: {
        const target = violation.path ?? violation.domain ?? 'unknown';
        const message =
          violation.type === 'tool' || violation.promptable === false
            ? violation.message
            : violation.domain
              ? `Sandbox: network access denied to ${target}`
              : `Sandbox: ${violation.operation} denied to ${target}`;
        return {
          allowed: false,
          message,
          permissionRequestDenied,
          respondedBy,
        };
      }
      case SandboxPromptResult.AllowAlways:
        await handleAllowAlways(violation);
        break;
      case SandboxPromptResult.AllowAlwaysForExactPath:
        await handleAllowAlways(violation, true);
        break;
      case SandboxPromptResult.AllowOnce:
        break;
      default:
        return assertNever(result);
    }
    if (
      violation.operation === SandboxOperationType.Read &&
      typeof violation.path === 'string'
    ) {
      scopedReadPaths.push(violation.path);
    }
  }
  return { allowed: true, scopedReadPaths, respondedBy };
}

interface SandboxGuardContext {
  toolCallId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  abortSignal: AbortSignal | undefined;
  requestPermissionFn?: SandboxPermissionRequestFn;
}

/**
 * Enforce sandbox file-access policy. Returns a denial message string if
 * the operation is blocked, or `null` if it is allowed.
 */
export async function enforceSandboxFileAccess(
  filePath: string,
  operation: SandboxOperationType.Read | SandboxOperationType.Write,
  ctx: SandboxGuardContext
): Promise<string | null> {
  const sandboxService = getSandboxService();
  if (!sandboxService.isEnabled()) return null;

  const violation = sandboxService.checkFileAccess(filePath, operation);
  if (!violation) return null;

  const access = await withSandboxPromptLock(
    () =>
      requestToolSandboxAccess({
        toolUseId: ctx.toolCallId,
        toolName: ctx.toolName,
        toolInput: ctx.toolInput,
        violations: [violation],
        requestPermissionFn: ctx.requestPermissionFn,
        abortSignal: ctx.abortSignal,
      }),
    ctx.abortSignal
  );

  return access.allowed ? null : `Sandbox: ${operation} denied to ${filePath}`;
}

/**
 * Enforce sandbox file-access policy for a set of concrete paths. Returns the
 * first denial message string, or `null` if every path is allowed. Use this to
 * guard the exact artifacts a tool reads/writes so explicit child-path denies
 * are honored (a parent-directory check would miss them).
 */
export async function enforceSandboxFileAccessForPaths(
  filePaths: readonly string[],
  operation: SandboxOperationType.Read | SandboxOperationType.Write,
  ctx: SandboxGuardContext
): Promise<string | null> {
  for (const filePath of filePaths) {
    const denial = await enforceSandboxFileAccess(filePath, operation, ctx);
    if (denial) return denial;
  }
  return null;
}

/**
 * Enforce sandbox network-access policy. Returns a denial message string if
 * the operation is blocked, or `null` if it is allowed.
 */
export async function enforceSandboxNetworkAccess(
  url: string,
  ctx: SandboxGuardContext
): Promise<string | null> {
  const sandboxService = getSandboxService();
  if (!sandboxService.isEnabled()) return null;

  const violation = sandboxService.checkNetworkAccess(url);
  if (!violation) return null;

  const access = await withSandboxPromptLock(
    () =>
      requestToolSandboxAccess({
        toolUseId: ctx.toolCallId,
        toolName: ctx.toolName,
        toolInput: ctx.toolInput,
        violations: [violation],
        requestPermissionFn: ctx.requestPermissionFn,
        abortSignal: ctx.abortSignal,
      }),
    ctx.abortSignal
  );

  return access.allowed
    ? null
    : `Sandbox: network access denied to ${violation.domain ?? url}`;
}
