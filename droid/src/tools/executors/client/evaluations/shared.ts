import { z } from 'zod';

import { EvaluationSkillsResponseSchema } from '@factory/common/api/v0/evaluations';
import { ToolExecutionErrorType } from '@factory/common/session';
import { fetch } from '@factory/droid-core/api/fetch';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { isFetchError, ToolAbortError } from '@factory/logging/errors';
import { toError } from '@factory/utils/errors';
import { parseEvaluationDatasetRef } from '@factory/utils/evaluations';

import { getFactoryApiConfig } from '@/api/config';
import { EvaluationToolError } from '@/tools/executors/client/evaluations/errors';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type { EvaluationSkill } from '@factory/common/api/evaluations';
import type { EvaluationDatasetRef } from '@factory/common/api/v0/evaluations';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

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

export function requireDatasetRef(reference: string): EvaluationDatasetRef {
  const ref = parseEvaluationDatasetRef(reference);
  if (ref) return ref;
  throw new EvaluationToolError({
    llmError:
      "Use a dataset version reference from ListDatasets: 'factory:<name>@<version>' for organization datasets, '<name>@<version>' or '<org>/<name>@<version>' for public datasets.",
  });
}

export function getHttpStatus(error: unknown): number | undefined {
  return isFetchError(error) ? error.response.status : undefined;
}

export function isTransient(status: number | undefined): boolean {
  return status === undefined || status >= 500;
}

export function evaluationErrorMessage(error: unknown): string {
  return error instanceof EvaluationToolError
    ? error.llmError
    : toError(error).message;
}

const ApiRejectionSchema = z.union([
  z.object({ detail: z.string() }),
  z.object({ message: z.string() }),
]);

/** The API's own explanation of a rejected request, when it sent one. */
export function getRejectionReason(error: unknown): string | undefined {
  const body = isFetchError(error) ? error.metadata?.errorMessage : undefined;
  if (typeof body !== 'string') return undefined;
  try {
    const parsed = ApiRejectionSchema.safeParse(JSON.parse(body));
    if (!parsed.success) return undefined;
    return 'detail' in parsed.data ? parsed.data.detail : parsed.data.message;
  } catch {
    return undefined;
  }
}

export async function requestEvaluationsApi<T extends z.ZodTypeAny>(
  path: string,
  schema: T,
  signal: AbortSignal | undefined,
  body?: unknown,
  method: 'POST' | 'PUT' = 'POST'
): Promise<z.output<T>> {
  const response = await fetch(
    path,
    body === undefined
      ? { method: 'GET', signal }
      : {
          method,
          signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
    getFactoryApiConfig()
  );
  return schema.parse(await response.json());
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
      throw new EvaluationToolError({
        llmError: `Skill "${selector}" matches several organization skills; pass one ID instead: ${matches
          .map((skill) => `${skill.id} (${skill.marketplace}/${skill.plugin})`)
          .join(', ')}.`,
      });
    const unavailable = catalog.unavailable.map((entry) => entry.marketplace);
    throw new EvaluationToolError({
      llmError: `Skill "${selector}" is not in the organization's skill marketplaces.${
        unavailable.length
          ? ` These marketplaces could not be read: ${unavailable.join(', ')}.`
          : ''
      }`,
    });
  });
}

/**
 * Owns what every evaluation tool shares: input defaults, cancellation,
 * the output byte cap, and HTTP failures that never read as empty results.
 * API response bodies are not surfaced unless a tool opts in via
 * EvaluationToolError.
 */
export abstract class EvaluationToolExecutor<
  TSchema extends z.ZodTypeAny,
  TResult,
> implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  TResult,
  never,
  z.input<TSchema>
> {
  protected abstract readonly inputSchema: TSchema;

  /** Completes "Failed to …", e.g. "list evaluation runs". */
  protected abstract readonly action: string;

  protected abstract readonly oversizeMessage: string;

  /** Appended to generic failures so they are not mistaken for empty results. */
  protected readonly failureNote: string = '';

  protected readonly statusMessages: Partial<Record<number, string>> = {};

  protected abstract run(
    params: z.output<TSchema>,
    signal: AbortSignal | undefined
  ): Promise<TResult>;

  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: z.input<TSchema>
  ): AsyncGenerator<DraftToolFeedback<TResult>> {
    const signal = dependencies.abortSignal;
    if (signal?.aborted) throw new ToolAbortError();

    // Dispatch already validated the input; parsing applies schema defaults.
    const input = this.inputSchema.parse(parameters);

    try {
      const value = await this.run(input, signal);
      if (Buffer.byteLength(JSON.stringify(value), 'utf8') > OUTPUT_MAX_BYTES) {
        yield this.error(
          this.oversizeMessage,
          ToolExecutionErrorType.ExternalAPIError
        );
        return;
      }
      yield { type: DraftToolFeedbackType.Result, isError: false, value };
    } catch (error) {
      if (signal?.aborted) throw new ToolAbortError();
      if (error instanceof EvaluationToolError) {
        yield this.error(error.llmError, error.errorType);
        return;
      }
      yield this.error(
        this.describeFailure(getHttpStatus(error)),
        ToolExecutionErrorType.ExternalAPIError
      );
    }
  }

  private describeFailure(status: number | undefined): string {
    const message =
      status === undefined ? undefined : this.statusMessages[status];
    if (message) return message;
    switch (status) {
      case 401:
        return `Authentication is required to ${this.action}. Sign in and try again.`;
      case 403:
        return 'Evaluations are not accessible in the selected organization. Check organization access and evaluation availability.';
      case 429:
        return `The request to ${this.action} was rate limited. Try again later.`;
      case undefined:
        return `Failed to ${this.action}. The request failed or the API returned an invalid response. ${this.failureNote}`.trim();
      default:
        return `Failed to ${this.action} (HTTP ${status}). ${this.failureNote}`.trim();
    }
  }

  private error(
    message: string,
    errorType: EvaluationToolError['errorType']
  ): DraftToolFeedback<TResult> {
    return {
      type: DraftToolFeedbackType.Result,
      isError: true,
      errorType,
      llmError: message,
      userError: message,
    };
  }
}
