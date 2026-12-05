import { z } from 'zod';

import { FactoryDatasetRefSchema } from '@factory/common/api/datasets';
import { EvaluationSkillsResponseSchema } from '@factory/common/api/v0/evaluations';
import { fetch } from '@factory/droid-core/api/fetch';
import { SandboxSideEffect } from '@factory/droid-core/tools/enums';
import { HttpStatusCode, isFetchError } from '@factory/logging/errors';
import { toError } from '@factory/utils/errors';

import { getFactoryApiConfig } from '@/api/config';
import { refusalOf } from '@/api/schemas';
import { DroidCommandFailureCode } from '@/droid-commands/enums';
import { DroidCommandError } from '@/droid-commands/errors';
import type { DroidCommand } from '@/droid-commands/types';

import type { EvaluationSkill } from '@factory/common/api/evaluations';
import type { FactoryApiConfig } from '@factory/droid-core/api/types';
import type { DroidCliCommandInput } from '@factory/droid-core/tools/definitions/cli';

const OUTPUT_MAX_BYTES = 64_000;

/** Pages a fully loaded list with the numeric offset cursor the tool schemas accept. */
export function paginate<T>(
  items: readonly T[],
  limit: number,
  cursor: string | undefined
) {
  const offset = Number(cursor ?? 0);
  const end = offset + limit;
  const hasMore = end < items.length;
  return {
    page: items.slice(offset, end),
    pagination: { hasMore, nextCursor: hasMore ? String(end) : null },
  };
}

export function requireDatasetRef(dataset: string) {
  const parsed = FactoryDatasetRefSchema.safeParse(dataset);
  if (parsed.success) return parsed.data;
  throw new DroidCommandError(
    DroidCommandFailureCode.InvalidInput,
    'Use a dataset name from evals datasets list, optionally followed by @<tag> or @sha256:<digest>.'
  );
}

/** Names each dataset an evaluation call selects, with its task count. */
export function describeEvaluationDatasets(
  datasets: readonly { dataset: string; taskNames?: readonly string[] }[]
): string {
  return datasets
    .map(
      ({ dataset, taskNames }) =>
        `${dataset} (${taskNames ? `${taskNames.length} tasks` : 'all tasks'})`
    )
    .join(', ');
}

/**
 * A request that got no answer its command can use: the network failed or
 * the body did not match the response schema. It never names the caller's
 * input, and its cause stays out of the result like any response body.
 */
class UnusableResponseError extends Error {}

export function isTransient(status: number | undefined): boolean {
  return status === undefined || status >= 500;
}

/**
 * A failed request as evaluationCommand words it: a refusal stays its
 * FetchError, and anything else (the network, an unreadable body) is a
 * request with no usable answer.
 */
export function asRequestFailure(error: unknown): Error {
  if (isFetchError(error)) return error;
  return new UnusableResponseError(toError(error).message, { cause: error });
}

/**
 * A GET without `body` and a POST with it unless `method` says otherwise; a
 * refusal throws its FetchError. A 204 parses as `{}`.
 */
export async function requestEvaluationsApi<T extends z.ZodTypeAny>(
  path: string,
  schema: T,
  signal: AbortSignal | undefined,
  {
    body,
    method = body === undefined ? 'GET' : 'POST',
    config = getFactoryApiConfig(),
  }: {
    body?: unknown;
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
    config?: FactoryApiConfig;
  } = {}
): Promise<z.output<T>> {
  try {
    const response = await fetch(
      path,
      body === undefined
        ? { method, signal }
        : {
            method,
            signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          },
      config
    );
    return schema.parse(
      response.status === HttpStatusCode.NoContent ? {} : await response.json()
    );
  } catch (error) {
    throw asRequestFailure(error);
  }
}

/**
 * Resolves skill names or IDs against the organization's skill catalog. An ID
 * of a `pinned` skill keeps that snapshot, which the catalog drops once its
 * marketplace advances.
 */
