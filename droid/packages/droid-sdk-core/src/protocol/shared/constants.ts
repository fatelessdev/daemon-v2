/**
 * Legacy envelope field for old JSON-RPC peers - `factoryApiVersion` must be set to this value.
 *
 * @deprecated Do not change this value; use `factoryProtocolVersion` for runtime compatibility.
 */
export const LEGACY_FACTORY_API_VERSION = '1.0.0' as const;

export const JSONRPC_VERSION = '2.0' as const;

/** Authenticated external daemon ingress with no recognized product caller. Not a birth origin. */
export const DIRECT_DAEMON_REQUEST_SURFACE = 'daemon-direct';
