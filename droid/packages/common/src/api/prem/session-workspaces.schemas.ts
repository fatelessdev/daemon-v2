import { z } from 'zod';

/** Session-derived workspace facets, enriched by Prem from control-plane names. */
export const CloudSyncSessionWorkspacesResponseSchema = z.object({
  workspaces: z.array(
    z.object({
      /** Workspace/template id, matching a session's `selectedWorkspaceId`. */
      id: z.string(),
      /** Resolved workspace display name; falls back to `id` when unresolved. */
      name: z.string(),
    })
  ),
});

/** Read-only organization configuration; no session data crosses this boundary. */
export const PremWorkspaceNamesResponseSchema = z.object({
  names: z.record(z.string()),
});
