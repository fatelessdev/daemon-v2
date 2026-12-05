import { z } from 'zod';

import { AgentTurnCompletionReason } from '@factory/droid-sdk-core/protocol/droid';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import { MAX_MESSAGE_MENTIONS } from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  tolerantPinnedOptional,
  wireRole,
} from '@factory/droid-sdk-core/protocol/shared';

import { DelegationSurface } from '../../integrations/delegations/enums';
import { DroidExecutionStatus } from '../../session/enums';
import {
  CODE_CHANNEL_DIFF_MAX_BYTES,
  REMOTE_DELEGATION_USER_MESSAGE_MAX_ATTACHMENTS,
  REMOTE_DELEGATION_USER_MESSAGE_MAX_CHARS,
} from './constants';
import {
  RemoteDelegationAttachmentType,
  RemoteDelegationEventKind,
} from './enums';

/** Locally discovered display context, never a raw remote or checkout path. */
export const CodeChannelRepositorySchema = z.object({
  name: z.string().min(1).max(128),
  url: z.string().url().max(2048).optional(),
  branch: z.string().min(1).max(128).optional(),
});

/** Machine-local selection. The generation fences snapshots from old selections. */
export const CodeChannelDiffConfigSchema = z.object({
  configurationId: z.string().uuid(),
  channelId: z.string().min(1).max(128),
  repositoryPath: z.string().min(1).max(4096).optional(),
  baseBranch: z.string().min(1).max(255).optional(),
  repository: CodeChannelRepositorySchema.optional(),
});

export type CodeChannelDiffConfig = z.infer<typeof CodeChannelDiffConfigSchema>;

/** Complete patches only. Other statuses never carry file content. */
export const RemoteDelegationDiffEventSchema = z.object({
  kind: z.literal(RemoteDelegationEventKind.CodeChannelDiff),
  configurationId: z.string().uuid(),
  channelId: z.string().min(1).max(128),
  repository: CodeChannelRepositorySchema.optional(),
  snapshot: z.discriminatedUnion('status', [
    z.object({
      status: z.literal('ready'),
      content: z
        .string()
        .min(1)
        .max(CODE_CHANNEL_DIFF_MAX_BYTES)
        .refine(
          (value) =>
            new TextEncoder().encode(value).byteLength <=
            CODE_CHANNEL_DIFF_MAX_BYTES
        ),
      baseBranch: z.string().max(255),
      headBranch: z.string().max(255).optional(),
    }),
    z.object({
      status: z.enum([
        'empty',
        'unavailable',
        'incomplete',
        'stale',
        'blocked',
      ]),
    }),
  ]),
});

export type RemoteDelegationDiffEvent = z.infer<
  typeof RemoteDelegationDiffEventSchema
>;

/**
 * The session created a pull request (its created-PR session artifact). Sent
 * once per newly created PR. Backends that predate it reject the kind with a
 * 400, which the daemon only logs.
 */
export const RemoteDelegationPullRequestCreatedEventSchema = wireRole(
  z.object({
    kind: z.literal(RemoteDelegationEventKind.PullRequestCreated),
    url: z.string().url().max(2048),
  }),
  'write'
);

export type RemoteDelegationPullRequestCreatedEvent = z.infer<
  typeof RemoteDelegationPullRequestCreatedEventSchema
>;

/**
 * A prompt a person typed in a Factory client into a delegation's session,
 * for surface sync to mirror into the delegation's conversation. It carries
 * the text as typed, before skills or commands expand it, and only the type
 * and name of each attachment, never its data. `author` is absent when the
 * account the session runs as typed it. `mentions` are the members the
 * stored message mentions as `@name` in `text`; a malformed list is dropped
 * rather than refusing the prompt. The daemon sends it only while the
 * backend reports surface sync on for the session. Backends that predate it
 * reject the kind with a 400, which the daemon only logs.
 */
export const RemoteDelegationUserMessageEventSchema = wireRole(
  z.object({
    kind: z.literal(RemoteDelegationEventKind.UserMessage),
    messageId: z.string().min(1).max(256),
    text: z.string().max(REMOTE_DELEGATION_USER_MESSAGE_MAX_CHARS),
    author: z
      .object({
        userId: z.string().min(1).max(256),
        name: z.string().max(256).optional(),
      })
      .optional(),
    mentions: tolerantPinnedOptional(
      z
        .array(
          z.object({
            userId: z.string().min(1).max(256),
            name: z.string().min(1).max(256),
          })
        )
        .max(MAX_MESSAGE_MENTIONS)
        .optional()
    ),
    attachments: z
      .array(
        z.object({
          type: z.nativeEnum(RemoteDelegationAttachmentType),
          name: z.string().max(512).optional(),
          mediaType: z.string().max(255).optional(),
        })
      )
      .max(REMOTE_DELEGATION_USER_MESSAGE_MAX_ATTACHMENTS)
      .optional(),
  }),
  'write'
);

