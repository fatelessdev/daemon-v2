import z from 'zod';

import {
  ClientType,
  SdkClientMetadataSchema,
  JsonRpcBaseRequestSchema,
  JsonRpcBaseResponseSuccessSchema,
  JsonRpcBaseResponseFailureSchema,
  JsonRpcBaseNotificationSchema,
  Platform,
} from '../../shared';
import { DAEMON_READY_MESSAGE_TYPE } from '../constants';
import { DaemonConnectionMethod, DaemonConnectionEvent } from './enums';

import type { DaemonReadyMessage } from '../types';

/**
 * Client-supplied metadata attached to the authenticate handshake.
 * Extensible: new fields can be added here without changing the
 * transport protocol. The daemon stores these on the connection
 * context and uses them for span attribution.
 */
export const DaemonConnectionMetadataSchema = z.object({
  tracing: z
    .object({
      /** Human interaction surface (e.g., 'web', 'desktop', 'cli_tui'). Absent for infrastructure callers. */
      app: z.string().optional(),
      /** Client-relative machine classification: local | ephemeral | computer. */
      machineType: z.string().optional(),
      /** Computer provider: byom | e2b. */
      machineProvider: z.string().optional(),
      /** Transport kind: ws_localhost | ws_direct | ws_relay. */
      daemonTransport: z.string().optional(),
      /** High-cardinality ID shared by all spans/logs in one root computer-connect episode. */
      connectAttemptId: z.string().optional(),
      /** Low-cardinality trigger for the root computer-connect episode. */
      connectAttemptTrigger: z.string().optional(),
    })
    .optional(),
  sdk: SdkClientMetadataSchema.optional(),
});

// Connection-level authentication schemas
export const DaemonAuthenticateRequestParamsSchema = z
  .object({
    /** WorkOS JWT access token */
    token: z.string().optional(),
    /**
     * Factory organization selected by a WorkOS client, when it differs from
     * the parent organization named by `token`. Only meaningful with `token`:
     * an API key already resolves to exactly one organization.
     */
    activeOrganizationId: z.string().optional(),
    /** Factory API key (fk-*) */
    apiKey: z.string().optional(),
    /**
     * Act-as delegation grant (`fdg-*`). Presented alongside `token` by a
     * Manager driving a session against a service-account-owned daemon. The
     * daemon verifies it against the backend (as the SA) and, on success,
     * authenticates the connection as the SA with the manager as operator.
     */
    actAsGrant: z.string().optional(),
    /**
     * Shared-session grant (`fdg-*`), presented alongside `token` by a member
     * of a shared session owned by the daemon's service account, or alongside
     * the member's own `apiKey` by a daemon copying a session there for its
     * user. Separate from `actAsGrant` so a daemon that predates scopes never
     * reads it as full act-as: it strips the unknown field and rejects the member's own token
     * as a user mismatch. The connection is limited to the grant's session and
     * a chat-only method allowlist.
     */
    sharedSessionGrant: z.string().optional(),
    /**
     * Backend-signed attribution claim, presented alongside `apiKey` by a
     * backend relay delivering a message or answer on behalf of a mapped
     * Factory user (a Slack, Teams, Google Chat, Jira, or Linear reply). It
     * grants nothing: the daemon forwards it on the whoami call that verifies
     * `apiKey` and only labels what the connection delivers in the claim's
     * session with the user the backend vouches for. A daemon that predates
     * the field strips it, and the relay's messages carry no author.
     */
    attribution: z.string().optional(),
    /** Frontend-generated connection ID for trace correlation */
    connectionId: z.string().optional(),
    /** Caller identifier for debugging (e.g., 'frontend', 'backend-v0-sessions', 'cli') */
    caller: z.string(),
    /**
     * The client names the caller on every request it sends (and omits it when
     * it has none), so the daemon mints no connection default: a request that
     * names no caller is unknown. Forwarders and per-request-stamping products
     * set it; a daemon that predates the field strips it and keeps its default.
     */
    stampsRequestAttribution: z.boolean().optional(),
    /** Client-supplied metadata for tracing and diagnostics. */
    metadata: DaemonConnectionMetadataSchema.optional(),
    /** Payload encodings this client can decode on daemon-to-client messages. */
    acceptEncodings: z.array(z.string()).optional(),
    /**
     * Requests the daemon dispatches through its normal authorized path right
     * after this authentication succeeds, answered as ordinary responses with
     * their own ids. Saves the round trip between authenticating and the
     * first requests. See `DAEMON_AUTHENTICATE_PIPELINE_METHODS`.
     */
    pipeline: z.array(JsonRpcBaseRequestSchema).max(8).optional(),
  })
  .refine((data) => data.token || data.apiKey, {
    message: 'Either token or apiKey must be provided',
  })
  .refine((data) => !data.actAsGrant || Boolean(data.token), {
    message: 'actAsGrant requires token',
  })
  .refine(
    (data) => !data.sharedSessionGrant || Boolean(data.token || data.apiKey),
    { message: 'sharedSessionGrant requires token or apiKey' }
  )
  .refine((data) => !(data.actAsGrant && data.sharedSessionGrant), {
    message: 'actAsGrant and sharedSessionGrant are mutually exclusive',
  })
  .refine(
    (data) =>
      !data.attribution ||
      (Boolean(data.apiKey) &&
        !data.token &&
        !data.actAsGrant &&
        !data.sharedSessionGrant),
    {
      message: 'attribution requires apiKey and excludes token and grants',
    }
  )
  .refine((data) => !data.activeOrganizationId || Boolean(data.token), {
    message: 'activeOrganizationId requires token',
  })
  .refine(
    (data) =>
      (data.caller === ClientType.SDK) === (data.metadata?.sdk !== undefined),
    {
      message: 'SDK callers must provide SDK metadata',
      path: ['metadata', 'sdk'],
    }
  );