export async function resolveEvaluationSkills(
  selectors: string[],
  signal: AbortSignal | undefined,
  pinned: readonly EvaluationSkill[] = []
): Promise<EvaluationSkill[]> {
  const pinnedById = new Map(pinned.map((skill) => [skill.id, skill]));
  const catalog = selectors.every((selector) => pinnedById.has(selector))
    ? { skills: [], unavailable: [] }
    : await requestEvaluationsApi(
        '/api/v0/evaluations/skills',
        EvaluationSkillsResponseSchema,
        signal
      );
  return selectors.map((selector) => {
    const kept = pinnedById.get(selector);
    if (kept) return kept;
    const matches = catalog.skills.filter(
      (skill) => skill.id === selector || skill.name === selector
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1)
      throw new DroidCommandError(
        DroidCommandFailureCode.InvalidInput,
        `Skill "${selector}" matches several organization skills; pass one ID instead: ${matches
          .map((skill) => `${skill.id} (${skill.marketplace}/${skill.plugin})`)
          .join(', ')}.`
      );
    const unavailable = catalog.unavailable.map((entry) => entry.marketplace);
    throw new DroidCommandError(
      DroidCommandFailureCode.InvalidInput,
      `Skill "${selector}" is not in the organization's skill marketplaces.${
        unavailable.length
          ? ` These marketplaces could not be read: ${unavailable.join(', ')}.`
          : ''
      }`
    );
  });
}

/** How a command's failed Factory API request reads. */
interface EvaluationRequestWording {
  /** Completes "Failed to …", e.g. "list evaluation runs". */
  action: string;
  /**
   * Appended to a request that got no usable answer, so it is not mistaken
   * for an empty result.
   */
  failureNote?: string;
  /** Replaces the API's explanation of a refusal with this status. */
  statusMessages?: Partial<Record<number, string>>;
}

interface EvaluationCommandSpec<
  TSchema extends DroidCliCommandInput,
  TResult extends z.ZodType<Record<string, unknown>>,
  TApproved = unknown,
> extends Pick<
  DroidCommand<TSchema, TResult, TApproved>,
  | 'name'
  | 'description'
  | 'input'
  | 'result'
  | 'readOnly'
  | 'confirmation'
  | 'replaces'
  | 'sessionOnly'
> {
  /** Defaults to a Factory API call and nothing else. */
  sideEffects?: DroidCommand['sideEffects'];
  /** Absent for a command that makes no Factory API request. */
  request?: EvaluationRequestWording;
  oversizeMessage: string;
  run(
    params: z.output<TSchema>,
    signal: AbortSignal | undefined,
    approved: TApproved | undefined
  ): Promise<z.output<TResult>>;
}

/**
 * One `droid evals` command. Owns what every evaluation command shares: the
 * Factory backend it needs (so airgap hides it), the output byte cap, and
 * the wording of a failed request. A refusal reads as the API's explanation,
 * as for every droid command, unless the command words that status itself;
 * a request with no usable answer never surfaces its cause.
 */
export function evaluationCommand<
  TSchema extends DroidCliCommandInput,
  TResult extends z.ZodType<Record<string, unknown>>,
  TApproved = unknown,
>(
  spec: EvaluationCommandSpec<TSchema, TResult, TApproved>
): DroidCommand<TSchema, TResult, TApproved> {
  const {
    name,
    description,
    input,
    result,
    readOnly,
    confirmation,
    replaces,
    sessionOnly,
    request,
    run,
  } = spec;
  return {
    name,
    description,
    input,
    result,
    sideEffects: spec.sideEffects ?? [SandboxSideEffect.ExternalService],
    backendOnly: true,
    replaces,
    ...(readOnly && { readOnly }),
    ...(sessionOnly && { sessionOnly }),
    ...(confirmation && { confirmation }),
    async run(params, { signal, approved }) {
      let data: z.output<TResult>;
      try {
        data = await run(params, signal, approved);
      } catch (error) {
        if (!request) throw error;
        const refusal = refusalOf(error);
        if (refusal) {
          throw new DroidCommandError(
            DroidCommandFailureCode.RequestFailed,
            request.statusMessages?.[refusal.status] ?? refusal.error,
            { status: refusal.status }
          );
        }
        if (!(error instanceof UnusableResponseError)) throw error;
        throw new DroidCommandError(
          DroidCommandFailureCode.RequestFailed,
          `Failed to ${request.action}. The request failed or the API returned an invalid response. ${request.failureNote ?? ''}`.trim()
        );
      }
      if (Buffer.byteLength(JSON.stringify(data), 'utf8') > OUTPUT_MAX_BYTES)
        throw new DroidCommandError(
          DroidCommandFailureCode.ResultTooLarge,
          spec.oversizeMessage
        );
      return data;
    },
  };
}
