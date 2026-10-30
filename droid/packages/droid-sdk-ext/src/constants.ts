import {
  ClientType,
  formatSdkClientMetadata,
  type ClientRequestAttribution,
  type SdkClientMetadata,
} from '@factory/droid-sdk-core/protocol/shared';

import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

/** Default request timeout in milliseconds. */
export const DEFAULT_REQUEST_TIMEOUT = 30_000;

/** Session initialization timeout in milliseconds. */
export const SESSION_INIT_TIMEOUT = 120_000;

/** MCP authentication timeout in milliseconds. */
export const MCP_AUTH_TIMEOUT = 300_000;

/** Compaction timeout in milliseconds. */
export const COMPACTION_TIMEOUT = 240_000;

/** Rewind timeout in milliseconds. */
export const REWIND_TIMEOUT = 60_000;

/** Injected at build time via tsup's `define` option. */
export const SDK_VERSION: string = process.env.SDK_VERSION || 'unknown';

export const SDK_CLIENT_METADATA = Object.freeze({
  language: 'typescript' as const,
  version: SDK_VERSION,
} satisfies SdkClientMetadata);

export const SDK_IDENTITY = formatSdkClientMetadata(SDK_CLIENT_METADATA);

/** Attached to every SDK JSON-RPC request. */
export const SDK_REQUEST_ATTRIBUTION = Object.freeze({
  client: ClientType.SDK,
  sdk: SDK_CLIENT_METADATA,
} satisfies ClientRequestAttribution);

/** Injected into every `initializeSession` call for backend tracking. */
export const SDK_TAG = Object.freeze({
  name: 'sdk' as const,
  metadata: SDK_CLIENT_METADATA,
} satisfies SessionTag);
