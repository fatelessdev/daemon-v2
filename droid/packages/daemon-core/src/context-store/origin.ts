/**
 * Where a process finds the local Context API that `droid daemon` serves in
 * airgap mode: the origin the daemon advertised to the processes it starts,
 * else the daemon's default address (for `droid space` run from a shell).
 */
import { WS_SERVER_CONFIG } from '@factory/droid-sdk-core/protocol/daemon/constants';

/** Where the local Context API listens, as `http://host:port`. */
export const LOCAL_CONTEXT_API_ORIGIN_ENV = 'FACTORY_LOCAL_CONTEXT_API_ORIGIN';

export function localContextApiOrigin(): string {
  return (
    process.env[LOCAL_CONTEXT_API_ORIGIN_ENV] ??
    `http://${WS_SERVER_CONFIG.DEFAULT_HOST}:${WS_SERVER_CONFIG.DEFAULT_PROD_PORT}`
  );
}
