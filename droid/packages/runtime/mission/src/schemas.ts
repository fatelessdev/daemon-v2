import { z } from 'zod';

/**
 * One agent as its orchestrator recorded it on its own machine. The server
 * stores no session titles for an organization that turns them off, so this
 * is where the agent's name survives. Archive state stays the server's.
 * Unknown keys pass through, so a record a newer CLI wrote keeps its fields
 * when an older one saves it back.
 */
export const MissionAgentRosterRecordSchema = z
  .object({
    /** The title the orchestrator last set or saw listed. */
    title: z.string(),
    /**
     * Titles the orchestrator replaced since the roster last showed its own,
     * which a listing may still show until Cloud Sync catches up.
     */
    previousTitles: z.array(z.string()).optional(),
    /** Set once a person renamed the agent; the orchestrator keeps their title. */
    renamedByUser: z.literal(true).optional(),
    /**
     * A title RenameAgent asked the agent's machine for without learning the
     * outcome, as when the connection dropped mid-call: the agent showing it
     * means the rename landed, not that a person renamed it.
     */
    pendingTitle: z.string().optional(),
    /**
     * The title a person renamed the agent from on another machine, set until
     * the orchestrator is told of the rename.
     */
    unannouncedRenameFrom: z.string().optional(),
    /** Epoch ms. Absent for agents recorded before spawns were. */
    spawnedAt: z.number().optional().catch(undefined),
    /**
     * The custom instructions of the agent profile the workstream runs as,
     * set until they are stored on the agent. SpawnAgent stores them ahead of
     * the agent's prompt; a spawn that stopped before then leaves them for
     * the next message the orchestrator sends the agent.
     */
    owedProfileInstructions: z.string().optional().catch(undefined),
  })
  .passthrough();

/** Records are read one by one, so one unreadable record costs only itself. */
export const MissionAgentRosterFileSchema = z.object({
  version: z.number(),
  agents: z.record(z.string(), z.unknown()),
});
