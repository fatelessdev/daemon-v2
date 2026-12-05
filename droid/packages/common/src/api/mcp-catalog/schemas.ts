import { z } from 'zod';

import { readableListSchema } from '@factory/droid-sdk-core/protocol/shared';

import { McpCatalogCategory } from './enums';

const HttpsUrlSchema = z
  .string()
  .url()
  .refine((url) => URL.parse(url)?.protocol === 'https:');

/**
 * One remote catalog server, in the shape of a remote `RegistryServer`. It
 * carries no auth data: the vault discovers how to sign in from the server's
 * metadata when a member connects. A reader skips an entry whose transport
 * it does not know, such as one from a newer Prem. Gallery fields that do not
 * parse read as absent.
 */
export const McpCatalogEntrySchema = z.object({
  /** The `mcp.json` key; stable and never reused. */
  name: z.string().min(1),
  displayName: z.string().min(1),
  description: z.string(),
  /** Setup steps the member must do, such as an admin setting to turn on. */
  note: z.string().optional().catch(undefined),
  /** The remote arms of `McpServerBaseSchema`, so an entry is a `RegistryServer`. */
  type: z.enum(['http', 'sse']),
  url: z.string().url(),
  categories: readableListSchema(z.nativeEnum(McpCatalogCategory)),
  /** Who runs the server; the domain matches the remote host. */
  publisher: z
    .object({ name: z.string().min(1), domain: z.string().min(1) })
    .optional()
    .catch(undefined),
  /** The publisher's own documentation for the server. */
  docsUrl: z.string().url().optional().catch(undefined),
  /** The gallery's featured slot, 1 first; none on an entry not featured. */
  featuredRank: z.number().int().min(1).optional().catch(undefined),
});

/** The whole catalog; the route's ETag names its content. */
export const McpCatalogListResponseSchema = z.object({
  entries: readableListSchema(McpCatalogEntrySchema),
});

/** The rules an entry Prem serves must meet; readers parse more leniently. */
export const StrictMcpCatalogEntrySchema = McpCatalogEntrySchema.extend({
  url: HttpsUrlSchema,
  docsUrl: HttpsUrlSchema.optional(),
});
