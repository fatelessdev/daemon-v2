import { z } from 'zod';

import { SERVICE_ACCOUNT_ID_PREFIX } from '@factory/common/api/service-accounts';
import {
  ErrorSchema,
  FrameworkValidationErrorSchema,
} from '@factory/common/api/v0/errors';
import {
  type EvaluationPreset,
  EvaluationPresetsResponseSchema,
} from '@factory/common/api/v0/evaluations';
import {
  type ConcludeExperimentRequest,
  ConcludeExperimentRequestSchema,
  type CreateExperimentRequest,
  EXPERIMENT_SEARCH_CREATORS_MAX,
  CreateExperimentRequestSchema,
  type Experiment,
  ExperimentClientResponseSchema,
  ExperimentIdSchema,
  ExperimentSearchQuerySchema,
  type ExperimentSearchResponse,
  ExperimentSearchClientResponseSchema,
  type ExperimentSearchScope,
  EXPERIMENT_LEDGER_CALLER_HEADER,
  type ExperimentLedgerCaller,
  type ExperimentLedgerOperation,
  ExperimentLedgerOperationOutcome,
} from '@factory/common/api/v0/experiments';
import { SOURCE_TOOL_CALL_ID_HEADER } from '@factory/common/llm';
import { MIN_MEMBERS_SEARCH_LENGTH } from '@factory/common/organization';
import { logInfo } from '@factory/logging';
import { HttpStatusCode, isFetchError } from '@factory/logging/errors';
import { getExperimentLedgerOperationOutcome } from '@factory/utils/evaluations';

import { fetchAuthenticatedBackend } from '@/api/fetchBackend';
import {
  CreatorLookupMemberSchema,
  CreatorLookupResponseSchema,
  ExperimentSearchCreatorsSchema,
} from '@/api/schemas';
import type {
  ExperimentCaller,
  ExperimentObservedResult,
  ExperimentRequestResult,
  ExperimentSearchInput,
} from '@/api/types';
import { requestEvaluationsApi } from '@/tools/executors/client/evaluations/shared';

import type { ZodType } from 'zod';

async function requestJson<T>({
  endpoint,
  method,
  body,
  caller = {},
  responseSchema,
}: {
  endpoint: string;
  method: string;
  body?: CreateExperimentRequest | ConcludeExperimentRequest;
  caller?: ExperimentCaller | undefined;
  responseSchema: ZodType<T>;
}): Promise<ExperimentRequestResult<T>> {
  const headers = {
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    ...(caller.sessionId ? { 'x-session-id': caller.sessionId } : {}),
    ...(caller.toolCallId
      ? { [SOURCE_TOOL_CALL_ID_HEADER]: caller.toolCallId }
      : {}),
    ...(caller.surface
      ? { [EXPERIMENT_LEDGER_CALLER_HEADER]: caller.surface }
      : {}),
  };
  const response = await fetchAuthenticatedBackend(endpoint, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return {
      ok: false,
      code: 'invalid_response',
      error: 'Experiment Ledger returned a non-JSON response',
      status: response.status,
    };
  }

  if (!response.ok) {
    const apiError = ErrorSchema.strip().safeParse(payload);
    const validationError = FrameworkValidationErrorSchema.safeParse(payload);
    const details = apiError.success
      ? apiError.data
      : validationError.success
        ? validationError.data
        : undefined;
    return {
      ok: false,
      code: 'request_failed',
      error: apiError.success
        ? apiError.data.detail
        : validationError.success
          ? validationError.data.message
          : 'Experiment Ledger request failed',
      status: response.status,
      details,
    };
  }

  const parsed = responseSchema.safeParse(payload);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'invalid_response',
      error: 'Experiment Ledger response did not match its schema',
      status: response.status,
      details: parsed.error.issues.map(({ path, message }) => ({
        path,
        message,
      })),
    };
  }
  return { ok: true, data: parsed.data };
}

