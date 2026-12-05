import { FactoryTelemetryConsent } from '@factory/common/shared';
import { logWarnOnce } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors';

import { hasConfiguredTokenSourceSync } from '../../../auth/src';
import { loadCachedOrgTelemetrySettingsForCurrentPrincipal } from '../orgSettingsDiskCache';
import { readStartupTelemetrySettings } from '../startupTelemetry';

import type { RuntimeAuthConfig } from '../../../auth/src';
import type { TelemetrySettings } from '@factory/common/settings';

type ConsentListener = (consent: FactoryTelemetryConsent) => void;

interface FactoryTelemetryConsentTracker {
  /**
   * The current answer. While unknown, every call re-reads the startup
   * inputs, so a snapshot written by another process or a later org load
   * settles it.
   */
  get(): FactoryTelemetryConsent;
  /**
   * Re-read consent after a settings change. Pass the org `telemetry` block
   * once the org policy has loaded authoritatively; it then replaces the
   * startup read of the org level until the principal changes.
   */
  refresh(authoritativeOrg?: TelemetrySettings): void;
  /**
   * Holds Factory telemetry again after the principal changes, so the
   * previous org's permission does not cover data produced while the new org
   * policy loads: ingest events wait in their queue, and span and metric
   * batches in that interval are dropped. A denial stays.
   */
  suspend(): void;
  /**
   * For an org policy that left with a credential the backend refuses.
   * Suspends, as for a principal change, when the org block the tracker
   * holds sets `enabled: true`. Any other block (`enabled: false`, format
   * only, none) keeps its answer, and a denial stays. Either way the cached
   * snapshot, which is that credential's, gives no permission and is not
   * checked again until the principal changes.
   */
  endOrgPermission(): void;
  /**
   * Suspends, then keeps the answer unknown until the returned release runs
   * and re-reads it, while an input of the decision is still changing: an
   * authentication change that starts before its credentials are saved, or
   * an environment still loading. Startup reads cannot settle it meanwhile:
   * one made while the credentials are still absent would allow telemetry
   * the new org disables.
   */
  hold(): () => void;
  /** Runs `listener` after every change, off the caller's stack. Returns an unsubscribe function. */
  onChange(listener: ConsentListener): () => void;
  /**
   * Runs `listener` with the settled answer: now when it is known, otherwise
   * once it settles. A process that exits first never runs it.
   */
  whenKnown(listener: ConsentListener): void;
  /**
   * Resolves with the settled answer, or with unknown once `CONSENT_WAIT_MS`
   * passes first, so a short-lived command holds its exit for telemetry that
   * consent gates only briefly.
   */
  waitFor(): Promise<FactoryTelemetryConsent>;
  /** Test-only: forget the settled answer, org override, snapshot check and refusal, holds, and listeners. */
  resetForTests(): void;
}

/** Bounds identity lookups (an API key can need `/whoami`) while unresolved. */
const SNAPSHOT_CHECK_RETRY_MS = 1_000;
/**
 * How long a short-lived command holds its exit for consent. Past it the
 * command exits with consent unknown, which drops its trace.
 */
const CONSENT_WAIT_MS = 1_000;

/**
 * Creates the tracker for whether Factory-bound telemetry may leave this
 * process: the /api/ingest stream, Factory traces and OTLP metrics,
 * aggregated product metrics, and in Desktop, Sentry. Each process creates
 * one, bound to its own auth configuration, and every pipeline reads it.
 *
 * Decided from inputs a process can read at startup (deployment aside, which
 * each pipeline still checks itself): the org `telemetry.enabled` from a
 * local org file or the cached org snapshot, then a user-level opt-out. The
 * answer is unknown while a credentialed process has no usable org policy:
 * no cached snapshot, a snapshot not yet confirmed to belong to the current
 * principal, or a custom-URL org source. It settles once the snapshot is
 * confirmed or the org policy loads. Until then, each pipeline holds or drops
 * what it would send. A settled answer only moves from allowed to denied, so
 * a new opt-in applies from the next launch; the exceptions are a principal
 * change and an org permission that ends with a refused credential, which
 * return an allowed answer to unknown until the org policy is known.
 */
