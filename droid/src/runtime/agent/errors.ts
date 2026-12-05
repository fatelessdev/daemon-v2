import { JsonRpcInternalErrorReason } from '@factory/droid-sdk-core/protocol/shared';
import { MetaError } from '@factory/logging/errors';
import { formatBytes } from '@factory/utils/format';

import {
  DiskAdmissionFilesystem,
  FullDiskResource,
} from '@/runtime/agent/enums';
import type {
  DiskAdmissionRefusalReading,
  DisposedAgentRuntimeScope,
} from '@/runtime/agent/types';

/**
 * Admission refusal carried unchanged through worker and daemon RPC errors.
 * Its message is what a person reads when a session cannot start, on their
 * own machine as much as on a Factory computer, so it says what was measured
 * and gives advice that holds on both. A model can read it too, as a failed
 * tool's error; a tool that knows the model is its reader gives the scoped
 * cleanup advice instead. It names no computer and no path: its
 * message is logged with the error wherever it is caught, and both are user
 * content. Its reading also travels in its metadata, which those logs carry.
 */
export class DiskAdmissionRefusedError extends MetaError {
  constructor(reading: DiskAdmissionRefusalReading) {
    super(
      `This computer is too full to start new work (${JsonRpcInternalErrorReason.HostResourcesExhausted}): ${DiskAdmissionRefusedError.describe(reading)}. Free up space on that disk, or start the work on another computer.`,
      {
        reason: JsonRpcInternalErrorReason.HostResourcesExhausted,
        source: reading.filesystem,
        type: reading.resource,
        // The shared log schema has no disk fields, so the reading goes in its
        // generic ones as two pairs that do not mix: free and total bytes in
        // size and totalCount, free and total inodes in count and limit. Here
        // limit is the disk's capacity, not a cap to stay under.
        size: reading.availBytes,
        totalCount: reading.totalBytes,
        count: reading.availInodes,
        limit: reading.totalInodes,
      }
    );
    Object.setPrototypeOf(this, DiskAdmissionRefusedError.prototype);
    this.name = 'DiskAdmissionRefusedError';
  }

  /**
   * Which of the two disks admission reads refused, and what it is short of.
   * A disk short only of inodes can show plenty of free bytes, so its byte
   * counts are left out.
   */
  private static describe({
    filesystem,
    resource,
    availBytes,
    totalBytes,
  }: DiskAdmissionRefusalReading): string {
    const holds = {
      [DiskAdmissionFilesystem.WorkingDirectory]: 'the working directory',
      [DiskAdmissionFilesystem.FactoryHome]: 'the Factory home directory',
    } satisfies Record<DiskAdmissionFilesystem, string>;
    const space = `${formatBytes(availBytes, 'en')} free of ${formatBytes(totalBytes, 'en')}`;
    const slots = 'too few free file slots (inodes)';
    const shortage = {
      [FullDiskResource.Bytes]: space,
      [FullDiskResource.Inodes]: slots,
      [FullDiskResource.BytesAndInodes]: `${space} and ${slots}`,
    } satisfies Record<FullDiskResource, string>;
    return `the disk holding ${holds[filesystem]} has ${shortage[resource]}`;
  }
}

/**
 * Refuses a session start whose launch requires the organization's policy
 * when this worker's settings could not confirm and apply it. This worker
 * has started none of the session's work, so the caller may repeat the same
 * request; a credential the policy request rejected has to be fixed first.
 */
export class OrgPolicyUnconfirmedError extends MetaError {
  constructor(
    readonly credentialRejected: boolean,
    cause?: unknown
  ) {
    super(
      credentialRejected
        ? 'The organization settings request rejected this credential, so the session was not started. If you authenticate with an API key, replace it where you configure it (for example auth.apiKey in the SDK or FACTORY_API_KEY); if you sign in, sign in again; then retry.'
        : `Organization settings could not be confirmed and applied (${JsonRpcInternalErrorReason.OrgPolicyUnconfirmed}), so the session was not started. Retry opening the session.`,
      { cause }
    );
    Object.setPrototypeOf(this, OrgPolicyUnconfirmedError.prototype);
    this.name = 'OrgPolicyUnconfirmedError';
  }
}

/**
 * Raised by work that outlives its agent. It names its scope so a process
 * handler can attribute it even when the runtime drops the async context.
 */
export class AgentRuntimeScopeDisposedError extends MetaError {
  constructor(readonly scope: DisposedAgentRuntimeScope) {
    super('Agent runtime scope is disposed');
    // MetaError's constructor forces its own prototype; reset it so the
    // uncaught-error handler's `instanceof` check can recover the scope.
    Object.setPrototypeOf(this, AgentRuntimeScopeDisposedError.prototype);
    this.name = 'AgentRuntimeScopeDisposedError';
  }
}