/**
 * Runs one client-side ledger operation and logs how it ended, once. Only the
 * surface, operation, outcome, status, and duration are logged, never
 * experiment content. Thrown errors are rethrown after logging; invalid input
 * (a ZodError) counts as rejected.
 */
export async function trackExperimentOperation<
  R extends ExperimentObservedResult,
>(
  surface: ExperimentLedgerCaller,
  operation: ExperimentLedgerOperation,
  run: () => Promise<R>
): Promise<R> {
  const start = performance.now();
  let outcome = ExperimentLedgerOperationOutcome.Failed;
  let statusCode: number | undefined;
  try {
    const result = await run();
    const observed: ExperimentObservedResult = result;
    if (observed.ok) {
      outcome = ExperimentLedgerOperationOutcome.Ok;
    } else {
      statusCode = observed.status;
      // A failed result can carry a 2xx status when the body did not parse.
      outcome =
        observed.status < 400
          ? ExperimentLedgerOperationOutcome.Failed
          : getExperimentLedgerOperationOutcome(observed.status);
    }
    return result;
  } catch (error) {
    outcome =
      error instanceof z.ZodError
        ? ExperimentLedgerOperationOutcome.Rejected
        : ExperimentLedgerOperationOutcome.Failed;
    throw error;
  } finally {
    logInfo('[experimentLedgerClientOperation]', {
      surface,
      operation,
      outcome,
      durationMs: Math.round(performance.now() - start),
      ...(statusCode === undefined ? {} : { statusCode }),
    });
  }
}

/** Throws a ZodError when the input is invalid. */
export async function createExperiment(
  input: CreateExperimentRequest,
  caller?: ExperimentCaller
): Promise<ExperimentRequestResult<Experiment>> {
  return await requestJson({
    endpoint: '/api/v0/experiments',
    method: 'POST',
    body: CreateExperimentRequestSchema.parse(input),
    caller,
    responseSchema: ExperimentClientResponseSchema,
  });
}

/** Throws a ZodError when the input is invalid. */
export async function concludeExperiment(
  input: ConcludeExperimentRequest & { experimentId: string },
  caller?: ExperimentCaller
): Promise<ExperimentRequestResult<Experiment>> {
  const experimentId = ExperimentIdSchema.parse(input.experimentId);
  const body = ConcludeExperimentRequestSchema.parse({
    resultsText: input.resultsText,
    ...(input.resultsUri === undefined ? {} : { resultsUri: input.resultsUri }),
    ...(input.analysis === undefined ? {} : { analysis: input.analysis }),
    evalRunIds: input.evalRunIds,
    targetDatasets: input.targetDatasets,
    targetPreset: input.targetPreset,
    metrics: input.metrics,
  });
  return await requestJson({
    endpoint: `/api/v0/experiments/${encodeURIComponent(experimentId)}`,
    method: 'PATCH',
    body,
    caller,
    responseSchema: ExperimentClientResponseSchema,
  });
}

/**
 * Naming creators asks for their experiments, which only an org search can
 * include, so the scope defaults to org when creators are given.
 */
function getExperimentSearchScope({
  scope,
  creators,
}: ExperimentSearchInput): ExperimentSearchScope | undefined {
  return scope ?? (creators === undefined ? undefined : 'org');
}

// Creators are users (user_01H...) or service accounts (sa_...). Only those
// kinds count as IDs, so a name such as mary_jane is still looked up.
const CREATOR_ID_PATTERN = new RegExp(
  `^(?:user_|${SERVICE_ACCOUNT_ID_PREFIX})[A-Za-z0-9]+$`
);

function invalidCreator(index: number, message: string): z.ZodError {
  return new z.ZodError([
    { code: z.ZodIssueCode.custom, path: ['creators', index], message },
  ]);
}

type CreatorLookupMember = z.infer<typeof CreatorLookupMemberSchema>;

type CreatorLookupPage = {
  members: CreatorLookupMember[];
  /** Entries that did not match the member schema and were left out. */
  skipped: number;
  hasMore: boolean;
  nextCursor: string | null;
};

