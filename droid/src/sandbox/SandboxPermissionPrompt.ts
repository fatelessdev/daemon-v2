/**
 * SandboxPermissionPrompt — handles interactive sandbox permission prompts.
 *
 * When a sandbox violation is detected (file access or network), instead of
 * immediately returning an error, this module emits a PermissionRequest via
 * AgentEventBus and blocks until the user responds with one of:
 *   - Allow once: proceed with the operation this time only
 *   - Allow always: add to user-level settings and proceed
 *   - Deny: block the operation and return an error
 *
 * For domain violations during Execute (via SRT's sandboxAskCallback), a
 * 60-second timeout auto-denies if the user doesn't respond.
 */

import { dirname } from 'path';

import {
  SandboxOperationType,
  SandboxViolationReason,
  ToolConfirmationOutcome,
  ToolConfirmationType,
  SandboxViolationType,
  type SandboxViolationConfirmationDetails,
  type ToolConfirmationInfo,
  type ToolConfirmationListItem,
} from '@factory/droid-sdk-core/protocol/droid';
import { logWarn, Metric, Metrics } from '@factory/logging';
import { OtelTracing, SpanAttribute, SpanName } from '@factory/logging/tracing';
import {
  isPathUnderEntry,
  resolveSandboxPath,
} from '@factory/runtime/settings';

