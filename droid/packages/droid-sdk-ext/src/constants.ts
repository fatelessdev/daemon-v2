import { SDK_WORKER_PROTOCOL_VERSION } from '@factory/droid-sdk-core/protocol/daemon';
import { SESSION_INIT_TIMEOUT as PROTOCOL_SESSION_INIT_TIMEOUT } from '@factory/droid-sdk-core/protocol/droid';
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
export const SESSION_INIT_TIMEOUT = PROTOCOL_SESSION_INIT_TIMEOUT;

/** How long `rewind()` waits for droid to answer, in milliseconds. */
export const REWIND_TIMEOUT = 60_000;

/** Injected at build time via tsup's `define` option. */
export const SDK_VERSION: string = process.env.SDK_VERSION || 'unknown';

/**
 * The first droid CLI release that reports `SDK_DAEMON_PROTOCOL_VERSION`:
 * `minimumDroidVersion` in package.json, injected at build time like
 * `SDK_VERSION`. The release gate (`assertMinimumDroidVersion`) holds it to
 * that release.
 */
export const SDK_MINIMUM_DROID_VERSION: string =
  process.env.SDK_MINIMUM_DROID_VERSION || 'unknown';

/** Where a customer reads how to install or update droid. */
export const DROID_INSTALL_URL = 'https://docs.factory.ai/droid-cli/quickstart';

/** How `connectToDaemon()` names a droid too old for this SDK and its update. */
export const REMOTE_DROID_TOO_OLD = Object.freeze({
  droid: 'The droid connectToDaemon() reached',
  update: `Update droid on the machine it runs on (${DROID_INSTALL_URL}).`,
});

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
    minimumProtocolVersion: SDK_WORKER_PROTOCOL_VERSION,
  }),
  requestSurface: SessionOrigin.Sdk,
} satisfies ClientRequestAttribution);

/** Injected into every `initializeSession` call for backend tracking. */
export const SDK_TAG = Object.freeze({
  name: 'sdk' as const,
  metadata: SDK_CLIENT_METADATA,
} satisfies SessionTag);