/** The members endpoint matches on this name, so exact matches compare against it too. */
function getMemberDisplayName({
  email,
  firstName,
  lastName,
}: CreatorLookupMember): string {
  return `${firstName ?? ''} ${lastName ?? ''}`.trim() || email;
}

/** Throws a ZodError for a name or email too short for the members endpoint to search. */
function assertCreatorLookupable(creator: string, index: number): void {
  if (
    !CREATOR_ID_PATTERN.test(creator) &&
    creator.length < MIN_MEMBERS_SEARCH_LENGTH
  ) {
    throw invalidCreator(
      index,
      `"${creator}" is too short to look up; give at least ${MIN_MEMBERS_SEARCH_LENGTH} characters of a name or email, or a creator ID`
    );
  }
}

const CREATOR_EMAIL_LOOKUP_PAGE_SIZE = 100;

function findByEmail(
  members: CreatorLookupMember[],
  needle: string
): CreatorLookupMember | undefined {
  return members.find(({ email }) => email.toLowerCase() === needle);
}

async function fetchCreatorLookupPage(
  creator: string,
  limit: number,
  cursor?: string
): Promise<ExperimentRequestResult<CreatorLookupPage>> {
  const query = new URLSearchParams({
    search: creator,
    limit: String(limit),
    ...(cursor === undefined ? {} : { cursor }),
  });
  const response = await fetchAuthenticatedBackend(
    `/api/organization/members?${query}`,
    { method: 'GET' }
  );
  if (response.status === HttpStatusCode.Forbidden) {
    return {
      ok: false,
      code: 'request_failed',
      error: `Member lookup is restricted in this organization, so "${creator}" cannot be matched to a member. Pass creator IDs instead, as shown in createdBy of search results.`,
      status: response.status,
    };
  }
  if (!response.ok) {
    return {
      ok: false,
      code: 'request_failed',
      error: 'Organization member lookup failed',
      status: response.status,
    };
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = undefined;
  }
  const parsed = CreatorLookupResponseSchema.safeParse(payload);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'invalid_response',
      error: 'Organization member lookup response did not match its schema',
      status: response.status,
    };
  }
  const members: CreatorLookupMember[] = [];
  for (const entry of parsed.data.members) {
    const member = CreatorLookupMemberSchema.safeParse(entry);
    if (member.success) members.push(member.data);
  }
  return {
    ok: true,
    data: {
      members,
      skipped: parsed.data.members.length - members.length,
      hasMore: parsed.data.pagination.hasMore,
      nextCursor: parsed.data.pagination.nextCursor ?? null,
    },
  };
}

/**
 * Resolves one creator given as an ID, member email, or member name to an ID.
 * Throws a ZodError unless the name exactly matches one member, so the caller
 * confirms who is meant instead of the search guessing. A partial match is not
 * enough even when it is the only one: the members endpoint lists only active
 * members, so "bob" for a former teammate would otherwise resolve to Bobby.
 */
