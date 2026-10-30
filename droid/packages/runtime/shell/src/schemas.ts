import { z } from 'zod';

export const ProcessRowsSchema = z.array(
  z.tuple([
    z.coerce.number().int().positive(),
    z.coerce.number().int().nonnegative(),
    // Linux kernel threads report process group 0.
    z.coerce.number().int().nonnegative(),
    z.string(),
  ])
);

/** One `ps -A -o pid=,ppid=,pgid=,stat=` row: pid, parent pid, group, state. */
export type ProcessRow = z.infer<typeof ProcessRowsSchema>[number];
