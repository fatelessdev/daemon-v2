import { CloudSessionSearchCoverageReason } from '@factory/common/api/prem';
import { SessionTypeFilter } from '@factory/common/api/sessions';
import {
  DEFAULT_SESSION_SEARCH_SESSIONS,
  DEFAULT_SESSION_SEARCH_HITS_PER_SESSION,
  ToolExecutionErrorType,
} from '@factory/common/session';
import { SearchSessionsScope } from '@factory/droid-core/tools/definitions/cli/enums';
import { searchSessionsCliToolSchema } from '@factory/droid-core/tools/definitions/cli/schema';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { logInfo } from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';
import { resolveActiveOrgVisibility } from '@factory/runtime/auth';
import { assertNever } from '@factory/utils/errors';
import { planSessionSearchRegex } from '@factory/utils/session-search';

import { getRuntimeAuthConfig } from '@/environment';
import { getI18n } from '@/i18n';
import { formatDroidSearchResultsHuman } from '@/search/sessionSearch';
import { searchSessionsEverywhere } from '@/services/SessionSearchService';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

function invalidParameterFeedback(llmError: string): DraftToolFeedback<string> {
  return {
    type: DraftToolFeedbackType.Result,
    isError: true,
    errorType: ToolExecutionErrorType.InvalidParameterLLMError,
    llmError,
    userError: getI18n().t('common:sessionSearch.queryRejected'),
  };
}

function updatedAfter(since: string | undefined): number | undefined {
  if (since === undefined || since === '') return undefined;
  if (!/^\d{4}-\d{2}-\d{2}(?:T.+)?$/.test(since)) return Number.NaN;
  const day = since.slice(0, 10);
  const value = Date.parse(day);
  if (
    !Number.isFinite(value) ||
    new Date(value).toISOString().slice(0, 10) !== day
  )
    return Number.NaN;
  return Date.parse(since);
}

/** Identity escapes outside classes have no regex meaning. Keep syntax escapes intact. */
function normalizeSessionSearchRegex(query: string): string {
  let inClass = false;
  return query.replace(/\\[\s\S]|[[\]]/g, (part) => {
    if (part.startsWith('\\'))
      return !inClass && /[!"#%&',:;<=>@_`~-]/.test(part.slice(1))
        ? part.slice(1)
        : part;
    inClass = part === '[';
    return part;
  });
}

export class SearchSessionsCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string
> {
  async *execute(
    dependencies: Pick<CliClientToolDependencies, 'abortSignal' | 'sessionId'>,
    parameters: Record<string, unknown>
  ): AsyncGenerator<DraftToolFeedback<string>> {
    logInfo('[Tool] SearchSessions invoked', { toolName: 'SearchSessions' });
    const signal = dependencies.abortSignal;
    if (signal?.aborted) throw new ToolAbortError('Cancelled');
    const parsed = searchSessionsCliToolSchema.safeParse(parameters);
    if (!parsed.success) {
      yield invalidParameterFeedback('Invalid input');
      return;
    }
    const input = parsed.data;
    input.query = normalizeSessionSearchRegex(input.query);
    const planned = planSessionSearchRegex(input.query);
    const since = updatedAfter(input.since);
    if (!planned.ok || (since !== undefined && !(since >= 0))) {
      yield invalidParameterFeedback(
        !planned.ok
          ? planned.reason.replace(/^regex_/, 'Regex ').replaceAll('_', ' ')
          : 'Invalid since'
      );
      return;
    }

    const startedAt = performance.now();
    const visibility = await resolveActiveOrgVisibility(getRuntimeAuthConfig());
    const excludeSessionIds = [dependencies.sessionId];
    const scope = input.scope ?? SearchSessionsScope.Root;
    let sessionType: SessionTypeFilter;
    switch (scope) {
      case SearchSessionsScope.Root:
        sessionType = SessionTypeFilter.Sessions;
        break;
      case SearchSessionsScope.All:
        sessionType = SessionTypeFilter.All;
        break;
      case SearchSessionsScope.Subagent:
        sessionType = SessionTypeFilter.Subagent;
        break;
      default:
        assertNever(scope);
    }
    try {
      const { result } = await searchSessionsEverywhere({
        visibility,
        signal,
        match: 'regex',
        mode: 'regex',
        coordinateAlternatives: true,
        maxLimit: DEFAULT_SESSION_SEARCH_SESSIONS,
        excludeSessionIds,
        sessionType,
        rootSessionId: input.session_id,
        params: {
          query: input.query,
          limitSessions: input.limit ?? DEFAULT_SESSION_SEARCH_SESSIONS,
          limitHitsPerSession: DEFAULT_SESSION_SEARCH_HITS_PER_SESSION,
          ...(since === undefined ? {} : { updatedAfterMs: since }),
        },
      });
      if (signal?.aborted) throw new ToolAbortError('Cancelled');
      logInfo('[Tool] SearchSessions searched past sessions', {
        toolName: 'SearchSessions',
        count: result.sessions.length,
        durationMs: Math.round(performance.now() - startedAt),
      });
      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: sanitizeTerminalDisplayText(
          formatDroidSearchResultsHuman(result, {
            modelOutput: true,
            maxSessions: input.limit ?? DEFAULT_SESSION_SEARCH_SESSIONS,
          }) +
            (result.coverage?.cloud.reason ===
              CloudSessionSearchCoverageReason.UnsupportedMode ||
            (result.coverage?.cloud.complete === true &&
              result.coverage.cloud.reason ===
                CloudSessionSearchCoverageReason.SourceUnavailable)
              ? '\nLocal results only.'
              : ''),
          { stripSgr: true }
        ),
      };
    } catch (error) {
      if (signal?.aborted) throw new ToolAbortError('Cancelled');
      throw error;
    }
  }
}
