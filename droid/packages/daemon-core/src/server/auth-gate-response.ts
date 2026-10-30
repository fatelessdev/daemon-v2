import {
  FACTORY_PROTOCOL_VERSION,
  LEGACY_FACTORY_API_VERSION,
  JSONRPC_VERSION,
} from '@factory/droid-sdk-core/protocol/droid';

import type { AuthGateResponse } from './types';
import type { JsonRpcBaseResponseFailure } from '@factory/droid-sdk-core/protocol/shared';

export function buildAuthGateResponse(
  response: AuthGateResponse
): JsonRpcBaseResponseFailure {
  return {
    jsonrpc: JSONRPC_VERSION,
    factoryApiVersion: LEGACY_FACTORY_API_VERSION,
    factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
    ...response,
  };
}

export function serializeAuthGateResponse(response: AuthGateResponse): string {
  return JSON.stringify(buildAuthGateResponse(response));
}
