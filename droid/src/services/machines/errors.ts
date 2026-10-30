import { MetaError } from '@factory/logging/errors';

import { MachineReadinessFailureReason } from '@/services/machines/enums';
import type { MachineEntry } from '@/services/machines/types';

export class MachineReadinessError extends MetaError {
  constructor(
    readonly reason: MachineReadinessFailureReason,
    readonly machineId: string,
    readonly machine?: MachineEntry,
    cause?: unknown
  ) {
    super('Remote machine is not ready', { machineId, reason, cause });
    this.name = 'MachineReadinessError';
    Object.setPrototypeOf(this, MachineReadinessError.prototype);
  }
}
