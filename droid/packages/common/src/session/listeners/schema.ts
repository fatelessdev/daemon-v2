import { z } from 'zod';

/** One place a listener polls for events, as shown in the data flow. */
const ListenerSourceSchema = z.object({
  /** Integration or system name, such as `linear`, `sentry` or `github`. */
  kind: z.string().trim().min(1),
  /** Human-readable scope, such as a team, project or channel. */
  label: z.string().trim().min(1).optional(),
});

/**
 * `listeners/<slug>/listener.json` in a mission's shared space. The listener
 * writes it during setup and users edit it from the mission files view, so
 * unknown keys are ignored and only the id and name are required.
 */
export const ListenerConfigSchema = z.object({
  /** The listener's session id. */
  listenerId: z.string().min(1),
  name: z.string().trim().min(1),
  description: z.string().optional(),
  sources: z.array(ListenerSourceSchema).default([]),
});
export type ListenerConfig = z.infer<typeof ListenerConfigSchema>;
export type ListenerSource = z.infer<typeof ListenerSourceSchema>;

/**
 * The source item an agent was spawned for, as its listener sent it.
 * `source` and `label` copy the matching entry of the listener's `sources`.
 * Read without length limits so a stored item never stops parsing;
 * `SpawnAgent` enforces them when it writes one.
 */
export const ListenerItemSchema = z.object({
  source: z.string().trim().min(1),
  label: z.string().trim().min(1).optional(),
  id: z.string().trim().min(1),
  title: z.string().trim().min(1),
  url: z.string().trim().min(1).optional(),
  details: z.string().trim().min(1).optional(),
});
export type ListenerItem = z.infer<typeof ListenerItemSchema>;
