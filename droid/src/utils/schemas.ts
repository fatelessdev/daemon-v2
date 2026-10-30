import { z } from 'zod';

export const AgentBrowserTabBindingSchema = z.object({
  targetId: z.string(),
  pinned: z.boolean().optional(),
});

export const DesktopTabCapabilitySchema = z.object({
  'Factory-Tab-Lifecycle': z.boolean().optional(),
});