import {
  getAgentScopedService,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { computeAllowAlwaysDomain } from '@/sandbox/allowAlwaysPersistence';
import { DROID_SANDBOXED_ENV } from '@/sandbox/constants';
import { SandboxDenyListKind, SandboxPromptResult } from '@/sandbox/enums';
import type {
  SandboxPermissionRequestFn,
  SandboxViolation,
} from '@/sandbox/types';
import { getChildControlChannel } from '@/sandbox/wholeProcessControlChannel';
import { getSettingsService } from '@/services/SettingsService';

// =============================================================================
// Outcome tracking
// =============================================================================

/**
 * Module-level variable to track the last sandbox prompt outcome.
 *
 * When a sandbox prompt is shown via the TUI (SandboxViolationPrompt component),
 * the selected outcome (ProceedOnce vs ProceedAlways) is stored here BEFORE the
 * onConfirm callback resolves the permission promise. This allows
 * requestSandboxPermission() to read it after the promise resolves.
 *
 * This is safe because sandbox prompts are always single-tool, sequential
 * (the executor blocks on the promise), and single-threaded (JS event loop).
 */
interface SandboxPromptState {
  activeDomainRequestFn: SandboxPermissionRequestFn | null;
  lastOutcome: ToolConfirmationOutcome | null;
  pendingDeniedDomains: string[];
}
const sharedSandboxPromptState: SandboxPromptState = {
  activeDomainRequestFn: null,
  lastOutcome: null,
  pendingDeniedDomains: [],
};
const sandboxPromptStateDescriptor = createAgentServiceDescriptor({
  name: 'SandboxPromptState',
  lifecycle: 'agent',
  create: (): SandboxPromptState => ({
    activeDomainRequestFn: null,
    lastOutcome: null,
    pendingDeniedDomains: [],
  }),
});

function getSandboxPromptState(): SandboxPromptState {
  return (
    getAgentScopedService(sandboxPromptStateDescriptor) ??
    sharedSandboxPromptState
  );
}

/**
 * Set the last sandbox prompt outcome. Called by SandboxViolationPrompt
 * before the onConfirm callback fires.
 */
export function setLastSandboxPromptOutcome(
  outcome: ToolConfirmationOutcome
): void {
  getSandboxPromptState().lastOutcome = outcome;
}

/**
 * Read and clear the last sandbox prompt outcome.
 */
function consumeLastSandboxPromptOutcome(): ToolConfirmationOutcome | null {
  const state = getSandboxPromptState();
  const outcome = state.lastOutcome;
  state.lastOutcome = null;
  return outcome;
}

// =============================================================================
// Denied domain tracking for Execute tool
// =============================================================================

/**
 * Domains denied via SRT's proxy callback during Execute tool runs.
 * The Execute tool reads and clears this after command completion to
 * append a clear sandbox denial message to the tool output.
 */
const MAX_PENDING_DENIED_DOMAINS = 100;
/**
 * Read and clear the list of domains denied during Execute.
 */
export function consumeDeniedDomains(): string[] {
  const state = getSandboxPromptState();
  const domains = state.pendingDeniedDomains;
  state.pendingDeniedDomains = [];
  return domains;
}

// =============================================================================
// Tool-approved proxy hosts
// =============================================================================

/**
 * Hosts whose in-process tool request already passed
 * enforceSandboxNetworkAccess and is still in flight. In whole-process mode the
 * same request also crosses the SRT proxy, whose allowlist never learns about
 * an allow-once decision, so without this the user is asked twice and the
 * second prompt runs inside the tool's network timeout. Process-wide because
 * the proxy callback arrives outside any agent scope.
 */
const toolApprovedProxyHosts = new Map<string, number>();

/**
 * Run `fn` while proxy permission requests for `host` reuse the approval the
 * caller already obtained. Call only after enforceSandboxNetworkAccess allowed
 * the request, and scope `fn` to that one request.
 */
export async function withToolApprovedProxyHost<T>(
  host: string,
  fn: () => Promise<T>
): Promise<T> {
  const key = host.toLowerCase();
  toolApprovedProxyHosts.set(key, (toolApprovedProxyHosts.get(key) ?? 0) + 1);
  try {
    return await fn();
  } finally {
    const remaining = (toolApprovedProxyHosts.get(key) ?? 1) - 1;
    if (remaining > 0) {
      toolApprovedProxyHosts.set(key, remaining);
    } else {
      toolApprovedProxyHosts.delete(key);
    }
  }
}

// =============================================================================
// Higher-level policy check
// =============================================================================

/**
 * Check if a violation is enforced by a higher-level policy (org, project, folder)
 * that the user cannot override. If so, the violation is auto-denied without
 * prompting — there is nothing the user can persist to avoid this prompt in the
 * future, so showing it would be noise.
 *
 * Under Section 9.4, only levels with `enabled: true` participate in policy.
 * Non-participating levels do not impose ceilings or deny-list restrictions.
 *
 * Policy rules:
 * - deny-list violations: auto-deny if the deny entry is from a participating
 *   higher level (user cannot remove it)
 * - not-allowed writes: auto-deny if a participating higher level's allowWrite
 *   ceiling excludes the target path (user's "Allow always" would be ineffective)
 * - not-allowed network: auto-deny if a participating higher level's
 *   allowedDomains ceiling excludes the target domain
 */
export function isHigherLevelPolicy(violation: SandboxViolation): boolean {
  try {
    const settingsService = getSettingsService();

    if (
      violation.type === SandboxViolationType.FilesystemWrite &&
      violation.path
    ) {
      if (violation.reason === SandboxViolationReason.DenyList) {
        return settingsService.isDenyFromParticipatingHigherLevel(
          violation.path,
          SandboxDenyListKind.Write
        );
      }
      return settingsService.isWriteBlockedByHigherCeiling(violation.path);
    }

    if (
      violation.type === SandboxViolationType.FilesystemRead &&
      violation.path
    ) {
      // Auto-deny if higher-level denyRead blocks the path AND the
      // higher-level allowRead ceiling does not include it
      return settingsService.isReadBlockedByHigherCeiling(violation.path);
    }

    if (violation.type === SandboxViolationType.Network && violation.domain) {
      return settingsService.isDomainBlockedByHigherCeiling(violation.domain);
    }

    return false;
  } catch {
    return false;
  }
}

// =============================================================================
// Permission prompt options
// =============================================================================

/**
 * Get the confirmation options for a sandbox violation prompt.
 * Options are dynamic based on violation type:
 * - File violations: shows both folder-level and file-level "Allow always" options
 * - Network violations: shows a single "Allow always" option with the domain
 *
 * Returns plain wire-shaped options (label + value): they are emitted with the
 * permission request, and remote clients only receive the schema fields, so
 * presentation (colors, prefixes) is derived by the rendering component.
 */
export function getSandboxPromptOptions(
  violation: SandboxViolation
): ToolConfirmationListItem[] {
  const options: ToolConfirmationListItem[] = [
    {
      label: 'Allow once',
      value: ToolConfirmationOutcome.ProceedOnce,
    },
  ];

  const settingsService = getSettingsService();

  if (
    violation.type === SandboxViolationType.FilesystemWrite &&
    violation.path
  ) {
    if (violation.reason === SandboxViolationReason.DenyList) {
      // Only offer removal if the entry is user-owned
      if (
        settingsService.hasUserLevelMatchingDeny(
          violation.path,
          SandboxDenyListKind.Write
        )
      ) {
        const currentDenyWrite =
          settingsService.getUserSandboxSettings()?.filesystem?.denyWrite ?? [];
        const resolvedViolationPath = resolveSandboxPath({
          rawPath: violation.path,
          cwd: getAgentWorkingDirectory(),
        });
        const matchingDenyEntry = currentDenyWrite.find((entry) =>
          isPathUnderEntry(
            resolvedViolationPath,
            resolveSandboxPath({
              rawPath: entry,
              cwd: getAgentWorkingDirectory(),
            })
          )
        );
        if (matchingDenyEntry) {
          options.push({
            label: `Remove ${matchingDenyEntry} from deny list`,
            value: ToolConfirmationOutcome.ProceedAlways,
          });
        }
      }
    } else {
      // This prompt is only shown when isHigherLevelPolicy() returned false,
      // meaning the path is within the higher-level ceiling (if any) and
      // user-level persistence can prevent this prompt in the future.
      const parentDir = dirname(violation.path);
      options.push({
        label: `Allow always (writes to ${parentDir})`,
        value: ToolConfirmationOutcome.ProceedAlways,
      });
      options.push({
        label: `Allow always (writes to ${violation.path})`,
        value: ToolConfirmationOutcome.ProceedAlwaysForExactPath,
      });
    }
  } else if (
    violation.type === SandboxViolationType.FilesystemRead &&
    violation.path
  ) {
    // This prompt is only shown when isHigherLevelPolicy() returned false,
    // meaning the path is within the higher-level allowRead ceiling (if any)
    // and user-level persistence can prevent this prompt in the future.
    const parentDir = dirname(violation.path);
    options.push({
      label: `Allow always (reads from ${parentDir})`,
      value: ToolConfirmationOutcome.ProceedAlways,
    });
    options.push({
      label: `Allow always (reads from ${violation.path})`,
      value: ToolConfirmationOutcome.ProceedAlwaysForExactPath,
    });
  } else if (
    violation.type === SandboxViolationType.Network &&
    violation.domain
  ) {
    // This prompt is only shown when isHigherLevelPolicy() returned false,
    // meaning the domain is within the higher-level ceiling (if any).
    const displayDomain = computeAllowAlwaysDomain(violation.domain);
    options.push({
      label: `Allow always (${displayDomain})`,
      value: ToolConfirmationOutcome.ProceedAlways,
    });
  } else {
    options.push({
      label: 'Allow always (add to settings)',
      value: ToolConfirmationOutcome.ProceedAlways,
    });
  }

  options.push({
    label: 'Deny',
    value: ToolConfirmationOutcome.Cancel,
  });

  return options;
}

// =============================================================================
// Build ToolConfirmationInfo for sandbox violations
// =============================================================================

/**
 * Build a ToolConfirmationInfo for a sandbox violation.
 */
export function buildSandboxViolationConfirmationInfo(
  toolUseId: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  violation: SandboxViolation
): ToolConfirmationInfo {
  const enforcedByHigherLevel = isHigherLevelPolicy(violation);
  const target = violation.path ?? violation.domain ?? 'unknown';
  const violationType = violation.type;

  let reason: string;
  switch (violationType) {
    case SandboxViolationType.FilesystemWrite:
      reason =
        violation.reason === SandboxViolationReason.DenyList
          ? 'Path is blocked by the deny write list'
          : 'Path is not in the allowed write list';
      break;
    case SandboxViolationType.FilesystemRead:
      reason = 'Path is blocked by the deny read list';
      break;
    case SandboxViolationType.Network:
      reason = 'Domain is not in the allowed domains list';
      break;
    case SandboxViolationType.Tool:
      reason = violation.message;
      break;
    default:
      reason = violation.message;
  }

  if (enforcedByHigherLevel) {
    reason += ' (enforced by higher-level policy)';
  }

  const details: Omit<SandboxViolationConfirmationDetails, 'onConfirm'> = {
    type: ToolConfirmationType.SandboxViolation,
    violatingToolName: toolName,
    target,
    operationType: violation.operation,
    violationType,
    reason,
    violationReason: violation.reason,
    isOrgDeny: enforcedByHigherLevel,
  };

  return {
    toolUseId,
    toolName,
    toolInput,
    confirmationType: ToolConfirmationType.SandboxViolation,
    details,
  };
}

// =============================================================================
// Prompt for sandbox permission (used by file tool executors)
// =============================================================================

/**
 * Prompt-outcome values that are not a user-driven SandboxPromptResult. The
 * auto-deny variants record which guard fired so the dashboard can tell a
 * non-promptable tool from a higher-level policy from a missing prompt fn.
 */
enum SandboxAutoDenyOutcome {
  Unpromptable = 'auto_deny_unpromptable',
  Policy = 'auto_deny_policy',
  NoPromptFn = 'auto_deny_no_prompt_fn',
  PromptError = 'prompt_error',
}

/** Full outcome vocabulary for SANDBOX_CLI_PERMISSION_PROMPT_COUNT. */
type SandboxPromptOutcome = SandboxPromptResult | SandboxAutoDenyOutcome;

/**
 * Resolve the sandbox permission decision without emitting metrics. The caller
 * owns emission so every path is counted exactly once.
 */
async function resolveSandboxPromptOutcome(
  toolUseId: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  violation: SandboxViolation,
  requestPermissionFn?: SandboxPermissionRequestFn
): Promise<{ result: SandboxPromptResult; outcome: SandboxPromptOutcome }> {
  // Non-promptable violations (tool policy, protected paths) always fail closed.
  if (
    violation.type === SandboxViolationType.Tool ||
    violation.promptable === false
  ) {
    return {
      result: SandboxPromptResult.Deny,
      outcome: SandboxAutoDenyOutcome.Unpromptable,
    };
  }

  // Auto-deny if enforced by higher-level policy (org, project, folder) —
  // prompting is pointless since user-level settings can't override it.
  if (isHigherLevelPolicy(violation)) {
    return {
      result: SandboxPromptResult.Deny,
      outcome: SandboxAutoDenyOutcome.Policy,
    };
  }

  // If no permission function is available, deny by default.
  if (!requestPermissionFn) {
    return {
      result: SandboxPromptResult.Deny,
      outcome: SandboxAutoDenyOutcome.NoPromptFn,
    };
  }

  const confirmationInfo = buildSandboxViolationConfirmationInfo(
    toolUseId,
    toolName,
    toolInput,
    violation
  );

  const options = getSandboxPromptOptions(violation);

  try {
    const result = await requestPermissionFn({
      toolUses: [confirmationInfo],
      options,
    });

    if (!result.approvedToolIds.includes(toolUseId)) {
      return {
        result: SandboxPromptResult.Deny,
        outcome: SandboxPromptResult.Deny,
      };
    }

    const outcome = result.outcome ?? consumeLastSandboxPromptOutcome();
    let promptResult: SandboxPromptResult;
    if (outcome === ToolConfirmationOutcome.ProceedAlways) {
      promptResult = SandboxPromptResult.AllowAlways;
    } else if (outcome === ToolConfirmationOutcome.ProceedAlwaysForExactPath) {
      promptResult = SandboxPromptResult.AllowAlwaysForExactPath;
    } else {
      promptResult = SandboxPromptResult.AllowOnce;
    }
    return { result: promptResult, outcome: promptResult };
  } catch {
    // Distinct from a user 'deny' so a prompt-plumbing regression is visible
    // on the dashboard rather than masquerading as increased user denials.
    return {
      result: SandboxPromptResult.Deny,
      outcome: SandboxAutoDenyOutcome.PromptError,
    };
  }
}

/**
 * Request sandbox permission from the user for a file/network violation.
 *
 * Returns the prompt result. The caller should:
 * - AllowOnce: proceed with the operation
 * - AllowAlways: persist to settings, then proceed
 * - Deny: return an error to the model
 *
 * @param toolUseId - The tool use ID
 * @param toolName - The tool name (e.g., 'Edit', 'Create')
 * @param toolInput - The tool input
 * @param violation - The sandbox violation details
 * @param requestPermissionFn - The permission request function (from ToolExecutionContext)
 * @returns The user's decision
 */
export async function requestSandboxPermission(
  toolUseId: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  violation: SandboxViolation,
  requestPermissionFn?: SandboxPermissionRequestFn
): Promise<SandboxPromptResult> {
  return OtelTracing.trace(SpanName.SANDBOX_ENFORCE, async (span) => {
    span.setAttributes({
      [SpanAttribute.SANDBOX_VIOLATION_TYPE]: violation.type,
      [SpanAttribute.SANDBOX_OPERATION]: violation.operation,
      // Omit the reason key entirely when absent: the attribute is documented as
      // "absent for fail-closed", so an empty string would add an ambiguous
      // value that breaks SIEM missing-vs-empty queries.
      ...(violation.reason
        ? { [SpanAttribute.SANDBOX_VIOLATION_REASON]: violation.reason }
        : {}),
      [SpanAttribute.SANDBOX_PROMPTABLE]: violation.promptable !== false,
    });

    // Track every violation that reaches enforcement, regardless of path.
    Metrics.addToCounter(Metric.SANDBOX_CLI_VIOLATION_COUNT, 1, {
      type: violation.type,
      operation: violation.operation,
      reason: violation.reason,
    });

    // Decide once, then emit the prompt-outcome counter exactly once. This keeps
    // any future early-return from silently skipping the metric.
    const { result, outcome } = await resolveSandboxPromptOutcome(
      toolUseId,
      toolName,
      toolInput,
      violation,
      requestPermissionFn
    );

    span.setAttributes({ [SpanAttribute.SANDBOX_DECISION]: outcome });
    Metrics.addToCounter(Metric.SANDBOX_CLI_PERMISSION_PROMPT_COUNT, 1, {
      outcome,
      type: violation.type,
    });

    return result;
  });
}

// =============================================================================
// Domain prompt with timeout (for SRT sandboxAskCallback)
// =============================================================================

const DOMAIN_PROMPT_TIMEOUT_MS = 60_000; // 60 seconds

type WholeProcessPermissionDecision =
  | { decision: 'deny'; errorCode?: string }
  | { decision: 'allow_once' }
  | { decision: 'allow_always'; allowPattern?: string };

function addPendingDeniedDomain(domain: string): void {
  const pendingDeniedDomains = getSandboxPromptState().pendingDeniedDomains;
  if (pendingDeniedDomains.length < MAX_PENDING_DENIED_DOMAINS) {
    pendingDeniedDomains.push(domain);
  }
}

function getWholeProcessPromptOutcome(
  decision: WholeProcessPermissionDecision
): SandboxPromptOutcome {
  if (decision.decision === 'allow_once') {
    return SandboxPromptResult.AllowOnce;
  }
  if (decision.decision === 'allow_always') {
    return SandboxPromptResult.AllowAlways;
  }
  if (decision.errorCode === 'higher_level_policy') {
    return SandboxAutoDenyOutcome.Policy;
  }
  if (decision.errorCode === 'prompt_unavailable') {
    return SandboxAutoDenyOutcome.NoPromptFn;
  }
  if (decision.errorCode === 'prompt_error') {
    return SandboxAutoDenyOutcome.PromptError;
  }
  return SandboxPromptResult.Deny;
}

/**
 * Module-level mutable delegate for domain request prompts.
 *
 * SRT's sandboxAskCallback is set once at SandboxManager.initialize() and
 * can't be updated later. But at startup, the TUI's requestPermissionFn
 * isn't available yet. We solve this with indirection: createSandboxAskCallback()
 * always returns a stable callback that delegates to this mutable reference.
 * When a session starts and requestPermissionFn becomes available,
 * setSandboxDomainRequestFn() updates the reference.
 */
/**
 * Resolve the whole-process domain decision without any span bookkeeping.
 *
 * Returning a plain decision (rather than threading a `finish`/`deny` closure
 * trio) means no future early-return can silently skip the span emit: the
 * single traced caller stamps the decision once from the returned value.
 */
async function resolveWholeProcessDomainDecision(params: {
  violation: SandboxViolation;
  domain: string;
  url: string;
}): Promise<WholeProcessPermissionDecision> {
  const { violation, domain, url } = params;

  // Auto-deny if a participating higher-level ceiling excludes this domain.
  // Uses the same target-aware check as file tool prompts (Section 9.4).
  try {
    const settingsService = getSettingsService();
    if (settingsService.isDomainBlockedByHigherCeiling(domain)) {
      return { decision: 'deny', errorCode: 'higher_level_policy' };
    }
  } catch (error) {
    // Settings service not available — fall through to normal flow.
    logWarn('[Sandbox] Failed to evaluate sandbox domain ceiling', {
      cause: error instanceof Error ? error.message : String(error),
    });
  }

  if (toolApprovedProxyHosts.has(domain.toLowerCase())) {
    return { decision: 'allow_once' };
  }
  const requestFn = getSandboxPromptState().activeDomainRequestFn;
  if (!requestFn) {
    return { decision: 'deny', errorCode: 'prompt_unavailable' };
  }

  const toolUseId = `sandbox-domain-prompt-${Date.now()}`;
  const confirmationInfo = buildSandboxViolationConfirmationInfo(
    toolUseId,
    'Execute',
    { command: `[network request to ${domain}]`, url },
    violation
  );

  const options = getSandboxPromptOptions(violation);

  // Race between user response and timeout.
  // clearTimeout ensures no late side-effects after settlement. The timeout
  // also withdraws the prompt: an open request reads as waiting on the user
  // until it is answered or aborted.
  const withdrawPrompt = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout>;
  const timeoutPromise = new Promise<{
    approvedToolIds: string[];
    outcome: ToolConfirmationOutcome;
  }>((resolve) => {
    timeoutId = setTimeout(() => {
      resolve({
        approvedToolIds: [],
        outcome: ToolConfirmationOutcome.Cancel,
      });
      withdrawPrompt.abort();
    }, DOMAIN_PROMPT_TIMEOUT_MS);
  });

  try {
    const permissionPromise = requestFn(
      {
        toolUses: [confirmationInfo],
        options,
      },
      withdrawPrompt.signal
    );

    const result = await Promise.race([permissionPromise, timeoutPromise]);
    clearTimeout(timeoutId!);

    const approved = result.approvedToolIds.includes(toolUseId);

    if (approved) {
      const outcome = result.outcome ?? consumeLastSandboxPromptOutcome();
      if (outcome === ToolConfirmationOutcome.ProceedAlways) {
        const { handleAllowAlways } =
          await import('@/sandbox/allowAlwaysPersistence');
        await handleAllowAlways(violation);
        return {
          decision: 'allow_always',
          allowPattern: computeAllowAlwaysDomain(domain),
        };
      }
      return { decision: 'allow_once' };
    }

    // Clear any stale outcome from timeout/deny path
    consumeLastSandboxPromptOutcome();
    return { decision: 'deny' };
  } catch {
    clearTimeout(timeoutId!);
    consumeLastSandboxPromptOutcome();
    return { decision: 'deny', errorCode: 'prompt_error' };
  }
}

async function requestActiveSandboxDomainPermission(params: {
  host: string;
  port: number | undefined;
}): Promise<WholeProcessPermissionDecision> {
  const { host, port } = params;
  const domain = host;
  const url =
    port === 443 || port === undefined
      ? `https://${host}`
      : `http://${host}:${port}`;

  const violation: SandboxViolation = {
    type: SandboxViolationType.Network,
    domain,
    operation: SandboxOperationType.Network,
    reason: SandboxViolationReason.NotAllowed,
    message: `Sandbox: network access to ${domain} requires approval`,
    timestamp: Date.now(),
  };

  return OtelTracing.trace(SpanName.SANDBOX_ENFORCE, async (span) => {
    // Violation type/operation/reason are constant for this span; stamp once.
    span.setAttributes({
      [SpanAttribute.SANDBOX_VIOLATION_TYPE]: violation.type,
      [SpanAttribute.SANDBOX_OPERATION]: violation.operation,
      ...(violation.reason
        ? { [SpanAttribute.SANDBOX_VIOLATION_REASON]: violation.reason }
        : {}),
    });

    const decision = await resolveWholeProcessDomainDecision({
      violation,
      domain,
      url,
    });

    if (decision.decision === 'deny') {
      addPendingDeniedDomain(domain);
    }

    // `promptable` is derivable from the outcome: only the ceiling/no-prompt-fn
    // auto-denies are non-promptable, everything else reached (or could reach)
    // the user.
    const outcome = getWholeProcessPromptOutcome(decision);
    span.setAttributes({
      [SpanAttribute.SANDBOX_PROMPTABLE]:
        outcome !== SandboxAutoDenyOutcome.Policy &&
        outcome !== SandboxAutoDenyOutcome.NoPromptFn,
      [SpanAttribute.SANDBOX_DECISION]: outcome,
    });

    return decision;
  });
}

// Whether the child control-channel handler for network permission requests has
// been registered. Registration is idempotent and one-way for the process
// lifetime: the handler always reads the live activeDomainRequestFn, so it
// fail-closes (prompt_unavailable) between sessions without being torn down.
let wholeProcessPermissionHandlerRegistered = false;

function normalizePermissionRequestPort(port: unknown): number | undefined {
  if (
    typeof port === 'number' &&
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65535
  ) {
    return port;
  }
  return undefined;
}

/**
 * Register the child-side network permission responder on the inherited control
 * channel. The supervisor originates `network_permission` requests when SRT
 * needs a domain decision; the child (which owns the TUI) resolves them here.
 * The request arrives over the control fd, which authenticates the supervisor,
 * so no token/MAC validation is required.
 */
function ensureWholeProcessPermissionBridge(): void {
  if (wholeProcessPermissionHandlerRegistered) {
    return;
  }
  if (process.env[DROID_SANDBOXED_ENV] !== '1') {
    return;
  }
  const channel = getChildControlChannel();
  if (!channel) {
    return;
  }
  wholeProcessPermissionHandlerRegistered = true;
  channel.registerHandler(
    'network_permission',
    async (payload): Promise<WholeProcessPermissionDecision> => {
      const request = payload as { host?: unknown; port?: unknown } | null;
      if (typeof request?.host !== 'string') {
        return { decision: 'deny' };
      }
      return requestActiveSandboxDomainPermission({
        host: request.host,
        port: normalizePermissionRequestPort(request.port),
      });
    }
  );
}

/**
 * Set the active domain request function for SRT's proxy callback.
 * Call with the session's requestPermissionFn when a session starts,
 * and with null when the session ends.
 */
export function setSandboxDomainRequestFn(
  fn: SandboxPermissionRequestFn | null
): void {
  getSandboxPromptState().activeDomainRequestFn = fn;
  ensureWholeProcessPermissionBridge();
}

/** Test-only reset of the one-way permission-handler registration latch. */
export function resetWholeProcessPermissionHandlerForTests(): void {
  wholeProcessPermissionHandlerRegistered = false;
}

/**
 * Create a sandbox ask callback for SRT's domain prompt system.
 *
 * Always returns a callback (never undefined). Before a session starts
 * (no activeDomainRequestFn), it auto-denies. During a session, it
 * delegates to the TUI's requestPermissionFn for interactive prompts.
 * If no response within 60 seconds, auto-denies.
 *
 * @returns A callback compatible with SRT's sandboxAskCallback signature
 */
export function createSandboxAskCallback(): (params: {
  host: string;
  port: number | undefined;
}) => Promise<boolean> {
  return async (params) => {
    const result = await requestActiveSandboxDomainPermission(params);
    return result.decision !== 'deny';
  };
}
