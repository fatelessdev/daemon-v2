import { STATUS_CODES } from 'http';

import { z } from 'zod';

import {
  PullRequestCheckState,
  PullRequestCheckStatus,
  PullRequestReviewerState,
} from '@factory/common/api/pull-requests';
import {
  AutomationMemoryListResponseSchema,
  AutomationRunListResponseSchema,
  AutomationSkillListResponseSchema,
} from '@factory/common/api/v0/automations';
import {
  ListOwnedWorkResponseSchema,
  OwnedWorkItemSchema,
} from '@factory/common/api/v0/sessions';
import { MissionAgentAttentionKind } from '@factory/common/session';
import { AskUserQuestionSchema } from '@factory/droid-sdk-core/protocol/droid';
import { SessionArtifactSchema } from '@factory/droid-sdk-core/protocol/session';
import { readableListSchema } from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import { isFetchError } from '@factory/logging/errors';

/**
 * Parses each item of a backend list on its own, dropping and counting the
 * unreadable ones rather than failing the list, as `docs/api-compatibility.md`
 * asks of list readers: one malformed item, or a shape a newer backend
 * writes, drops only itself. The drop is logged under `droppedMessage` with
 * the counts alone.
 */
export function parseEachDroppingUnreadable<TSchema extends z.ZodTypeAny>(
  items: readonly unknown[],
  schema: TSchema,
  droppedMessage: string
): z.output<TSchema>[] {
  const parsed = readableListSchema(schema).parse(items);
  const dropped = items.length - parsed.length;
  if (dropped > 0) {
    logWarn(droppedMessage, { count: dropped, totalCount: items.length });
  }
  return parsed;
}

// The memory listing's envelope, read without its items, which are decoded one by one.
export const AutomationMemoryListEnvelopeSchema =
  AutomationMemoryListResponseSchema.extend({
    files: z.array(z.unknown()),
  });

// The run history page's envelope, read without its runs, which are decoded one by one.
export const AutomationRunListEnvelopeSchema =
  AutomationRunListResponseSchema.extend({
    runs: z.array(z.unknown()),
  });

// The shared automation list's envelope, read without its items, which are decoded one by one.
export const SharedAutomationListEnvelopeSchema = z.object({
  automations: z.array(z.unknown()),
});

// The skill listing's envelope, read the same way.
export const AutomationSkillListEnvelopeSchema =
  AutomationSkillListResponseSchema.extend({
    skills: z.array(z.unknown()),
  });

/**
 * A pull request read's `unavailable` answer. The reason stays a string, so
 * one a newer backend adds still reads as unavailable.
 */
export const PullRequestReadUnavailableSchema = z.object({
  status: z.literal('unavailable'),
  reason: z.string(),
});

const optionalString = z.string().optional().catch(undefined);

/**
 * A backend list read item by item: an unreadable item drops only itself,
 * and the drops are logged under `droppedMessage` with the counts alone.
 */
function droppingUnreadable<TSchema extends z.ZodTypeAny>(
  schema: TSchema,
  droppedMessage: string
) {
  return z
    .array(z.unknown())
    .transform((items) =>
      parseEachDroppingUnreadable(items, schema, droppedMessage)
    );
}

/**
 * A pull request read: its `ok` answer, or that it could not read. A
 * status a newer backend adds reads as unavailable, its status as the
 * reason, rather than failing the read.
 */
function pullRequestReadSchema<
  TShape extends { status: z.ZodLiteral<'ok'> } & z.ZodRawShape,
>(ok: z.ZodObject<TShape>) {
  return z.preprocess(
    (value) =>
      typeof value === 'object' &&
      value !== null &&
      'status' in value &&
      typeof value.status === 'string' &&
      value.status !== 'ok' &&
      value.status !== 'unavailable'
        ? { status: 'unavailable', reason: value.status }
        : value,
    z.discriminatedUnion('status', [ok, PullRequestReadUnavailableSchema])
  );
}

/**
 * The fields of `GET /api/v1/pull-requests/checks` the CLI shows. A check of
 * a status it does not know is skipped; a newer state reads as absent.
 */
export const PullRequestChecksReadSchema = pullRequestReadSchema(
  z.object({
    status: z.literal('ok'),
    headSha: z.string(),
    checks: droppingUnreadable(
      z.object({
        name: z.string(),
        status: z.nativeEnum(PullRequestCheckStatus),
        state: z.nativeEnum(PullRequestCheckState).optional().catch(undefined),
        isRequired: z.boolean().optional().catch(undefined),
        detailsUrl: optionalString,
        completedAt: optionalString,
      }),
      '[PullRequests] Dropped unreadable checks'
    ),
  })
);

/**
 * The reviewers of `GET /api/v1/pull-requests/participants`. One of a state
 * the CLI does not know is skipped.
 */
export const PullRequestReviewersReadSchema = pullRequestReadSchema(
  z.object({
    status: z.literal('ok'),
    headSha: z.string(),
    reviewers: droppingUnreadable(
      z.object({
        login: z.string(),
        state: z.nativeEnum(PullRequestReviewerState),
      }),
      '[PullRequests] Dropped unreadable reviewers'
    ),
  })
);

const optionalCount = z.number().optional().catch(undefined);

/** One changed file; its counts are absent where the provider gave none. */
export const PullRequestChangedFileSchema = z.object({
  path: z.string(),
  additions: optionalCount,
  deletions: optionalCount,
});

