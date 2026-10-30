import { logWarn } from '@factory/logging';
import { SettingsManager } from '@factory/runtime/settings';
import { isCustomModelID } from '@factory/utils/llm';
import { resolveCustomModelOrFallback } from '@factory/utils/models';

import type { AutomationModelFallback } from '@factory/droid-sdk-core/protocol/daemon';

/**
 * Decides whether an automation's configured model can actually run on this
 * machine, and reports a substitution when it cannot.
 *
 * Only BYOK `custom:*` ids are checked. Their definitions live in this
 * machine's merged settings, so this process is the only one that can resolve
 * them: the backend admits a `custom:*` id on org entitlement alone and relies
 * on this check for existence. Built-in ids are left untouched — the registry
 * is compiled in, aliases resolve at send time, and entitlement is the
 * backend's call, so second-guessing them here would drop valid models.
 *
 * Returning `{ model: undefined }` makes the run fall back to the daemon's
 * default model rather than failing at send time with "Custom model
 * configuration is unavailable" after a session has already been created.
 *
 * Pass the run's `cwd` so resolution walks the same settings hierarchy the
 * session will use at send time. Without it, a `custom:*` model defined in a
 * project-scoped `.factory` under the run's working directory resolves at send
 * time but is reported unconfigured here, dropping a model that works.
 */
export async function resolveAutomationRunModel(
  model: string | undefined,
  cwd?: string
): Promise<{ model?: string; modelFallback?: AutomationModelFallback }> {
  if (!model || !isCustomModelID(model)) {
    return { model };
  }
  try {
    // A per-cwd instance resolves the project and folder levels under the
    // run's working directory; the shared instance only ever sees the daemon's
    // own cwd, which is not where the automation runs.
    const temporarySettingsManager = cwd
      ? SettingsManager.createForWorkingDirectory(cwd)
      : undefined;
    const settingsManager =
      temporarySettingsManager ?? SettingsManager.getInstance();
    try {
      // Force a fresh disk read so a model added since the daemon last resolved
      // settings is seen. Deliberately not refresh(): that also tears down the
      // folder watchers, drops the org-settings cache, and emits the global
      // settings-changed event meant for plugin install/uninstall — all of it
      // unrelated churn on what is just a scheduled run.
      settingsManager.invalidateResolvedCache();
      const settings = await settingsManager.getResolvedSettings();
      // The existence decision itself is shared: it lives next to
      // findCustomModel so every layer that rules on custom-model ids uses one
      // resolution.
      return resolveCustomModelOrFallback(
        model,
        settings.general?.customModels ?? []
      );
    } finally {
      temporarySettingsManager?.dispose();
    }
  } catch (error) {
    // A transient settings-read failure must not decide the model: both
    // callers sit on the run's critical path, before anything is created. The
    // run proceeds on the requested model and, if it really is missing, fails
    // at send time.
    //
    // The id is deliberately absent from the log: a BYOK id embeds a name the
    // user typed, and user-generated content must not reach daemon logs.
    logWarn(
      '[Automation] Failed to resolve the automation run model, using it as-is',
      {
        cause: error,
      }
    );
    return { model };
  }
}