export type RemoteDelegationUserMessageEvent = z.infer<
  typeof RemoteDelegationUserMessageEventSchema
>;

/**
 * Confirms the daemon-side session exists and is live. Carries no payload:
 * the envelope's `sessionId` is the fact being reported.
 */
const RemoteDelegationSessionStartedEventSchema = z.object({
  kind: z.literal(RemoteDelegationEventKind.SessionStarted),
});

export type RemoteDelegationSessionStartedEvent = z.infer<
  typeof RemoteDelegationSessionStartedEventSchema
>;

const RemoteDelegationDroidMessageEventSchema = z.object({
  kind: z.literal(RemoteDelegationEventKind.DroidMessage),
  message: z
    .object({
      id: z.string(),
      createdAt: z
        .number()
        .min(-Number.MAX_VALUE)
        .max(Number.MAX_VALUE)
        .describe(
          'Unix timestamp, in milliseconds, when the message was created, as a finite number.'
        ),
    })
    .passthrough(),
});

const RemoteDelegationDroidStatusEventSchema = z.object({
  kind: z.literal(RemoteDelegationEventKind.DroidStatus),
  status: z.nativeEnum(DroidExecutionStatus),
});

export type RemoteDelegationDroidStatusEvent = z.infer<
  typeof RemoteDelegationDroidStatusEventSchema
>;

/**
 * A turn ended without a normal answer. Carries only the classified reason,
 * never the raw error: surfaces render their own copy so provider errors and
 * endpoints stay off third-party threads.
 */
const RemoteDelegationTurnFailedEventSchema = z.object({
  kind: z.literal(RemoteDelegationEventKind.TurnFailed),
  reason: z.nativeEnum(AgentTurnCompletionReason),
  /** Origin of the user message the turn answered; gates surface postback. */
  userMessageSource: z.nativeEnum(SessionOrigin).optional(),
});

export type RemoteDelegationTurnFailedEvent = z.infer<
  typeof RemoteDelegationTurnFailedEventSchema
>;

/**
 * The request body the Global API document publishes for
 * `POST /api/remote-delegations/events`. A request is admitted at runtime by
 * `parseRemoteDelegationEventRequest` in
 * `apps/backend/src/app/api/remote-delegations/events/route.ts`, not by this
 * schema.
 */
export const RemoteDelegationEventRequestSchema = z.object({
  surface: z.nativeEnum(DelegationSurface),
  delegationId: z.string().min(1),
  sessionId: z.string().min(1),
  event: z.discriminatedUnion('kind', [
    RemoteDelegationSessionStartedEventSchema,
    RemoteDelegationDroidMessageEventSchema,
    RemoteDelegationDroidStatusEventSchema,
    RemoteDelegationDiffEventSchema,
    RemoteDelegationTurnFailedEventSchema,
    RemoteDelegationPullRequestCreatedEventSchema,
    RemoteDelegationUserMessageEventSchema,
  ]),
});

/**
 * Response of `POST /api/remote-delegations/events`. Diff delivery is
 * acknowledged separately from lifecycle acceptance, for diff events only.
 * The backend does not bound `retryAfterMs`;
 * `RemoteDelegationDiffDeliverySchema` is the daemon's stricter reading.
 */
export const RemoteDelegationEventResponseWriteSchema = wireRole(
  z.object({
    success: z.literal(true),
    diffDelivery: z
      .object({
        delivered: z.boolean(),
        retryAfterMs: z
          .number()
          .optional()
          .describe('Milliseconds to wait before sending the next diff.'),
      })
      .optional()
      .describe(
        'Returned only for a code channel diff event. A diff that could ' +
          'not be delivered is reported here, inside the 200 response, ' +
          'rather than as an error.'
      ),
    surfaceSyncOn: z
      .boolean()
      .optional()
      .describe(
        'Returned for a `running` droid status event when the ' +
          "delegation's surface mirrors prompts typed in the app: whether " +
          'surface sync is on for the session. Absent when the backend ' +
          'cannot read the setting.'
      ),
  }),
  'write'
);

export const RemoteDelegationDiffDeliverySchema = z.object({
  delivered: z.boolean(),
  retryAfterMs: z.number().finite().min(0).max(86_400_000).optional(),
});
