import * as Data from 'effect/Data';

import type { StreamProbeOutcome } from '@/entrypoints/doctor/types';
import type { McpToolListRejection } from '@/mcp/enums';

// Typed failures of the `droid doctor` probes.

export class ProbeTimeout extends Data.TaggedError('ProbeTimeout')<{
  readonly operation: string;
  readonly timeoutMs: number;
}> {}

/**
 * A diagnostic command that did not exit 0: `code` is its exit code (or a
 * Node error code), `signal` the signal that ended it, and `killed` means
 * doctor stopped it at its time limit.
 */
export class DiagnosticCommandError extends Data.TaggedError(
  'DiagnosticCommandError'
)<{
  readonly code?: number | string;
  readonly signal?: NodeJS.Signals;
  readonly killed: boolean;
}> {}

/** Reading the on-disk copy of a bundled binary failed. */
export class BundledBinaryInspectError extends Data.TaggedError(
  'BundledBinaryInspectError'
)<{ readonly cause: unknown }> {}

/** A native library on disk that could not be loaded. */
export class NativeLibraryLoadError extends Data.TaggedError(
  'NativeLibraryLoadError'
)<{ readonly cause: unknown }> {}

/** The nearest existing folder of a path does not allow this user to create files in it. */
export class DirectoryNotWritable extends Data.TaggedError(
  'DirectoryNotWritable'
)<{ readonly cause: unknown }> {}

/** A git command that did not run or did not exit 0; `command` is its subcommand. */
export class GitCommandError extends Data.TaggedError('GitCommandError')<{
  readonly command: string;
  readonly cause: unknown;
}> {}

/** A bundled binary on disk that did not work; `reason` is a short fact safe to show. */
export class BundledBinaryBroken extends Data.TaggedError(
  'BundledBinaryBroken'
)<{ readonly reason: string }> {}

export class DnsLookupError extends Data.TaggedError('DnsLookupError')<{
  readonly host: string;
  readonly cause: unknown;
}> {}

export class TcpConnectError extends Data.TaggedError('TcpConnectError')<{
  readonly host: string;
  readonly port: number;
  readonly cause: unknown;
}> {}

export class TlsHandshakeError extends Data.TaggedError('TlsHandshakeError')<{
  readonly host: string;
  readonly cause: unknown;
}> {}

export class LoopbackError extends Data.TaggedError('LoopbackError')<{
  readonly cause: unknown;
}> {}

export class FileReadError extends Data.TaggedError('FileReadError')<{
  readonly path: string;
  /** The errno code, e.g. `ENOENT`. */
  readonly code?: string;
  readonly cause: unknown;
}> {}

/** A PATH candidate could not be inspected for a reason other than absence. */
export class ExecutableLookupError extends Data.TaggedError(
  'ExecutableLookupError'
)<{
  readonly path: string;
  /** The errno code, e.g. `EIO`. */
  readonly code?: string;
  readonly cause: unknown;
}> {}

export class CertificateCacheParseError extends Data.TaggedError(
  'CertificateCacheParseError'
)<{ readonly path: string; readonly cause: unknown }> {}

export class SystemProxyReadError extends Data.TaggedError(
  'SystemProxyReadError'
)<{ readonly platform: string; readonly cause: unknown }> {}

export class CredentialStoreError extends Data.TaggedError(
  'CredentialStoreError'
)<{ readonly cause: unknown }> {}

export class AuthVerificationError extends Data.TaggedError(
  'AuthVerificationError'
)<{ readonly cause: unknown }> {}

export class ManagedLlmAccessError extends Data.TaggedError(
  'ManagedLlmAccessError'
)<{ readonly cause: unknown }> {}

export class BackendRequestError extends Data.TaggedError(
  'BackendRequestError'
)<{ readonly endpoint: string; readonly cause: unknown }> {}

export class ResponseBodyError extends Data.TaggedError('ResponseBodyError')<{
  readonly cause: unknown;
}> {}

/** Ends the streaming probe's event loop with its outcome. */
export class StreamSettled extends Data.TaggedError('StreamSettled')<{
  readonly outcome: StreamProbeOutcome;
}> {}

/** Ends the streaming check early with one skipped result. */
export class StreamingSkipped extends Data.TaggedError('StreamingSkipped')<{
  readonly detail: string;
}> {}

export class McpConfigReadError extends Data.TaggedError('McpConfigReadError')<{
  readonly cause: unknown;
}> {}

export class McpConnectError extends Data.TaggedError('McpConnectError')<{
  /** The hub's content-free failure class, e.g. `auth_required`. */
  readonly reason: string;
  readonly cause: unknown;
  readonly cleanupUnconfirmed?: boolean;
}> {}

export class McpToolsListError extends Data.TaggedError('McpToolsListError')<{
  readonly cause: unknown;
  /** Set when the server answered with a tools/list result it got rejected for. */
  readonly rejection?: McpToolListRejection;
}> {}

export class McpDisconnectError extends Data.TaggedError('McpDisconnectError')<{
  readonly cause: unknown;
}> {}

/** Settings could not be loaded before the auto-update decision. */
export class SettingsInitializationError extends Data.TaggedError(
  'SettingsInitializationError'
)<{ readonly cause: unknown }> {}

/** The updater's auto-update decision could not be read. */
export class AutoUpdateStatusError extends Data.TaggedError(
  'AutoUpdateStatusError'
)<{ readonly cause: unknown }> {}

export class WorkerSpawnError extends Data.TaggedError('WorkerSpawnError')<{
  readonly cause: unknown;
}> {}