async function resolveExperimentCreator(
  creator: string,
  index: number
): Promise<ExperimentRequestResult<string>> {
  if (CREATOR_ID_PATTERN.test(creator)) return { ok: true, data: creator };
  // One more than the creator cap tells "too many matches" apart from a full list.
  const firstPage = await fetchCreatorLookupPage(
    creator,
    EXPERIMENT_SEARCH_CREATORS_MAX + 1
  );
  if (!firstPage.ok) return firstPage;
  const { members, hasMore } = firstPage.data;
  let { skipped } = firstPage.data;
  const needle = creator.toLowerCase();
  // Emails are unique, so an exact email match stands even on a truncated page.
  const byEmail = findByEmail(members, needle);
  if (byEmail) return { ok: true, data: byEmail.id };
  // Only a complete address can match exactly; a fragment such as
  // "@example.com" would page through every member of that domain.
  if (z.string().email().safeParse(creator).success) {
    // Matching is by substring and sorted by name, so other members whose
    // emails contain this one can fill the first page ahead of the exact match.
    let page = firstPage.data;
    while (page.hasMore && page.nextCursor) {
      const next = await fetchCreatorLookupPage(
        creator,
        CREATOR_EMAIL_LOOKUP_PAGE_SIZE,
        page.nextCursor
      );
      if (!next.ok) return next;
      page = next.data;
      skipped += page.skipped;
      const match = findByEmail(page.members, needle);
      if (match) return { ok: true, data: match.id };
    }
  }
  // An unreadable entry could be the exact match or a namesake, so neither a
  // name nor "no match" can be trusted.
  if (skipped > 0) {
    throw invalidCreator(
      index,
      `Some members matching "${creator}" could not be read; pass the creator's email or ID instead`
    );
  }
  if (members.length === 0) {
    throw invalidCreator(index, `No organization member matches "${creator}"`);
  }
  // Names are not unique, and a truncated page can hide another member with
  // the same name, so only a complete page can show a name is unambiguous.
  if (hasMore || members.length > EXPERIMENT_SEARCH_CREATORS_MAX) {
    throw invalidCreator(
      index,
      `More than ${EXPERIMENT_SEARCH_CREATORS_MAX} members match "${creator}"; give a more specific name or the email`
    );
  }
  const byName = members.filter(
    (member) => getMemberDisplayName(member).toLowerCase() === needle
  );
  if (byName.length === 1) return { ok: true, data: byName[0].id };
  const candidates = byName.length > 1 ? byName : members;
  const listed = candidates
    .map(
      (member) =>
        `${getMemberDisplayName(member)} <${member.email}> (${member.id})`
    )
    .join('; ');
  throw invalidCreator(
    index,
    candidates.length === 1
      ? `"${creator}" only partly matches ${listed}; ask whether this is the member meant, then pass their email or ID`
      : `"${creator}" matches ${candidates.length} members; ask which one is meant, or pass one email or ID: ${listed}`
  );
}

/**
 * Reads the creator cap from the filters a server advertises in its search
 * response. An older server omits the filter and rejects `creators`, so
 * `undefined` means the filter must not be sent.
 */
async function getAdvertisedCreatorsMax(
  scope: ExperimentSearchScope | undefined,
  caller: ExperimentCaller
): Promise<ExperimentRequestResult<number | undefined>> {
  const query = new URLSearchParams(
    ExperimentSearchQuerySchema.parse(scope === undefined ? {} : { scope })
  );
  const probe = await requestJson({
    endpoint: `/api/v0/experiments/search?${query}`,
    method: 'GET',
    caller,
    responseSchema: ExperimentSearchClientResponseSchema,
  });
  if (!probe.ok) return probe;
  return { ok: true, data: probe.data.filters?.creators?.max };
}

/**
 * Lists recent experiments when `query` is omitted. Creators may be IDs,
 * member emails, or member names. Throws a ZodError when the input is invalid
 * or a creator does not match exactly one member.
 */
