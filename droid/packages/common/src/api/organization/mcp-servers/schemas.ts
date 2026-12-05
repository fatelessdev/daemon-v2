import { z } from 'zod';

import { isPostgresText } from '@factory/droid-sdk-core/protocol/shared';

import {
  ORG_MCP_SERVER_NAME_MAX_LENGTH,
  ORG_MCP_SERVER_URL_MAX_LENGTH,
} from './constants';

const refusedCredential = z
  .never({
    message:
      'Organization MCP servers cannot include headers or credentials. Members sign in to the server themselves.',
  })
  .optional();
const refusedMemberOption = z
  .never({
    message:
      'Organization MCP servers store only a transport type and URL. Members choose tool and timeout settings themselves.',
  })
  .optional();

/**
 * Fields of a local mcp.json entry that an organization server refuses
 * instead of stripping: they carry credentials or a stdio command, or they
 * are settings each member chooses. Every member receives the definition, so
 * silently dropping them would store a server that differs from the request.
 */
const REFUSED_LOCAL_FIELDS = {
  headers: refusedCredential,
  oauth: refusedCredential,
  env: refusedCredential,
  command: refusedCredential,
  args: refusedCredential,
  disabled: refusedMemberOption,
  enabledTools: refusedMemberOption,
  disabledTools: refusedMemberOption,
  timeout: refusedMemberOption,
  connectTimeout: refusedMemberOption,
};

/**
 * A name Droid keeps unchanged as an mcp.json key: `normalizeServerName` in
 * `@factory/utils/mcp` returns it as it is. The first character must also be
 * a letter or number, so a name such as `__proto__` is refused.
 */
const ORG_MCP_SERVER_NAME_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9_]*(?:-[A-Za-z0-9_]+)*$/;

/**
 * Whether a stored name is one Droid keys unchanged. Only such names are
 * listed and delivered, so the stored, delivered, and Droid keys are one
 * string.
 */
function isOrgMcpServerName(name: string): boolean {
  return (
    name.length <= ORG_MCP_SERVER_NAME_MAX_LENGTH &&
    ORG_MCP_SERVER_NAME_PATTERN.test(name)
  );
}

/** An organization server name, in the form of an mcp.json key. */
export const OrgMcpServerNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(ORG_MCP_SERVER_NAME_MAX_LENGTH)
  .regex(
    ORG_MCP_SERVER_NAME_PATTERN,
    'Use letters, numbers, dashes, or underscores. Start with a letter or number, and do not end with a dash or use two dashes in a row.'
  );

/**
 * An organization server URL. Query strings, fragments, and user info are
 * rejected because they are where tokens usually hide.
 */
const OrgMcpServerUrlSchema = z
  .string()
  .trim()
  .max(ORG_MCP_SERVER_URL_MAX_LENGTH)
  .url()
  // PostgreSQL `jsonb` cannot store NUL or an unpaired UTF-16 surrogate,
  // which the URL parser accepts in a path.
  .refine(isPostgresText, 'Use a URL without control characters.')
  .refine(
    (value) => {
      // Refinements still run after `.url()` reports an issue.
      if (!URL.canParse(value)) return true;
      const url = new URL(value);
      return (
        url.protocol === 'https:' &&
        url.username === '' &&
        url.password === '' &&
        url.search === '' &&
        url.hash === ''
      );
    },
    {
      message:
        'Use an https URL without credentials, query parameters, or a fragment.',
      // Lets a form that validates with this schema tell this rule apart.
      params: { httpsOnly: true },
    }
  );

/**
 * One organization server as written: the `type` and `url` fields of a local
 * mcp.json HTTP or SSE entry, so a supported local entry is copied without
 * translation. The fields in `REFUSED_LOCAL_FIELDS` are rejected, and any
 * other field is stripped, so neither is stored.
 */
export const OrgMcpServerWriteSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('http'),
    url: OrgMcpServerUrlSchema,
    ...REFUSED_LOCAL_FIELDS,
  }),
  z.object({
    type: z.literal('sse'),
    url: OrgMcpServerUrlSchema,
    ...REFUSED_LOCAL_FIELDS,
  }),
]);

/**
 * One stored organization server. Reads apply no write limits and drop fields
 * this version does not know, so values a newer writer accepts still parse.
 */
export const OrgMcpServerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('http'), url: z.string().min(1) }),
  z.object({ type: z.literal('sse'), url: z.string().min(1) }),
]);

const ReadableOrgMcpServersRecordSchema = z.record(
  z.string(),
  OrgMcpServerSchema
);

/**
 * The organization's MCP servers, keyed by name like the `mcpServers` map of
 * a local mcp.json. A server this version cannot read, such as a transport a
 * newer writer added or a name Droid would key differently, is skipped
 * rather than failing the whole map.
 */
export const OrgMcpServersSchema = z.preprocess(
  (value) =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).filter(
            ([name, server]) =>
              isOrgMcpServerName(name) &&
              OrgMcpServerSchema.safeParse(server).success
          )
        )
      : value,
  ReadableOrgMcpServersRecordSchema
);

/**
 * The name a server is stored under, as a change addresses it. The cap is
 * looser than the write rule, so a name a newer writer stored can still be
 * addressed.
 */
const StoredOrgMcpServerNameSchema = z.string().min(1).max(128);

/**
 * One change to the organization's MCP servers. `replace` stores `server`
 * under `nextName` in place of `name`, so it also renames. Each change
 * applies to the current stored servers, so the last write to a server wins.
 */
export const OrgMcpServerChangeSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('create'),
    name: OrgMcpServerNameSchema,
    server: OrgMcpServerWriteSchema,
  }),
  z.object({
    action: z.literal('replace'),
    name: StoredOrgMcpServerNameSchema,
    nextName: OrgMcpServerNameSchema,
    server: OrgMcpServerWriteSchema,
  }),
  z.object({
    action: z.literal('remove'),
    name: StoredOrgMcpServerNameSchema,
  }),
]);

/**
 * The managed-settings write command that changes one organization server.
 * Names travel in the body, so user-authored names stay out of request logs
 * and telemetry.
 */
export const SetOrgMcpServerRequestSchema = z.object({
  operation: z.literal('set-org-mcp-server'),
  change: OrgMcpServerChangeSchema,
});

/**
 * The organization's servers with what their editor needs beside them: the
 * most servers the host accepts, and the stored servers this version cannot
 * read, such as a transport a newer writer added. Those are left out of
 * `orgMcpServers` but still take a place toward `maxCount`, and an admin
 * can remove them.
 */
export const OrgMcpServersConfigSchema = z.object({
  orgMcpServers: OrgMcpServersSchema,
  maxCount: z.number().int().positive(),
  unreadableNames: z.array(z.string()),
});
