import { z } from 'zod';

const optionalString = z.string().optional().catch(undefined);

/** The registry keys kept; the other keys of the file are private. */
export const RegistryFileSchema = z.object({
  sessionId: z.string(),
  cwd: optionalString,
  status: optionalString,
  kind: optionalString,
});

export const DesktopManifestFileSchema = z.object({
  cliSessionId: z.string(),
  cwd: optionalString,
  originCwd: optionalString,
  isArchived: z.boolean().optional().catch(undefined),
});
