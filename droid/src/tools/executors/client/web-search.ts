import { ToolExecutionErrorType } from '@factory/common/session';
import { fetch } from '@factory/droid-core/api/fetch';
import {
  ExaWebSearchToolResult,
  ParallelWebSearchToolResult,
  WebSearchExecutorInput,
  WebSearchToolResult,
  WebSearchToolResultSchema,
  YouWebSearchToolResult,
} from '@factory/droid-core/tools/definitions';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { ToolAbortError } from '@factory/logging/errors';
import { hasConfiguredTokenSourceSync } from '@factory/runtime/auth';
import { CredentialAvailability } from '@factory/utils/api';

import { getFactoryApiConfig } from '@/api/config';
import { getRuntimeAuthConfig } from '@/environment';
import { isHackbotAirgapSession } from '@/sandbox/hackbotAirgap';
import { shouldSearchWebLocally } from '@/sandbox/hackbotAirgapPolicy';
import { searchWebLocally } from '@/tools/executors/client/local-web';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

type DisplayWebSearchResult = ExaWebSearchToolResult['results'][number];
type YouWebSearchResultGroups = NonNullable<YouWebSearchToolResult['results']>;
type YouWebSearchResultItem = NonNullable<
  YouWebSearchResultGroups['web']
>[number];
type ParallelWebSearchResultItem =
  ParallelWebSearchToolResult['results'][number];

const MAX_DISPLAY_URL_LENGTH = 80;
const MAX_DISPLAY_SUMMARY_LENGTH = 200;

function truncateDisplayUrl(url: string): string {
  return url.length > MAX_DISPLAY_URL_LENGTH
    ? `${url.slice(0, MAX_DISPLAY_URL_LENGTH - 3)}...`
    : url;
}

function truncateDisplaySummary(summary: string): string {
  return summary.length > MAX_DISPLAY_SUMMARY_LENGTH
    ? `${summary.slice(0, MAX_DISPLAY_SUMMARY_LENGTH)}...`
    : summary;
}

interface GetFormattedResultParams {
  title: string;
  url?: string;
  publishedDate?: string | null;
  asOf?: string;
  author?: string | null;
  sources?: string;
  summary?: string;
  text?: string;
}

function isParallelWebSearchToolResult(
  result: WebSearchToolResult
): result is ParallelWebSearchToolResult {
  return (
    Array.isArray(result.results) &&
    result.results.some(
      (item) => typeof item === 'object' && item !== null && 'excerpts' in item
    )
  );
}

function isExaWebSearchToolResult(
  result: WebSearchToolResult
): result is ExaWebSearchToolResult {
  return Array.isArray(result.results);
}

function getFormattedResultEntry({
  title,
  url,
  publishedDate,
  asOf,
  author,
  sources,
  summary,
  text,
}: GetFormattedResultParams): string {
  const metadata = [];

  if (publishedDate) {
    metadata.push(`Published: ${publishedDate}`);
  }

  if (asOf) {
    metadata.push(`As of: ${asOf}`);
  }

  if (author) {
    metadata.push(`Author: ${author}`);
  }

  if (sources) {
    metadata.push(`Sources: ${sources}`);
  }

  const metadataLine = metadata.length > 0 ? `   ${metadata.join(' | ')}` : '';
  const description = summary || text;
  const displayDescription = description
    ? truncateDisplaySummary(description)
    : undefined;
  const summaryLine = description ? `\n   \n   ${displayDescription}` : '';

  return `**${title}**${url ? `\n   URL: ${truncateDisplayUrl(url)}` : ''}${metadataLine ? `\n${metadataLine}` : ''}${summaryLine}`;
}

function formatExaResults(results: DisplayWebSearchResult[]): string[] {
  return results.map((item) =>
    getFormattedResultEntry({
      title: item.title || 'Untitled',
      url: item.url,
      publishedDate: item.publishedDate,
      author: item.author,
      summary: item.summary,
      text: item.text,
    })
  );
}

function formatParallelResults(
  results: ParallelWebSearchResultItem[]
): string[] {
  return results.map((item) =>
    getFormattedResultEntry({
      title: item.title || 'Untitled',
      url: item.url,
      publishedDate: item.publish_date,
      summary: item.excerpts.join(' '),
    })
  );
}