/** What `GET /api/v1/pull-requests/diff`'s first page says of the changed files. */
export const PullRequestDiffFilesReadSchema = pullRequestReadSchema(
  z.object({
    status: z.literal('ok'),
    headSha: z.string(),
    diff: z.string(),
    omittedFiles: droppingUnreadable(
      PullRequestChangedFileSchema,
      '[PullRequests] Dropped unreadable changed files'
    ),
    totalChangedFiles: optionalCount,
  })
);
/**
 * The fields of a Factory-API error body the memory routes' callers branch
 * on: the `detail` and the `metadata.errorType` that tells answers of one
 * status apart. Read leniently: a field of another type is dropped, not the
 * body, and anything else in the body rides along unread.
 */
export const FactoryApiErrorBodySchema = z
  .object({
    detail: z.string().optional().catch(undefined),
    metadata: z
      .object({ errorType: z.string().optional().catch(undefined) })
      .passthrough()
      .optional()
      .catch(undefined),
  })
  .passthrough();

/** The HTTP status of a refused request; undefined for any other failure. */
export function getHttpStatus(error: unknown): number | undefined {
  return isFetchError(error) ? error.response.status : undefined;
}

/**
 * A session row's artifacts, read one by one, so an artifact a newer backend
 * writes drops only itself, not the droid's pull request.
 */
export const SessionRowArtifactsSchema = z
  .array(z.unknown())
  .optional()
  .catch(undefined)
  .transform((artifacts) =>
    artifacts?.flatMap((artifact) => {
      const parsed = SessionArtifactSchema.safeParse(artifact);
      return parsed.success ? [parsed.data] : [];
    })
  );

/**
 * What a session row waits on. A kind a newer client publishes reads as
 * undefined: the session still waits on the user, for something unnamed.
 * Missing on a Prem that predates it, which says nothing either way.
 */
export const SessionRowAttentionSchema = z
  .object({
    kind: z.nativeEnum(MissionAgentAttentionKind).optional().catch(undefined),
  })
  .strip()
  .nullable()
  .optional()
  .catch(undefined);

/**
 * A row of the caller's work list, with artifacts read as leniently as a
 * session row so an artifact a newer backend adds drops only itself.
 */
export const OwnedWorkRowSchema = OwnedWorkItemSchema.extend({
  artifacts: SessionRowArtifactsSchema,
  // An unreadable value counts as an unknown driver, which refuses.
  drivenDirectly: OwnedWorkItemSchema.shape.drivenDirectly.catch(null),
}).strip();

/** The work list's envelope, read without its rows, which are decoded one by one. */
export const OwnedWorkListSchema = z.object({
  sessions: z.array(z.unknown()),
  pagination: z
    .object({ nextCursor: z.string().nullish() })
    .partial()
    .optional()
    .catch(undefined),
  filters: z
    .object({
      watching: ListOwnedWorkResponseSchema.shape.filters
        .unwrap()
        .shape.watching.catch(undefined),
    })
    .optional()
    .catch(undefined),
});

const ApiRejectionSchema = z.object({
  detail: z.string().optional().catch(undefined),
  message: z.string().optional().catch(undefined),
});

/** The JSON body of a rejected request, as the API's own client read it. */
export function getApiRejection(
  error: unknown
): z.infer<typeof ApiRejectionSchema> | undefined {
  const body = isFetchError(error) ? error.metadata?.errorMessage : undefined;
  if (typeof body !== 'string') return undefined;
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return undefined;
  }
  const parsed = ApiRejectionSchema.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

/** The API's own explanation of a rejected request, when it sent one. */
export function getRejectionReason(error: unknown): string | undefined {
  const rejection = getApiRejection(error);
  return rejection?.detail ?? rejection?.message;
}

/**
 * A refused request as a result carries it: the API's explanation, else the
 * status's reason phrase, with the status apart. A status without a phrase
 * reads as refused, so no line repeats its number.
 */
export function refusalOf(
  error: unknown
): { error: string; status: number } | undefined {
  const status = getHttpStatus(error);
  if (status === undefined) return undefined;
  return {
    error:
      getRejectionReason(error) ?? STATUS_CODES[status] ?? 'Request refused',
    status,
  };
}

export const SessionElicitationListSchema = z.object({
  elicitations: z.array(z.unknown()),
});

/**
 * A pending prompt as the elicitations route lists it, read for only the
 * fields a top-level session shows and answers with, so a confirmation
 * detail or option a newer computer adds does not drop the prompt.
 */
export const PendingSessionPromptSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('permission'),
    requestId: z.string().min(1),
    // A tool call it can't read drops the whole prompt rather than showing
    // an approval without the call it authorizes.
    toolUses: z.array(
      z.object({
        toolUse: z.object({ name: z.string(), input: z.unknown() }),
        details: z.unknown(),
      })
    ),
    options: z.array(z.object({ value: z.string(), label: z.string() })),
  }),
  z.object({
    type: z.literal('ask-user'),
    requestId: z.string().min(1),
    questions: z.array(
      z
        .object({
          index: z.number().int(),
          question: z.string(),
          context: AskUserQuestionSchema.shape.context,
          options: readableListSchema(z.string()),
          optionDescriptions:
            AskUserQuestionSchema.shape.optionDescriptions.catch(undefined),
          multiSelect: AskUserQuestionSchema.shape.multiSelect.catch(undefined),
        })
        // Descriptions are index-aligned with options, so an unreadable
        // option that was dropped leaves them describing the wrong ones.
        .transform(({ optionDescriptions, ...question }) => ({
          ...question,
          ...(optionDescriptions?.length === question.options.length && {
            optionDescriptions,
          }),
        }))
    ),
  }),
]);
