import { ExternalImportRequestErrorCode } from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';

import {
  IdentityProblem,
  ImporterHostKind,
  LocalComputersPolicy,
} from '../enums';
import { ExternalImportRequestFailure } from '../errors';
import { StateUnwritable } from '../state/errors';

import type { LedgerScope } from '../state/types';
import type { ImporterHost, ImporterIdentity } from '../types';

/** Refuses with `forbidden` while the `external_import` gate is off. */
export function requireGate(host: ImporterHost): void {
  if (!host.isEnabled()) {
    throw new ExternalImportRequestFailure({
      reason: ExternalImportRequestErrorCode.Forbidden,
    });
  }
}

/**
 * The checks every entry point makes before it does any work: the gate is
 * on and the host can name the signed-in user.
 */
export async function requireIdentity(
  host: ImporterHost
): Promise<ImporterIdentity> {
  requireGate(host);
  const identity = await host.identity();
  if (identity === IdentityProblem.Absent) {
    throw new ExternalImportRequestFailure({
      reason: ExternalImportRequestErrorCode.NotSignedIn,
    });
  }
  if (identity === IdentityProblem.Unavailable) {
    throw new ExternalImportRequestFailure({
      reason: ExternalImportRequestErrorCode.IdentityUnavailable,
    });
  }
  return identity;
}

/**
 * Refuses with `local_computers_disabled` while the organisation has local
 * computers switched off, and with `org_policy_unverified` while its policy
 * cannot be read. The setting governs local execution in the desktop app,
 * which the daemon serves, and leaves the terminal alone.
 */
export async function requireLocalComputersAllowed(
  host: ImporterHost
): Promise<void> {
  // The managed settings schema defines `localComputersEnabled` as: "Allows
  // Local execution in the desktop app. Unset/true allows it; CLI and BYOM
  // access are unaffected."
  if (host.kind === ImporterHostKind.Terminal) return;
  const policy = await host.localComputersPolicy();
  if (policy === LocalComputersPolicy.Allowed) return;
  throw new ExternalImportRequestFailure({
    reason:
      policy === LocalComputersPolicy.Disabled
        ? ExternalImportRequestErrorCode.LocalComputersDisabled
        : ExternalImportRequestErrorCode.OrgPolicyUnverified,
  });
}

/**
 * The checks before an entry point reads sources or changes import state:
 * those of `requireIdentity`, then the organisation's local-computers policy.
 * Reading what earlier runs recorded and cancelling a run stay open, so a run
 * admitted before the policy changed can still be seen and stopped.
 */
export async function requireAdmission(
  host: ImporterHost
): Promise<ImporterIdentity> {
  const identity = await requireIdentity(host);
  await requireLocalComputersAllowed(host);
  return identity;
}

/** The ledger an identity reads and writes; no organisation is a scope of its own. */
export function ledgerScopeOf(identity: ImporterIdentity): LedgerScope {
  return identity.organizationId === undefined
    ? { userId: identity.userId }
    : { userId: identity.userId, organizationId: identity.organizationId };
}

export function sameScope(a: LedgerScope, b: LedgerScope): boolean {
  return a.userId === b.userId && a.organizationId === b.organizationId;
}

/** Runs a request; a state file that cannot be used refuses it with `state_unwritable`. */
export async function refusingUnusableState<T>(
  work: () => Promise<T>
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof StateUnwritable)) throw error;
    // The refusal carries only `state_unwritable`; this is the one log line
    // with the state failure's own reason and code.
    logWarn(
      '[ExternalImport] Import request refused on unusable state',
      error.logFields()
    );
    throw new ExternalImportRequestFailure({
      reason: ExternalImportRequestErrorCode.StateUnwritable,
    });
  }
}