export async function searchExperiments(
  input: ExperimentSearchInput = {},
  caller: ExperimentCaller = {}
): Promise<ExperimentRequestResult<ExperimentSearchResponse>> {
  const { creators: givenCreators, ...rest } = input;
  const scope = getExperimentSearchScope(input);
  const searchQuery = {
    ...rest,
    ...(scope === undefined ? {} : { scope }),
  };
  // Validates every field before any member lookup goes out. Creators come
  // back trimmed: the members endpoint trims its search term, so exact
  // matching must compare trimmed input too.
  ExperimentSearchQuerySchema.parse(searchQuery);
  const creators =
    givenCreators === undefined
      ? undefined
      : ExperimentSearchCreatorsSchema.parse({ creators: givenCreators })
          .creators;
  creators?.forEach(assertCreatorLookupable);
  let creatorIds: string[] | undefined;
  if (creators !== undefined) {
    const creatorsMax = await getAdvertisedCreatorsMax(scope, caller);
    if (!creatorsMax.ok) return creatorsMax;
    if (creatorsMax.data === undefined) {
      return {
        ok: false,
        code: 'request_failed',
        error:
          'This Factory server does not support filtering experiments by creator yet. Search without creators and read createdBy in the results instead.',
        // The server answered, but does not implement the filter.
        status: HttpStatusCode.NotImplemented,
      };
    }
    const resolved = await Promise.all(creators.map(resolveExperimentCreator));
    const failure = resolved.find((result) => !result.ok);
    if (failure && !failure.ok) return failure;
    creatorIds = [
      ...new Set(
        resolved.flatMap((result) => (result.ok ? [result.data] : []))
      ),
    ];
    if (creatorIds.length > creatorsMax.data) {
      throw new z.ZodError([
        {
          code: z.ZodIssueCode.custom,
          path: ['creators'],
          message: `This server accepts at most ${creatorsMax.data} creators per search`,
        },
      ]);
    }
  }
  const query = new URLSearchParams(
    ExperimentSearchQuerySchema.parse({
      ...searchQuery,
      ...(creatorIds === undefined ? {} : { creators: creatorIds.join(',') }),
    })
  );
  return await requestJson({
    endpoint: `/api/v0/experiments/search?${query}`,
    method: 'GET',
    caller,
    responseSchema: ExperimentSearchClientResponseSchema,
  });
}

function invalidTarget(path: string, message: string): z.ZodError {
  return new z.ZodError([
    { code: z.ZodIssueCode.custom, path: [path], message },
  ]);
}

/**
 * A ZodError here means the presets body, not the caller's input, is wrong,
 * so response problems are reported apart from `invalid_input`.
 */
async function requestEvaluationPresets(): Promise<
  ExperimentRequestResult<EvaluationPreset[]>
> {
  try {
    const { presets } = await requestEvaluationsApi(
      '/api/v0/evaluations/presets',
      EvaluationPresetsResponseSchema,
      undefined
    );
    return { ok: true, data: presets };
  } catch (error) {
    if (error instanceof z.ZodError) {
      // The evaluations fetch throws on non-2xx statuses, so the body that
      // failed to parse came with a successful response.
      return {
        ok: false,
        code: 'invalid_response',
        error: 'Evaluation presets response did not match its schema',
        status: 200,
        details: error.issues.map(({ path, message }) => ({ path, message })),
      };
    }
    if (isFetchError(error)) {
      return {
        ok: false,
        code: 'request_failed',
        error: 'Evaluation presets request failed',
        status: error.response.status,
      };
    }
    throw error;
  }
}

/**
 * Fills the experiment target from a preset ID by reading the organization's
 * evaluation presets, adding the preset dataset to the target datasets when
 * it is not already listed. Throws a ZodError when the preset does not exist.
 */
export async function resolveExperimentTarget({
  targetDatasets,
  targetPresetId,
}: {
  targetDatasets?: string[] | undefined;
  targetPresetId?: string | undefined;
}): Promise<
  ExperimentRequestResult<
    Pick<CreateExperimentRequest, 'targetDatasets' | 'targetPreset'>
  >
> {
  if (targetPresetId === undefined) {
    return {
      ok: true,
      data: targetDatasets === undefined ? {} : { targetDatasets },
    };
  }
  const presets = await requestEvaluationPresets();
  if (!presets.ok) return presets;
  const preset = presets.data.find(({ id }) => id === targetPresetId);
  if (!preset) {
    throw invalidTarget(
      'targetPreset',
      `No evaluation preset with ID ${targetPresetId} in this organization`
    );
  }
  const datasets = targetDatasets ?? [];
  return {
    ok: true,
    data: {
      targetDatasets: datasets.includes(preset.dataset)
        ? datasets
        : [...datasets, preset.dataset],
      targetPreset: { id: preset.id, name: preset.name },
    },
  };
}
