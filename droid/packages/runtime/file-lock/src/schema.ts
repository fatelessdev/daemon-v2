import { z } from 'zod';

/**
 * One process a lock record names, as `readHostProcess` named it. The
 * identity is absent where the recorder could not read it, as under Node
 * off Linux.
 */
const HostProcessSchema = z.object({
  pid: z.number().int().positive(),
  identity: z.string().optional(),
  seal: z
    .object({
      namespace: z.string(),
      pid: z.number().int().positive(),
      identity: z.string().optional(),
    })
    .optional(),
});

/**
 * A lock's `owner.json`, as every version that finds the lock reads it. It
 * bounds nothing, so a record a newer writer made longer still names its
 * owner (docs/api-compatibility.md).
 */
export const LockOwnerSchema = HostProcessSchema.extend({
  token: z.string(),
  // Set on every record this version writes. Without it the record predates
  // claims, so its generation has none to take; with it, `owner.json` only
  // mirrors the claim for older versions, and once the claim is gone it
  // stands for no generation.
  claimable: z.literal(true).optional(),
  /** What the holder calls itself, for whoever the lock refuses. */
  label: z.string().optional(),
  /**
   * Processes the holder started that use what the lock guards. The lock
   * outlives its holder for as long as one of them does.
   */
  dependents: z.array(HostProcessSchema).optional(),
});

export type LockOwner = z.infer<typeof LockOwnerSchema>;
