import { z } from 'zod';

import {
  readableListSchema,
  wireRole,
} from '@factory/droid-sdk-core/protocol/shared';

import {
  OrgMcpServerNameSchema,
  OrgMcpServerWriteSchema,
} from '../../organization/mcp-servers/schemas';
import { UserMcpServerState } from './enums';

/**
 * A new user server (cloud). The organization server rules apply without
 * change: an https URL, and no headers, env, command or OAuth fields, so the
 * entry cannot hold a secret.
 */
export const CreateUserMcpServerRequestSchema = z.object({
  name: OrgMcpServerNameSchema,
  server: OrgMcpServerWriteSchema,
});

/** A new name, a new transport and URL, or both, for one entry. */
export const UpdateUserMcpServerRequestSchema = z
  .object({
    name: OrgMcpServerNameSchema.optional(),
    server: OrgMcpServerWriteSchema.optional(),
  })
  .refine((request) => request.name !== undefined || !!request.server, {
    message: 'Give a new name, a new server, or both.',
  });

/**
 * One stored entry. `server.type` is a string, not the write union, so a
 * client reads a transport that a newer host added.
 */
export const UserMcpServerSchema = wireRole(
  z.object({
    id: z.string(),
    name: z.string(),
    server: z.object({ type: z.string(), url: z.string() }),
    /** Milliseconds since the epoch. */
    createdAt: z.number(),
    /** Milliseconds since the epoch. */
    updatedAt: z.number(),
  }),
  'read'
);

/**
 * One listed entry, with what the member's catalog does with it. A state
 * this version cannot read, or none, counts as blocked, so a client never
 * offers a sign-in Prem refuses.
 */
export const UserMcpServerListEntrySchema = UserMcpServerSchema.extend({
  state: z
    .nativeEnum(UserMcpServerState)
    .catch(UserMcpServerState.BlockedByPolicy),
});

/**
 * Whether the organization lets its members add user servers (cloud).
 * Unset, or a value this version cannot read, is off. Only the caller's MCP
 * policy limits their hosts.
 */
export const UserMcpServersPolicySchema = z.object({
  enabled: z.boolean(),
});

/**
 * The caller's entries. `unreadable` lists entries this host version cannot
 * read, such as a transport a newer writer stored; they still count toward
 * `maxCount`, and the caller can remove them by id. Each list skips an item
 * it cannot parse, so one bad item does not fail the response.
 */
export const UserMcpServerListResponseSchema = z.object({
  servers: readableListSchema(UserMcpServerListEntrySchema),
  unreadable: readableListSchema(
    z.object({ id: z.string(), name: z.string() })
  ),
  maxCount: z.number().int().positive(),
  /**
   * Whether the organization lets members add user servers (cloud); off
   * refuses adds and changes. A value this version cannot read counts as
   * off, so a client does not offer an add the host refuses.
   */
  policyEnabled: z.boolean().catch(false),
});
