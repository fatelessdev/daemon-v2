/**
 * Whether Factory-bound telemetry (the /api/ingest stream, Factory traces,
 * Factory OTLP metrics, and aggregated product metrics) may leave this
 * process.
 *
 * Decided from inputs a process can read at startup (deployment aside, which
 * each pipeline still checks itself): the org `telemetry.enabled` from a
 * local org file or the cached org snapshot, then a user-level opt-out. No
 * entrypoint wires or releases anything. The answer is unknown while a
 * credentialed process has no usable org policy: no cached snapshot, a
 * snapshot not yet confirmed to belong to the current principal, or a
 * custom-URL org source. It settles once the snapshot is confirmed or the org
 * policy loads. Until then, ingest events and startup spans wait in their
 * existing buffers and product metrics defer their start; the Factory OTLP
 * metric leg is already built and drops its batches. A settled answer only
 * moves from allowed to denied, so a new opt-in applies from the next launch;
 * the one exception is a principal change, which returns an allowed answer to
 * unknown until the new org policy is known.
 */

import { hasConfiguredTokenSourceSync } from '@factory/runtime/auth';
import { loadCachedOrgTelemetrySettingsForCurrentPrincipal } from '@factory/runtime/settings/org-settings-disk-cache';
import { readStartupTelemetrySettings } from '@factory/runtime/settings/startup-telemetry';

import { getRuntimeAuthConfig } from '@/environment';
import { FactoryTelemetryConsent } from '@/telemetry/enums';

import type { TelemetrySettings } from '@factory/common/settings';

type ConsentListener = (consent: FactoryTelemetryConsent) => void;

let consent = FactoryTelemetryConsent.Unknown;
let authoritativeOrgTelemetry: TelemetrySettings | null = null;
let listeners: ConsentListener[] = [];
/**
 * The cached snapshot's org block as read under the current principal's
 * identity: `undefined` until that check succeeds, `null` when the snapshot
 * belongs to another principal.
 */
let checkedSnapshotOrg: TelemetrySettings | null | undefined;
let snapshotCheckInFlight = false;
let nextSnapshotCheckAt = 0;
/** Advanced on a principal change so checks started before it are ignored. */
let principalGeneration = 0;

/** Bounds identity lookups (an API key can need `/whoami`) while unresolved. */
const SNAPSHOT_CHECK_RETRY_MS = 1_000;
/**
 * How long a short-lived command holds its exit for consent. Past it the
 * command exits with consent unknown, which drops its trace.
 */
const CONSENT_WAIT_MS = 1_000;

function hasCredential(): boolean {
  try {
    return hasConfiguredTokenSourceSync(getRuntimeAuthConfig());
  } catch {
    // Auth config not initialized yet. Assuming a principal keeps an org
    // opt-out from being skipped; an unknown answer is re-read later.
    return true;
  }
}

function readStartupSettings(): ReturnType<
  typeof readStartupTelemetrySettings
> | null {
  try {
    return readStartupTelemetrySettings({ hasCredential: hasCredential() });
  } catch {
    // Every telemetry call reads consent, so this must not throw, and logging
    // here could re-enter it. An unreadable input leaves the answer unknown.
    return null;
  }
}

function settle(next: FactoryTelemetryConsent): void {
  const allowed =
    consent === FactoryTelemetryConsent.Unknown
      ? next !== FactoryTelemetryConsent.Unknown
      : consent === FactoryTelemetryConsent.Allowed &&
        next === FactoryTelemetryConsent.Denied;
  if (!allowed) return;
  consent = next;
  const settled = listeners;
  listeners = [];
  // Off the caller's stack: consent often settles inside a telemetry flush
  // or an exporter, which must not start or tear down pipelines mid-call.
  queueMicrotask(() => {
    for (const listener of settled) listener(next);
  });
}

function checkSnapshotPrincipal(onConfirmed: () => void): void {
  snapshotCheckInFlight = true;
  const generation = principalGeneration;
  const retryLater = () => {
    if (generation !== principalGeneration) return;
    snapshotCheckInFlight = false;
    nextSnapshotCheckAt = Date.now() + SNAPSHOT_CHECK_RETRY_MS;
  };
  loadCachedOrgTelemetrySettingsForCurrentPrincipal().then((org) => {
    if (generation !== principalGeneration) return;
    if (org === undefined) {
      retryLater();
      return;
    }
    snapshotCheckInFlight = false;
    checkedSnapshotOrg = org;
    if (org) onConfirmed();
  }, retryLater);
}

