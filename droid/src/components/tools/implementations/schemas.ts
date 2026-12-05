import { z } from 'zod';

/** The part of a ListAgents result its row reads: how many agents it listed. */
export const ListedAgentsSchema = z.object({ agents: z.array(z.unknown()) });

/** An InterruptAgent result that found the agent idle, which carries a message. */
export const IdleInterruptSchema = z.object({ message: z.string().min(1) });

/** A MessageUser result that names the thread its post is in. */
export const ThreadPostSchema = z.object({ threadId: z.string().min(1) });
