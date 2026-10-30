import { ProcessTransport as ExecProcessTransport } from '@factory/droid-sdk-ext/node';

import { factoryExecCoreDeps } from './factory-deps';

import type { ProcessTransportSpawnOptions } from '@factory/droid-sdk-ext/node';

export class ProcessTransport extends ExecProcessTransport {
  constructor(options: ProcessTransportSpawnOptions = {}) {
    super(options, factoryExecCoreDeps);
  }
}