export function createFactoryTelemetryConsent({
  getRuntimeAuthConfig,
}: {
  getRuntimeAuthConfig: () => Readonly<RuntimeAuthConfig>;
}): FactoryTelemetryConsentTracker {
  let consent = FactoryTelemetryConsent.Unknown;
  let authoritativeOrgTelemetry: TelemetrySettings | null = null;
  const listeners = new Set<ConsentListener>();
  /**
   * The cached snapshot's org block as read under the current principal's
   * identity: `undefined` until that check succeeds, `null` when the snapshot
   * belongs to another principal.
   */
  let checkedSnapshotOrg: TelemetrySettings | null | undefined;
  /**
   * The settings owner reported this principal's credential refused with no
   * org telemetry block kept. The cached snapshot is that credential's, and
   * its removal can lag or be undone by another process, so until the
   * principal changes it gives no permission and is not checked again. A
   * block already confirmed from it that gives none still answers.
   */
  let snapshotRefused = false;
  let snapshotCheckInFlight = false;
  let nextSnapshotCheckAt = 0;
  /** Advanced on a principal change so checks started before it are ignored. */
  let principalGeneration = 0;
  let holds = 0;

  function hasCredential(): boolean {
    try {
      return hasConfiguredTokenSourceSync(getRuntimeAuthConfig());
    } catch (error) {
      // Auth config not initialized yet. Assuming a principal keeps an org
      // opt-out from being skipped; an unknown answer is re-read later.
      logWarnOnce(
        'telemetry-consent-credential-check',
        '[telemetryConsent] Could not check for a credential; assuming one',
        { code: getErrorCode(error) }
      );
      return true;
    }
  }

  function readStartupSettings(): ReturnType<
    typeof readStartupTelemetrySettings
  > | null {
    try {
      return readStartupTelemetrySettings({ hasCredential: hasCredential() });
    } catch (error) {
      // Every telemetry call reads consent, so this must not throw. An
      // unreadable input leaves the answer unknown. Logged once, so a log that
      // reads consent again cannot recurse; code only, since the message can
      // name a path in the user's home directory.
      logWarnOnce(
        'telemetry-consent-startup-read',
        '[telemetryConsent] Could not read the telemetry settings',
        { code: getErrorCode(error) }
      );
      return null;
    }
  }

  function notify(next: FactoryTelemetryConsent): void {
    // Off the caller's stack: consent often settles inside a telemetry flush
    // or an exporter, which must not start or tear down pipelines mid-call.
    queueMicrotask(() => {
      for (const listener of [...listeners]) listener(next);
    });
  }

  function settle(next: FactoryTelemetryConsent): void {
    const allowed =
      consent === FactoryTelemetryConsent.Unknown
        ? next !== FactoryTelemetryConsent.Unknown
        : consent === FactoryTelemetryConsent.Allowed &&
          next === FactoryTelemetryConsent.Denied;
    if (!allowed) return;
    consent = next;
    notify(next);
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
   * principal's opt-in must not release telemetry before this one's org
   * policy is known.
   */
  function startupOrgTelemetry(
    startup: NonNullable<ReturnType<typeof readStartupSettings>>,
    onConfirmed: () => void
  ): TelemetrySettings | null {
    if (!startup.orgFromSnapshot) return startup.org;
    if (snapshotRefused) {
      return checkedSnapshotOrg?.enabled ? null : (checkedSnapshotOrg ?? null);
    }
    if (checkedSnapshotOrg !== undefined) return checkedSnapshotOrg;
    if (!snapshotCheckInFlight && Date.now() >= nextSnapshotCheckAt) {
      checkSnapshotPrincipal(onConfirmed);
    }
    return null;
  }

  function readConsent(): FactoryTelemetryConsent {
    if (holds > 0) return FactoryTelemetryConsent.Unknown;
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

  function get(): FactoryTelemetryConsent {
    if (consent === FactoryTelemetryConsent.Unknown) settle(readConsent());
    return consent;
  }

  function suspend(): void {
    principalGeneration += 1;
    authoritativeOrgTelemetry = null;
    snapshotRefused = false;
    checkedSnapshotOrg = undefined;
    snapshotCheckInFlight = false;
    nextSnapshotCheckAt = 0;
    if (consent !== FactoryTelemetryConsent.Allowed) return;
    consent = FactoryTelemetryConsent.Unknown;
    notify(FactoryTelemetryConsent.Unknown);
  }

  function onChange(listener: ConsentListener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function whenKnown(listener: ConsentListener): void {
    const current = get();
    if (current !== FactoryTelemetryConsent.Unknown) {
      listener(current);
      return;
    }
    const unsubscribe = onChange((next) => {
      if (next === FactoryTelemetryConsent.Unknown) return;
      unsubscribe();
      listener(next);
    });
  }

  return {
    get,
    refresh(authoritativeOrg) {
      if (authoritativeOrg) authoritativeOrgTelemetry = authoritativeOrg;
      if (consent !== FactoryTelemetryConsent.Denied) settle(readConsent());
    },
    suspend,
    endOrgPermission() {
      if ((authoritativeOrgTelemetry ?? checkedSnapshotOrg)?.enabled) suspend();
      snapshotRefused = true;
    },
    hold() {
      suspend();
      holds += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holds -= 1;
        if (consent === FactoryTelemetryConsent.Unknown) settle(readConsent());
      };
    },
    onChange,
    whenKnown,
    waitFor() {
      return new Promise((resolve) => {
        const timer = setTimeout(
          resolve,
          CONSENT_WAIT_MS,
          FactoryTelemetryConsent.Unknown
        );
        whenKnown((settled) => {
          clearTimeout(timer);
          resolve(settled);
        });
      });
    },
    resetForTests() {
      consent = FactoryTelemetryConsent.Unknown;
      authoritativeOrgTelemetry = null;
      listeners.clear();
      checkedSnapshotOrg = undefined;
      snapshotCheckInFlight = false;
      nextSnapshotCheckAt = 0;
      principalGeneration = 0;
      snapshotRefused = false;
      holds = 0;
    },
  };
}
