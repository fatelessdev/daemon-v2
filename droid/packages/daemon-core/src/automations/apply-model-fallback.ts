import { logWarn } from '@factory/logging';

import { resolveAutomationRunModel } from './resolve-run-model';

import type { DaemonRunAutomationResult } from '@factory/droid-sdk-core/protocol/daemon';

/**
 * Drops a configured model that does not resolve on this machine so the run
 * proceeds on the daemon default, and reports the substitution to the caller.
 *
 * Applied to both automation sources: a BYOK model can go missing from
 * settings long after the automation was created, and a computer automation's
 * model is authored elsewhere entirely.
 */
export async function applyAutomationModelFallback(
  resolved: DaemonRunAutomationResult
): Promise<DaemonRunAutomationResult> {
  // Resolved against the cwd the caller is about to launch the session in, so
  // a project-scoped `custom:*` model is not mistaken for a missing one.
  const { modelFallback } = await resolveAutomationRunModel(
    resolved.model,
    resolved.cwd
  );
  if (!modelFallback) {
    return resolved;
  }
  // The requested id is deliberately absent: a BYOK model id embeds a name the
  // user typed, and user-generated content must not reach daemon logs or
  // telemetry. The reason code is what an operator needs; the id itself
  // travels to the caller, which shows it only to the run's owner.
  logWarn(
    '[Automation] Configured model does not resolve on this machine; running on the default model',
    {
      automationId: resolved.automationId,
      reason: modelFallback.reason,
    }
  );
  // Drop the key entirely rather than setting it to undefined: downstream
  // treats a present `model` as an explicit override.
  const { model: _unresolvable, ...rest } = resolved;
  return { ...rest, modelFallback };
}