/**
 * The startup org block. A cached snapshot is replaced by the block read
 * under the current principal's identity, and withheld until then: another
 * principal's opt-in must not release telemetry before this one's org policy
 * is known.
 */
function startupOrgTelemetry(
  startup: NonNullable<ReturnType<typeof readStartupSettings>>,
  onConfirmed: () => void
): TelemetrySettings | null {
  if (!startup.orgFromSnapshot) return startup.org;
  if (checkedSnapshotOrg !== undefined) return checkedSnapshotOrg;
  if (!snapshotCheckInFlight && Date.now() >= nextSnapshotCheckAt) {
    checkSnapshotPrincipal(onConfirmed);
  }
  return null;
}

function readConsent(): FactoryTelemetryConsent {
  const startup = readStartupSettings();
  if (!startup) return FactoryTelemetryConsent.Unknown;
  const org =
    authoritativeOrgTelemetry ??
    startupOrgTelemetry(startup, () => settle(readConsent()));
  if (!org) return FactoryTelemetryConsent.Unknown;
  // An explicit org value wins, so an org can also force telemetry on.
  if (org.enabled !== undefined) {
    return org.enabled
      ? FactoryTelemetryConsent.Allowed
      : FactoryTelemetryConsent.Denied;
  }
  return startup.userEnabled === false
    ? FactoryTelemetryConsent.Denied
    : FactoryTelemetryConsent.Allowed;
}

/**
 * The current answer. While unknown, every call re-reads the startup inputs,
 * so a snapshot written by another process or a later org load settles it.
 */
export function getFactoryTelemetryConsent(): FactoryTelemetryConsent {
  if (consent === FactoryTelemetryConsent.Unknown) settle(readConsent());
  return consent;
}

/**
 * Re-read consent after a settings change. Pass the org `telemetry` block once
 * the org policy has loaded authoritatively; it then replaces the startup
 * read of the org level until the principal changes.
 */
export function refreshFactoryTelemetryConsent(
  authoritativeOrg?: TelemetrySettings
): void {
  if (authoritativeOrg) authoritativeOrgTelemetry = authoritativeOrg;
  if (consent !== FactoryTelemetryConsent.Denied) settle(readConsent());
}

/**
 * Holds Factory telemetry again after the principal changes, so the previous
 * org's permission does not cover data produced while the new org policy
 * loads: ingest events wait in their queue, and span and metric batches in
 * that interval are dropped. A denial stays.
 */
export function suspendFactoryTelemetryConsent(): void {
  principalGeneration += 1;
  authoritativeOrgTelemetry = null;
  checkedSnapshotOrg = undefined;
  snapshotCheckInFlight = false;
  nextSnapshotCheckAt = 0;
  if (consent === FactoryTelemetryConsent.Allowed) {
    consent = FactoryTelemetryConsent.Unknown;
  }
}

/**
 * Runs `listener` with the settled answer: now when it is known, otherwise
 * once it settles. A process that exits first never runs it.
 */
export function whenFactoryTelemetryConsentKnown(
  listener: ConsentListener
): void {
  const current = getFactoryTelemetryConsent();
  if (current === FactoryTelemetryConsent.Unknown) {
    listeners.push(listener);
    return;
  }
  listener(current);
}

/**
 * Resolves with the settled answer, or with unknown once `CONSENT_WAIT_MS`
 * passes first, so a short-lived command holds its exit for telemetry that
 * consent gates only briefly.
 */
export function waitForFactoryTelemetryConsent(): Promise<FactoryTelemetryConsent> {
  return new Promise((resolve) => {
    const timer = setTimeout(
      resolve,
      CONSENT_WAIT_MS,
      FactoryTelemetryConsent.Unknown
    );
    whenFactoryTelemetryConsentKnown((settled) => {
      clearTimeout(timer);
      resolve(settled);
    });
  });
}

/** Test-only: forget the settled answer, org override, snapshot check, and listeners. */
export function _resetFactoryTelemetryConsentForTests(): void {
  consent = FactoryTelemetryConsent.Unknown;
  authoritativeOrgTelemetry = null;
  listeners = [];
  checkedSnapshotOrg = undefined;
  snapshotCheckInFlight = false;
  nextSnapshotCheckAt = 0;
  principalGeneration = 0;
}
