import { SDK_DAEMON_PROTOCOL_VERSION } from '@factory/droid-sdk-core/protocol/daemon';
import {
  SessionOrigin,
  type SessionTag,
} from '@factory/droid-sdk-core/protocol/session';
import {
  ClientType,
  formatSdkClientMetadata,
  type ClientRequestAttribution,
  type SdkClientMetadata,
} from '@factory/droid-sdk-core/protocol/shared';

/** Default request timeout in milliseconds. */
export const DEFAULT_REQUEST_TIMEOUT = 30_000;

/** Session initialization timeout in milliseconds. */
export const SESSION_INIT_TIMEOUT = 120_000;

/** How long `rewind()` waits for droid to answer, in milliseconds. */
export const REWIND_TIMEOUT = 60_000;

/** Injected at build time via tsup's `define` option. */
export const SDK_VERSION: string = process.env.SDK_VERSION || 'unknown';

export const SDK_CLIENT_METADATA = Object.freeze({
  language: 'typescript' as const,
  version: SDK_VERSION,
} satisfies SdkClientMetadata);

export const SDK_IDENTITY = formatSdkClientMetadata(SDK_CLIENT_METADATA);

/**
 * Attached to every SDK JSON-RPC request. Its `sdk` also names the protocol
 * a worker must report to serve the request; `SDK_CLIENT_METADATA` does not,
 * because `SDK_TAG` saves that object on the session.
 */
export const SDK_REQUEST_ATTRIBUTION = Object.freeze({
  client: ClientType.SDK,
  sdk: Object.freeze({
    ...SDK_CLIENT_METADATA,
    minimumProtocolVersion: SDK_DAEMON_PROTOCOL_VERSION,
  }),
  requestSurface: SessionOrigin.Sdk,
} satisfies ClientRequestAttribution);

/** Injected into every `initializeSession` call for backend tracking. */
export const SDK_TAG = Object.freeze({
  name: 'sdk' as const,
  metadata: SDK_CLIENT_METADATA,
} satisfies SessionTag);
