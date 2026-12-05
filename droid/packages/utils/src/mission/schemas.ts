import { z } from 'zod';

import { MissionMachineComputerSizeSchema } from '@factory/droid-sdk-core/protocol/session';

import { MISSION_MACHINE_SIZE_TAKEN } from './constants';
import { MissionMachineSizeConflictRole } from './enums';

/**
 * The JSON-RPC error `data` of a refused machine edit whose computer size
 * another listed machine of the same environment already uses, so a client
 * can word the refusal by the clashing machine's role. `size` is absent when
 * both are unsized; read `label` as optional.
 */
export const MissionMachineSizeRefusalDataSchema = z.object({
  reason: z.literal(MISSION_MACHINE_SIZE_TAKEN),
  label: z.string().optional(),
  clashLabel: z.string(),
  clashRole: z.enum([
    MissionMachineSizeConflictRole.Default,
    MissionMachineSizeConflictRole.Additional,
  ]),
  size: MissionMachineComputerSizeSchema.optional(),
});
