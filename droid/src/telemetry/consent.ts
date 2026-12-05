/**
 * The CLI process's Factory telemetry consent, bound to its auth
 * configuration. See `@factory/runtime/settings/telemetry-consent` for how
 * the answer is decided.
 */

import { resolveStartupOrgSettingsSource } from '@factory/runtime/settings/startup-telemetry';
import { createFactoryTelemetryConsent } from '@factory/runtime/settings/telemetry-consent';

import { getRuntimeAuthConfig } from '@/environment';

import type { SettingsManager } from '@factory/runtime/settings';

export const {
  get: getFactoryTelemetryConsent,
  onChange: onFactoryTelemetryConsentChange,
  refresh: refreshFactoryTelemetryConsent,
  suspend: suspendFactoryTelemetryConsent,
  endOrgPermission: endOrgTelemetryPermission,
  whenKnown: whenFactoryTelemetryConsentKnown,
  waitFor: waitForFactoryTelemetryConsent,
  resetForTests: _resetFactoryTelemetryConsentForTests,
} = createFactoryTelemetryConsent({
  // Looked up on each read, inside the tracker's guard, rather than at import.
  getRuntimeAuthConfig: () => getRuntimeAuthConfig(),
});

/**
 * Tells `manager` the process's credential or principal changed. Only the
 * backend's org policy is read with that credential, so only a process that
 * reads its policy there has consent suspended, and before the announcement:
 * whatever reads consent during it finds it suspended. Returns whether the
 * policy is the backend's, asked once and before the reset, for the caller
 * that acts on the same answer.
 */
export function announceAuthChange(
  manager: Pick<SettingsManager, 'notifyAuthRefreshed'>
): boolean {
  const fromBackend = resolveStartupOrgSettingsSource() === 'api';
  if (fromBackend) suspendFactoryTelemetryConsent();
  manager.notifyAuthRefreshed();
  return fromBackend;
}

/**
 * Re-reads consent against `manager`'s org policy: once it has loaded
 * authoritatively, its `telemetry` block (`{}` when it sets none) replaces
 * the startup read of the org level. Read from the manager's authority
 * snapshot rather than the org level `SettingsService` caches, which can
 * lag a late authoritative load.
 */
export function refreshFactoryTelemetryConsentFrom(
  manager: Pick<
    SettingsManager,
    'isOrgPolicyAuthoritative' | 'getOrgAuthoritySnapshot'
  >
): void {
  refreshFactoryTelemetryConsent(
    manager.isOrgPolicyAuthoritative()
      ? (manager.getOrgAuthoritySnapshot().orgSettings?.general?.telemetry ??
          {})
      : undefined
  );
}
