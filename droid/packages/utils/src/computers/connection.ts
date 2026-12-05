import {
  ComputerProviderStatus,
  ComputerProviderType,
  ComputerSource,
  ComputerStatus,
  DEFAULT_REMOTE_USER,
} from '@factory/common/api/v0/computers';
import { MetaError } from '@factory/logging/errors';

import type { Computer } from '@factory/common/api/v0/computers';

/** Recognizes current and legacy environment provenance. */
export function isEnvironmentComputerSource(
  source: { kind: ComputerSource | undefined } | undefined
): source is {
  kind: ComputerSource.Template | ComputerSource.ExecutionTemplate;
} {
  return (
    source?.kind === ComputerSource.Template ||
    source?.kind === ComputerSource.ExecutionTemplate
  );
}

/** Reads a computer's template provenance, including legacy template computers. */
export function getComputerTemplateId(
  computer: Pick<Computer, 'computerSource'> | undefined
): string | undefined {
  const source = computer?.computerSource;
  return isEnvironmentComputerSource(source) ? source.templateId : undefined;
}

/**
 * Byom-vs-managed discriminator for wire `providerType` values. Clients
 * treat `providerType` as an opaque string (the public API does not
 * enumerate managed providers); the only distinction they may draw is
 * whether a computer is BYOM or managed, via this helper.
 */
export function isByomProvider(providerType: string | undefined): boolean {
  return providerType === ComputerProviderType.Byom;
}

const GONE_PROVIDER_STATUSES: ReadonlySet<ComputerProviderStatus> = new Set([
  ComputerProviderStatus.Terminating,
  ComputerProviderStatus.Terminated,
  ComputerProviderStatus.Failed,
]);

/** Whether a computer failed or is going away, so nothing can start on it. */
export function isComputerFailedOrGone({
  status,
  providerStatus,
}: Pick<Computer, 'status' | 'providerStatus'>): boolean {
  return (
    status === ComputerStatus.Error ||
    (providerStatus != null && GONE_PROVIDER_STATUSES.has(providerStatus))
  );
}

/**
 * Minimal computer fields needed to determine connection URL.
 * This matches the shape of the Computer API type but only includes
 * the fields needed for connection decisions.
 */
interface GetComputerConnectionParams {
  /** Relay client WebSocket URL (all computers route through relay) */
  relayClientUrl?: string;
  /**
   * Provider type. Typed as `string` to match the wire schema, which keeps
   * experimental managed providers out of the public API enum; anything
   * other than `byom` is treated as managed.
   */
  providerType: string;
}

/**
 * Information about how to connect to a computer daemon.
 */
interface GetComputerConnectionResult {
  /** WebSocket URL to connect to the computer daemon */
  url: string;
  /** Whether this is a managed (non-BYOM) computer */
  isManaged: boolean;
}

/**
 * Determine the WebSocket URL and connection type for a computer.
 *
 * All computer connections route through the Factory relay.
 *
 * @param computer - Computer object with connection fields
 * @returns Connection info with URL and managed flag
 * @throws {MetaError} If computer has no relayClientUrl (not fully provisioned)
 *
 * @example
 * ```typescript
 * const { url, isManaged } = getComputerConnectionInfo(computer);
 * ```
 */
export function getComputerConnectionInfo(
  computer: GetComputerConnectionParams
): GetComputerConnectionResult {
  if (!computer.relayClientUrl) {
    throw new MetaError(
      'Computer has no connection URL — it may not be fully provisioned'
    );
  }

  return {
    url: computer.relayClientUrl,
    isManaged: !isByomProvider(computer.providerType),
  };
}

/**
 * Returns the default working directory for a BYOM or managed computer.
 */
export function getDefaultComputerWorkingDirectory(computer: {
  providerType: string;
}): string {
  return isByomProvider(computer.providerType)
    ? '~'
    : `/home/${DEFAULT_REMOTE_USER}`;
}

/**
 * Where a session starts on a computer nothing chose a folder for: its first
 * cloned repository, else its default working directory.
 */
export function getComputerStartFolder(computer: {
  providerType: string;
  clonedRepoDirectories?: readonly string[];
}): string {
  return (
    computer.clonedRepoDirectories?.[0] ??
    getDefaultComputerWorkingDirectory(computer)
  );
}

/**
 * Which of two computers on one host stands for it: an active computer beats
 * an inactive one; otherwise the lower id wins.
 */
export function isPreferredHostComputer(
  candidate: Pick<Computer, 'id' | 'status'>,
  existing: Pick<Computer, 'id' | 'status'>
): boolean {
  const candidateActive = candidate.status === ComputerStatus.Active;
  const existingActive = existing.status === ComputerStatus.Active;
  return candidateActive === existingActive
    ? candidate.id < existing.id
    : candidateActive;
}

/**
 * Build a `hostId -> computer` lookup. When a host has more than one computer,
 * an active one wins; otherwise the lowest id is kept so the choice is stable.
 *
 * Host-backed sessions persist a `hostId` that survives computer
 * unregister/re-register, while a persisted `computerId` goes stale when a host
 * re-registers. Resolving through this map recovers the current computer.
 */
export function buildComputerByHostId<
  T extends Pick<Computer, 'id' | 'hostId' | 'status'>,
>(computers: readonly T[] | undefined): Map<string, T> {
  const map = new Map<string, T>();
  for (const computer of computers ?? []) {
    if (!computer.hostId) continue;
    const existing = map.get(computer.hostId);
    if (!existing || isPreferredHostComputer(computer, existing)) {
      map.set(computer.hostId, computer);
    }
  }
  return map;
}