export const DaemonAuthenticateRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonConnectionMethod.AUTHENTICATE),
  params: DaemonAuthenticateRequestParamsSchema,
});

export const DaemonAuthenticateResultSchema = z.object({
  userId: z.string(),
  orgId: z.string(),
  /** Selected daemon-to-client payload encoding; omitted for plain JSON. */
  encoding: z.string().optional(),
  /**
   * True when the daemon dispatched the request's `pipeline`; when absent the
   * client sends those requests itself.
   */
  pipelined: z.boolean().optional(),
  /**
   * True when the daemon applies workstream machine computer sizes: sized
   * starts, tag writes and machine edits. A daemon without it reads them
   * without their sizes, so a client refuses those writes before sending.
   */
  supportsWorkstreamMachineSizes: z.boolean().optional(),
});

export const DaemonAuthenticateResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonAuthenticateResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const DaemonLogoutRequestParamsSchema = z.object({}).strict();

export const DaemonLogoutRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonConnectionMethod.LOGOUT),
  params: DaemonLogoutRequestParamsSchema,
});

export const DaemonLogoutResultSchema = z.object({
  accepted: z.literal(true),
});

export const DaemonLogoutResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonLogoutResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// Connection status notification schemas
export const DaemonConnectionStatusNotificationParamsSchema = z.object({
  /** Whether panel requests can target a directory without changing the session cwd. */
  supportsRequestCwd: z.boolean().optional(),
  /** Whether running missions accept typed machine edits through session settings. */
  supportsMissionMachineEdits: z.boolean().optional(),
  /**
   * Whether `daemon.resolve_pull_request_statuses` takes `url` subjects and
   * answers with full pull request records.
   */
  supportsPullRequestRecords: z.boolean().optional(),
  /**
   * Whether this daemon runs on a Computer with the remote desktop installed,
   * so `daemon.desktop.ensure` can start it. Absent on older daemons.
   */
  supportsRemoteDesktop: z.boolean().optional(),
  /**
   * Whether droids this daemon launches refuse writes in side chats (btw
   * forks) at tool execution. Absent on older daemons, whose side chats can
   * write, so clients must not offer side chats there.
   */
  supportsReadOnlySideChats: z.boolean().optional(),
  /**
   * Whether shared-session members may start their own side chats here. Absent
   * on older daemons, which refuse a member's fork.
   */
  supportsSharedSessionSideChats: z.boolean().optional(),
  /**
   * Whether this daemon relays `daemon.session.report_presence` to a
   * session's other clients as `daemon.session.presence`. Absent on older
   * daemons, so clients must not read silence there as nobody viewing.
   */
  supportsSessionPresence: z.boolean().optional(),
  /**
   * Whether this daemon takes `daemon.add_message_reaction` and
   * `daemon.remove_message_reaction` and its droids report reactions. Absent
   * on older daemons, so clients must not offer reacting there.
   */
  supportsMessageReactions: z.boolean().optional(),
  /**
   * Whether shared-session members may rename the session. Absent on older
   * daemons, which refuse a member's rename, so clients must not offer it
   * there.
   */
  supportsSharedSessionRename: z.boolean().optional(),
  /**
   * Whether `add_user_message` keeps `replyTo`, so clients may offer
   * replies to an orchestrator's messages. Absent on older daemons, which
   * drop the field and would post the reply at the top level.
   */
  supportsThreadReplies: z.boolean().optional(),
  /**
   * Whether this connection may ask `daemon.list_listening_ports`. Absent on
   * older daemons, which reject the method and count the request as someone
   * using the computer, so clients must not ask there.
   */
  supportsListeningPorts: z.boolean().optional(),
  isDroidCLIInPath: z.boolean(),
  droidCLIVersion: z.string().optional(),
  /**
   * Command that runs the Droid this daemon's sessions run, for prompts that
   * have an agent run a `droid` subcommand: `droid` on PATH can be another
   * install, or absent. Quoted for the shell the agent's Execute tool uses on
   * the daemon's platform (PowerShell on Windows, a POSIX shell elsewhere), so
   * appending arguments keeps it runnable. Absent on older daemons.
   */
  droidCommand: z.string().optional(),
  homedir: z.string(),
  platform: z.nativeEnum(Platform),
  /**
   * Stable `hostId` of this daemon's Factory home (host.json). Clients use it
   * to recognize automations whose docs record this machine as the file
   * owner. Best-effort: absent when host identity cannot be resolved.
   */
  hostId: z.string().optional(),
});

