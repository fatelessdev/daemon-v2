import fs from 'fs';
import path from 'path';

import {
  RuntimeSettingsOrigin,
  resolveTrustedRuntimeSettingsSource,
} from '@factory/environment';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { SpanAttribute, StartupPhase } from '@factory/logging/tracing/startup';
import { expandTilde } from '@factory/runtime/shell/path-expansion';

import { setRuntimeSettingsPathOverride } from '@/environment';
import {
  clearRuntimeSettingsStartupFailure,
  setRuntimeSettingsStartupFailure,
} from '@/services/diagnostics/RuntimeSettingsFailureStore';
import { UnreadableSettingsFileError } from '@/utils/errors';
import { runBlockingStartupPhase } from '@/utils/startupTrace';

import type { Attributes } from '@opentelemetry/api';

/**
 * Where this process's Runtime overlay came from, for startup telemetry. Uses
 * the same trust predicate the settings loader enforces, so the reported
 * origin can never claim authority the loader would refuse.
 */
export function getRuntimeSettingsOrigin({
  hasExplicitSettingsFlag,
  runtimeSettingsPath,
}: {
  hasExplicitSettingsFlag: boolean;
  runtimeSettingsPath: string | null;
}): RuntimeSettingsOrigin {
  if (!runtimeSettingsPath) return RuntimeSettingsOrigin.None;
  if (hasExplicitSettingsFlag) return RuntimeSettingsOrigin.Direct;
  return resolveTrustedRuntimeSettingsSource() ?? RuntimeSettingsOrigin.Direct;
}

/** Span attributes every entrypoint records on its RuntimeSettingsPath phase. */
export function getRuntimeSettingsPhaseAttributes(
  origin: Parameters<typeof getRuntimeSettingsOrigin>[0]
): Attributes {
  return {
    [SpanAttribute.FACTORY_RUNTIME_SETTINGS_ORIGIN]:
      getRuntimeSettingsOrigin(origin),
  };
}

export async function resolveRuntimeSettingsPath(
  rawPath: string
): Promise<string> {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new MetaError('Invalid runtime settings path: value cannot be empty');
  }

  const expanded = expandTilde(trimmed);
  const resolvedPath = path.resolve(expanded);

  let stats: fs.Stats;
  try {
    stats = await fs.promises.stat(resolvedPath);
  } catch (error) {
    throw new UnreadableSettingsFileError(resolvedPath, { cause: error });
  }

  if (!stats.isFile()) {
    throw new UnreadableSettingsFileError(resolvedPath, {
      reason: 'not a regular file',
    });
  }

  try {
    await fs.promises.access(resolvedPath, fs.constants.R_OK);
  } catch (error) {
    throw new UnreadableSettingsFileError(resolvedPath, { cause: error });
  }

  // Acknowledge the path only after existence/readability checks. Deep
  // read/parse/schema validation is owned by SettingsManager's runtime-settings
  // level, the single seam that also knows the sandbox context and fails closed
  // for required overlays. Validating here would run in the root Commander
  // preAction (via loadWholeProcessSandboxBootstrapSettings) and hard-fail every
  // command, sandboxed or not.
  return resolvedPath;
}

/**
 * Runs the RuntimeSettingsPath startup phase for a non-interactive
 * entrypoint: acknowledges the overlay path, publishes it to the settings
 * loader, and records the outcome in the local diagnostics store.
 *
 * Path acknowledgement is best-effort; the sandbox fail-closed decision for a
 * required overlay is owned by SettingsManager during settings init, which
 * rethrows to abort startup.
 */
export async function runRuntimeSettingsStartupPhase({
  entrypoint,
  hasExplicitSettingsFlag,
  runtimeSettingsPathInput,
}: {
  entrypoint: 'daemon' | 'exec';
  hasExplicitSettingsFlag: boolean;
  runtimeSettingsPathInput: string | null;
}): Promise<void> {
  const phaseOptions = {
    attributes: () =>
      getRuntimeSettingsPhaseAttributes({
        hasExplicitSettingsFlag,
        runtimeSettingsPath: runtimeSettingsPathInput,
      }),
  };
  if (!runtimeSettingsPathInput) {
    // Record the phase with origin `none` so the startup trace is complete
    // even when no overlay is configured.
    await runBlockingStartupPhase(
      StartupPhase.RuntimeSettingsPath,
      () => Promise.resolve(),
      phaseOptions
    );
    return;
  }

  try {
    const resolvedRuntimeSettingsPath = await runBlockingStartupPhase(
      StartupPhase.RuntimeSettingsPath,
      () => resolveRuntimeSettingsPath(runtimeSettingsPathInput),
      phaseOptions
    );
    setRuntimeSettingsPathOverride(resolvedRuntimeSettingsPath);
    clearRuntimeSettingsStartupFailure();
    logInfo('Runtime settings overlay enabled', {
      surface: entrypoint,
      path: resolvedRuntimeSettingsPath,
    });
  } catch (error) {
    setRuntimeSettingsPathOverride(undefined);
    setRuntimeSettingsStartupFailure(
      error instanceof MetaError && typeof error.metadata?.path === 'string'
        ? error.metadata.path
        : runtimeSettingsPathInput,
      error instanceof Error ? error.message : String(error)
    );
    logWarn('Runtime settings overlay ignored', {
      surface: entrypoint,
      path: runtimeSettingsPathInput,
      cause: error,
    });
  }
}
