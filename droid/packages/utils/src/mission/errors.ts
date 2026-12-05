import { MetaError } from '@factory/logging/errors';

import type { MissionMachineEditFailureReason } from './enums';
import type { MissionMachineSizeRefusalData } from './types';

/**
 * A live machine edit the orchestrator refuses. `userMessage` and `data` can
 * name user-chosen labels, so they go back to the editing client and stay out
 * of the logged message and metadata.
 */
export class MissionMachineEditError extends MetaError {
  readonly data: MissionMachineSizeRefusalData | undefined;

  constructor(
    reason: MissionMachineEditFailureReason,
    readonly userMessage: string,
    {
      data,
      ...options
    }: { cause?: unknown; data?: MissionMachineSizeRefusalData } = {}
  ) {
    super('Mission machine edit refused', { ...options, reason });
    Object.setPrototypeOf(this, MissionMachineEditError.prototype);
    this.name = 'MissionMachineEditError';
    this.data = data;
  }
}
