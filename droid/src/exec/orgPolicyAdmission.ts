import { raceWithAbort } from '@factory/utils/function';

import { requiresOrgPolicy } from '@/environment';
import { getAgentRuntimeScope } from '@/runtime/agent/AgentRuntimeScope';
import { OrgPolicyUnconfirmedError } from '@/runtime/agent/errors';
import { getSettingsService } from '@/services/SettingsService';

/**
 * Admission of a worker whose launch requires the organization's policy
 * confirmed and applied before any of its session's work starts.
 *
 * Whether the launch requires it is read once: when the worker is built or,
 * for a runtime built ahead of its session, when the daemon binds the
 * session that claimed it. A launch that does not require it is admitted
 * then.
 *
 * A launch that requires it is admitted by its first open, once its settings
 * hold the policy. Admitted, the worker stays admitted: a reload of the
 * running session is not checked again. A worker that has begun to stop
 * admits nothing more, and ends an open it holds without waiting out the
 * settings deadline for the policy's answer.
 */
export class OrgPolicyAdmission {
  private admitted = false;

  private readonly waiting: Array<() => void> = [];

  /** @param stopping The signal that the worker has begun to stop. */
  constructor(private readonly stopping: AbortSignal) {
    const decide = () => {
      if (!requiresOrgPolicy()) this.admitWaiting();
    };
    const scope = getAgentRuntimeScope();
    if (scope) scope.whenDaemonConnectionBound(decide);
    else decide();
  }

  /** Starts `start` once the worker is admitted. */
  whenAdmitted(start: () => void): void {
    if (this.admitted) start();
    else this.waiting.push(start);
  }

  /**
   * Runs `open` once the worker is admitted. An admitted worker gets
   * `open`'s own promise, started in the caller's run.
   */
  admit<T>(open: () => Promise<T>): Promise<T> {
    return this.admitted ? open() : this.confirmThenOpen(open);
  }

  /**
   * Opens once the settings loader holds the organization's policy as
   * authoritative for the credential and has applied it, and rejects with
   * `OrgPolicyUnconfirmedError` otherwise. A signed-out worker's
   * authoritative empty policy confirms no organization's.
   */
  private async confirmThenOpen<T>(open: () => Promise<T>): Promise<T> {
    const settings = getSettingsService();
    const manager = settings.getManager();
    let applied = false;
    let cause: unknown;
    try {
      // The content join returns at once on a cached or borrowed answer, so
      // join the authority first: a live request still in flight decides.
      applied = await raceWithAbort(
        manager
          .waitForOrgSettingsHydration()
          .then(() => settings.waitForOrgSettingsApplied()),
        this.stopping
      );
    } catch (error) {
      cause = error;
    }
    // Read in the run that opens: after the joins the worker can begin to
    // stop or be signed out and its authority retired, before this
    // continuation.
    this.stopping.throwIfAborted();
    const authority = manager.getOrgAuthoritySnapshot();
    if (
      !applied ||
      !settings.isOrgPolicyAuthoritative() ||
      authority.signedOut
    ) {
      throw new OrgPolicyUnconfirmedError(authority.authFailed, cause);
    }
    this.admitWaiting();
    return open();
  }

  private admitWaiting(): void {
    this.admitted = true;
    for (const start of this.waiting.splice(0)) start();
  }
}
