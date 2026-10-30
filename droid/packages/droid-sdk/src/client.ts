import { DroidClient as ExecDroidClient } from '@factory/droid-sdk-ext/node';

import { ConnectionError, ProcessExitError, ProtocolError } from './errors';
import { factoryExecCoreDeps } from './factory-deps';

import type { DroidClientOptions } from '@factory/droid-sdk-core/protocol/droid';

export class DroidClient extends ExecDroidClient {
  constructor(options: DroidClientOptions) {
    super(options, factoryExecCoreDeps);
  }
}

/**
 * A request that never reached the droid because its process or transport was
 * gone, so a respawned client can take it. A send on a closed transport
 * surfaces as a ProtocolError caused by the ConnectionError.
 */
export function isDroidClientSendFailure(error: unknown): boolean {
  const failure = error instanceof ProtocolError ? error.cause : error;
  return (
    failure instanceof ConnectionError || failure instanceof ProcessExitError
  );
}