function formatYouResults(result: YouWebSearchToolResult): string[] {
  const knowledge = result.results?.knowledge;
  const webResults = [
    ...(result.results?.web ?? []),
    ...(result.results?.news ?? []),
  ]
    .filter(
      (item): item is YouWebSearchResultItem & { title: string; url: string } =>
        Boolean(item.title && item.url)
    )
    .map((item) =>
      getFormattedResultEntry({
        title: item.title,
        url: item.url,
        publishedDate: item.page_age,
        author: item.authors?.[0],
        summary: item.description ?? item.snippets?.join(' '),
        text: item.contents?.markdown,
      })
    );

  const knowledgeEntries = Array.isArray(knowledge)
    ? knowledge.map((item, index) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          return getFormattedResultEntry({
            title: `Knowledge result ${index + 1}`,
            summary: String(item),
          });
        }

        const title =
          'title' in item && typeof item.title === 'string'
            ? item.title
            : `Knowledge result ${index + 1}`;
        const description =
          'description' in item && typeof item.description === 'string'
            ? item.description
            : undefined;
        const value =
          'value' in item &&
          (typeof item.value === 'string' ||
            typeof item.value === 'number' ||
            typeof item.value === 'boolean')
            ? String(item.value)
            : undefined;
        const summary =
          value === undefined
            ? description
            : `Value: ${value}${description ? `. ${description}` : ''}`;
        const asOf =
          'as_of' in item && typeof item.as_of === 'string'
            ? item.as_of
            : undefined;
        const attributions =
          'attribution' in item && Array.isArray(item.attribution)
            ? item.attribution
            : [];
        const attributionNames = attributions
          .flatMap((source: unknown) =>
            source &&
            typeof source === 'object' &&
            'name' in source &&
            typeof source.name === 'string'
              ? [source.name]
              : []
          )
          .join(', ');
        const sources =
          attributionNames ||
          ('source' in item && typeof item.source === 'string'
            ? item.source
            : undefined);

        return getFormattedResultEntry({
          title: `Knowledge: ${title}`,
          asOf,
          sources,
          summary,
        });
      })
    : [];

  return [...knowledgeEntries, ...webResults];
}

function getFormattedResults(result: WebSearchToolResult): string[] {
  if (isParallelWebSearchToolResult(result)) {
    return formatParallelResults(result.results);
  }

  if (isExaWebSearchToolResult(result)) {
    return formatExaResults(result.results);
  }

  return formatYouResults(result);
}

/**
 * `fetch` throws before sending when a header value is not Latin-1 encodable,
 * and both optional headers below carry unvalidated strings: BYOK model IDs are
 * user-authored settings and `--session-id` is a CLI flag. Neither is required
 * -- the backend generates a session ID when the header is absent and omits the
 * client model when it cannot resolve one -- so an unencodable value is dropped
 * rather than allowed to fail the whole search.
 */
const HEADER_SAFE_VALUE = /^[\x20-\x7e]+$/;

function buildOptionalHeader(
  name: string,
  value: string
): Record<string, string> {
  return HEADER_SAFE_VALUE.test(value) ? { [name]: value } : {};
}

function formatWebSearchResults(
  result: WebSearchToolResult,
  query: string
): string {
  const formattedResults = getFormattedResults(result);

  if (formattedResults.length === 0) {
    return `Web Search Results for: "${query}"\n\nNo results found.`;
  }

  const header = `Web Search Results for: "${query}"`;
  const separator = '\n\n---\n\n';
  const footer = `\nFound ${formattedResults.length} result${formattedResults.length === 1 ? '' : 's'}`;

  return `${header}\n\n${formattedResults.join(separator)}${footer}`;
}

export class WebSearchExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  WebSearchToolResult,
  never,
  WebSearchExecutorInput
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: WebSearchExecutorInput
  ): AsyncGenerator<DraftToolFeedback<WebSearchToolResult>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    if (
      shouldSearchWebLocally({
        airgappedSession: isHackbotAirgapSession(),
        airgapEnabled: getRuntimeAuthConfig().airgapEnabled === true,
        hasFactoryAuth: hasConfiguredTokenSourceSync(getRuntimeAuthConfig()),
      })
    ) {
      yield await searchWebLocally(dependencies, parameters);
      return;
    }

    const query =
      'query' in parameters ? parameters.query : parameters.objective;

    if (!query) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError:
          'query parameter (or objective, depending on the tool schema) is required and must be a string',
        userError: 'Invalid query provided',
      };
      return;
    }

    const apiConfig = getFactoryApiConfig();
    if (
      (await apiConfig.getCredentialAvailability?.()) ===
      CredentialAvailability.Absent
    ) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.EnvironmentStateError,
        llmError:
          'WebSearch searches through the Factory API, which needs a Factory login or FACTORY_API_KEY, and this session has neither.',
        userError: 'Web search needs a Factory login',
      };
      return;
    }

    try {
      const response = await fetch(
        '/api/tools/web-search',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...buildOptionalHeader('x-session-id', dependencies.sessionId),
            ...buildOptionalHeader(
              'x-client-model',
              dependencies.topLevelModel.id
            ),
          },
          body: JSON.stringify(parameters),
          signal: dependencies.abortSignal,
        },
        apiConfig
      );
      const result = WebSearchToolResultSchema.parse(await response.json());
      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: result,
        userValue: formatWebSearchResults(result, query),
      };
    } catch (error) {
      if (
        dependencies.abortSignal?.aborted ||
        (error instanceof Error && error.name === 'AbortError')
      ) {
        throw new ToolAbortError();
      }

      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ExternalAPIError,
        llmError: `Error performing web search: ${errorMessage}`,
        userError: 'Web search failed',
      };
    }
  }
}
