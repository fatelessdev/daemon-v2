import { EnvironmentVariable } from '@factory/environment';

import { CompressTrigger } from '@/core/enums';
import { getAgentEnvironmentVariable } from '@/runtime/agent/AgentRuntimeScope';

/**
 * The model-triggered compression arm the acting agent runs, from
 * `DROID_COMPRESS_TRIGGER`. Read from that agent's environment on every call.
 * Unset or unknown values keep today's behavior: only the threshold compresses,
 * and the model is told nothing about it.
 */
export function compressTriggerFromEnv(): CompressTrigger | undefined {
  const value = getAgentEnvironmentVariable(
    EnvironmentVariable.DROID_COMPRESS_TRIGGER
  );
  return value === CompressTrigger.Model || value === CompressTrigger.Guidance
    ? value
    : undefined;
}

/** True when `arm` is undefined or is the acting agent's arm. */
export function isArmActive(arm: CompressTrigger | undefined): boolean {
  return arm === undefined || arm === compressTriggerFromEnv();
}

/**
 * Whether the context meter announces usage crossings, from
 * `DROID_CONTEXT_METER=1`. Separate from the trigger so an eval can ablate
 * it: a model that watches its window may wrap up early.
 */
export function isContextMeterEnabled(): boolean {
  return (
    getAgentEnvironmentVariable(EnvironmentVariable.DROID_CONTEXT_METER) === '1'
  );
}
