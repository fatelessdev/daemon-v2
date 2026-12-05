import { EnvironmentVariable } from '@factory/environment';
import { getProcessEnvironmentVariable } from '@factory/utils/environment';

export {
  getProcessEnvironment,
  getProcessEnvironmentVariable,
  setProcessEnvironmentVariable,
} from '@factory/utils/environment';

/**
 * The launch settings overlay path (`FACTORY_RUNTIME_SETTINGS_PATH`) as the
 * overlay loader and the telemetry consent read both open it: trimmed, and
 * `null` when unset or blank.
 */
export function getRuntimeSettingsPathFromEnv(): string | null {
  const value = getProcessEnvironmentVariable(
    EnvironmentVariable.FACTORY_RUNTIME_SETTINGS_PATH
  )?.trim();
  return value || null;
}
