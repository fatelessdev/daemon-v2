import type { AnnouncedSetSentinels } from '@/utils/types';

/**
 * Sentinel pair for the append-only auth-state reminders: "status" opens a
 * full-state announcement, "update" a delta against the previously announced
 * set. Deliberately not prefixes of each other.
 */
export const MCP_AUTH_SENTINELS: AnnouncedSetSentinels = {
  status: 'MCP authentication status:',
  update: 'MCP authentication update:',
};
