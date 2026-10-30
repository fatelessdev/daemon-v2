import { z } from 'zod';

export const MigrationRecordSchema = z.object({
  sessionId: z.string().min(1),
  activatedAt: z.string().datetime(),
});

export type MigrationRecord = z.infer<typeof MigrationRecordSchema>;