export const DaemonConnectionStatusNotificationSchema =
  JsonRpcBaseNotificationSchema.extend({
    method: z.literal(DaemonConnectionEvent.CONNECTION_STATUS),
    params: DaemonConnectionStatusNotificationParamsSchema,
  });

// Inferred types
// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export type DaemonConnectionMetadata = z.infer<
  typeof DaemonConnectionMetadataSchema
>;
// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export type DaemonAuthenticateRequestParams = z.infer<
  typeof DaemonAuthenticateRequestParamsSchema
>;
// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export type DaemonAuthenticateRequest = z.infer<
  typeof DaemonAuthenticateRequestSchema
>;
// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export type DaemonAuthenticateResult = z.infer<
  typeof DaemonAuthenticateResultSchema
>;
// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export type DaemonAuthenticateResponse = z.infer<
  typeof DaemonAuthenticateResponseSchema
>;
// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export type DaemonLogoutRequestParams = z.infer<
  typeof DaemonLogoutRequestParamsSchema
>;
// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export type DaemonLogoutRequest = z.infer<typeof DaemonLogoutRequestSchema>;
// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export type DaemonLogoutResult = z.infer<typeof DaemonLogoutResultSchema>;
// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export type DaemonLogoutResponse = z.infer<typeof DaemonLogoutResponseSchema>;
// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export type DaemonConnectionStatusNotificationParams = z.infer<
  typeof DaemonConnectionStatusNotificationParamsSchema
>;
// eslint-disable-next-line factory/types-file-organization -- PLT-76: migrated from file-level disable
export type DaemonConnectionStatusNotification = z.infer<
  typeof DaemonConnectionStatusNotificationSchema
>;

const DaemonReadyMessageSchema = z.object({
  type: z.literal(DAEMON_READY_MESSAGE_TYPE),
  pid: z.number().optional(),
  version: z.string().optional(),
}) satisfies z.ZodType<DaemonReadyMessage>;

/**
 * Whether `host` names this machine's loopback interface, as a URL writes its
 * hostname (`localhost`, `127.0.0.1`, `[::1]`) or a socket writes its peer's
 * address (`::1`, `::ffff:127.0.0.1`). A URL writes an IPv4-mapped address in
 * hexadecimal: `ws://[::ffff:127.0.0.1]` has the hostname `[::ffff:7f00:1]`.
 */
export function isLoopbackHost(host: string): boolean {
  const address = host.replace(/^\[(.*)\]$/, '$1');
  return (
    address === 'localhost' ||
    address === '::1' ||
    /^(?:::ffff:)?127(?:\.\d{1,3}){3}$/.test(address) ||
    /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(address)
  );
}

/** Whether a message from a daemon child's IPC channel is its readiness announcement. */
export function isDaemonReadyMessage(
  message: unknown
): message is DaemonReadyMessage {
  return DaemonReadyMessageSchema.safeParse(message).success;
}
