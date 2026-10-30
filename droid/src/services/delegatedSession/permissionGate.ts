import { ToolConfirmationOutcome } from '@factory/droid-sdk-core/protocol/droid';
import { AutonomyLevel } from '@factory/droid-sdk-core/protocol/shared';

import type {
  ResolvedPermissionResponse,
  ToolConfirmationBatch,
} from '@/agent/types';
import { getI18n } from '@/i18n';
import { DELEGATED_AUTONOMY_CAPABILITY } from '@/services/delegatedSession/constants';

/**
 * Shape returned by the delegated-session permission gate when it
 * short-circuits a tool permission request: the success return of
 * `PermissionRequestHandler.requestPermission`, so the gate can be dropped in
 * for real permission handling on mission workers and subagents. No human
 * answers a synthetic denial, so it never carries `respondedBy`.
 */
type DelegatedPermissionGateResponse = Omit<
  ResolvedPermissionResponse,
  'respondedBy'
>;

interface DelegatedPermissionGateDeps {
  /**
   * Returns true when the current session should auto-reject permission prompts
   * (e.g. read-only sessions or delegated sessions without an approver). Kept
   * as a getter — not a static value — so the gate reads fresh state each time,
   * since session tags may mutate over a session's lifetime.
   */
  shouldAutoReject: () => boolean;
}

/**
 * Short-circuit a tool permission request when the current session must not
 * forward it, either because policy requires automatic denial or because no
 * human is available to approve it. Returns a synthetic Cancel
 * PermissionResponse; the actionable, per-tool denial result the model sees is
 * produced later by `buildDelegatedDenialMessage` in ToolExecutor.
 *
 * The caller supplies `shouldAutoReject` so this gate is agnostic to *how* a
 * session is classified — most callers pass `shouldAutoRejectPermissionRequest`
 * from `./detection`, but the predicate is parameterised so tests and
 * specialized callers can plug in their own check.
 *
 * Returns null when the request should proceed to the normal permission flow
 * (sessions that should not auto-reject, or empty batches).
 */
export function maybeAutoRejectDelegatedPermission(
  batch: ToolConfirmationBatch,
  deps: DelegatedPermissionGateDeps
): DelegatedPermissionGateResponse | null {
  if (!deps.shouldAutoReject()) {
    return null;
  }

  if (batch.toolUses.length === 0) {
    return null;
  }

  return {
    outcome: ToolConfirmationOutcome.Cancel,
    approvedToolIds: [],
  };
}

/** Build the per-tool error for auto-denied delegated tools. */
export function buildDelegatedDenialMessage(args: {
  autonomyLevel: AutonomyLevel;
  toolUse: {
    name: string;
    input: Record<string, unknown>;
  };
}): string {
  const { toolUse } = args;
  const t = getI18n().t;
  const label =
    toolUse.name === 'Execute' && typeof toolUse.input.command === 'string'
      ? t('errors:agent.delegatedCommandLabel', {
          command: toolUse.input.command,
          defaultValue: 'command "{{command}}"',
        })
      : toolUse.name;
  const deniedMessage = t('errors:agent.delegatedToolDenied', {
    label,
    defaultValue:
      'Tool blocked in delegated session: {{label}} requires confirmation, but this session has no user available to approve it. Do not retry the same tool call. Try an action that does not require approval, or skip this step.',
  });
  return args.autonomyLevel === AutonomyLevel.High
    ? `${deniedMessage} ${DELEGATED_AUTONOMY_CAPABILITY}`
    : deniedMessage;
}
