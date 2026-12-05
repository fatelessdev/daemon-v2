/**
 * FetchUrl and WebSearch for our build, which runs in airgap mode to stay off
 * Factory's servers while the machine itself has internet. Factory runs both
 * tools on its backend (`/api/tools/get-url-contents`, `/api/tools/web-search`);
 * here they run on this machine: TinyFish when `TINYFISH_API_KEY` is set,
 * otherwise (or when it fails) a local reader and scraped search engines.
 */
import { ToolExecutionErrorType } from '@factory/common/session';
import { fetch } from '@factory/droid-core/api/fetch';
import type {
  FetchUrlToolInput,
  FetchUrlToolResult,
  WebSearchExecutorInput,
  YouWebSearchToolResult,
} from '@factory/droid-core/tools/definitions';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import type { DraftToolFeedback } from '@factory/droid-core/tools/types';
import { ToolAbortError } from '@factory/logging/errors';

import { enforceSandboxNetworkAccess } from '@/sandbox/sandboxGuard';
import { withToolApprovedProxyHost } from '@/sandbox/SandboxPermissionPrompt';
import type { CliClientToolDependencies } from '@/tools/types';

import { blockedTarget } from './address-guard';
import { fitToBudget, htmlToMarkdown } from './html';
import { searchWeb, type SearchHit } from './search';
import { tinyFishFetch, tinyFishKey } from './tinyfish';

// The model sees at most 64 KiB of a tool result; leave room for the header
// and the list of the site's other pages.
const MARKDOWN_BUDGET = 52_000;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 10;
const MAX_BYTES = 5 * 1024 * 1024;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
// Less readable text than this from an HTML page is a script-built shell or
// a bot wall, not the page: a browser (TinyFish) reads it better.
const THIN_PAGE_CHARS = 200;
const DEFAULT_RESULTS = 5;
const MAX_RESULTS = 10;
const PAGE_TEXT_BUDGET = 8_000;

type FetchFeedback = DraftToolFeedback<FetchUrlToolResult>;

interface FetchUrlHelpers {
  isFactoryDocsUrl(url: URL): boolean;
  toFactoryDocsMarkdownUrl(url: URL): URL;
  format(result: FetchUrlToolResult, url: string): string;
  curlHint(): string;
}

/** A page read locally, or why it could not be. */
type LocalRead =
  | { ok: true; result: FetchUrlToolResult; thin: boolean }
  | {
      ok: false;
      error: string;
      userError: string;
      retryable: boolean;
      blocked?: boolean;
    };

export async function fetchUrlLocally(
  dependencies: CliClientToolDependencies,
  parameters: FetchUrlToolInput,
  helpers: FetchUrlHelpers
): Promise<FetchFeedback> {
  const requested = new URL(parameters.url);
  // Factory's docs serve every page as Markdown at `<path>.md`.
  const start = helpers.isFactoryDocsUrl(requested)
    ? helpers.toFactoryDocsMarkdownUrl(requested)
    : requested;
  const local = await readLocally(dependencies, parameters, start);
  if (local.ok && !local.thin) {
    return done(local.result, parameters.url, helpers);
  }
  if (!local.ok && local.blocked) {
    // Refused by the address guard or the sandbox: never hand it elsewhere.
    return failure(local.error, local.userError);
  }
  if (tinyFishKey() && (local.ok || local.retryable)) {
    try {
      const [page] = await tinyFishFetch(
        [start.href],
        dependencies.abortSignal
      );
      if (page) {
        return done(
          {
            markdown: fitToBudget(page.text.trim(), MARKDOWN_BUDGET),
            title: page.title,
            effectiveUrl: URL.canParse(page.finalUrl)
              ? page.finalUrl
              : start.href,
            metadata: {
              url: page.finalUrl,
              statusCode: 200,
              error: null,
              title: page.title,
            },
          },
          parameters.url,
          helpers
        );
      }
    } catch (error) {
      if (dependencies.abortSignal?.aborted) throw new ToolAbortError();
      if (!local.ok) {
        const reason = error instanceof Error ? error.message : String(error);
        return failure(
          `${local.error}; ${reason}.${helpers.curlHint()}`,
          local.userError
        );
      }
    }
  }
  return local.ok
    ? done(local.result, parameters.url, helpers)
    : failure(`${local.error}.${helpers.curlHint()}`, local.userError);
}

async function readLocally(
  dependencies: CliClientToolDependencies,
  parameters: FetchUrlToolInput,
  start: URL
): Promise<LocalRead> {
  const deadline = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const signal = dependencies.abortSignal
    ? AbortSignal.any([dependencies.abortSignal, deadline])
    : deadline;
  let current = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const refused = await blockedTarget(current);
    if (refused) {
      return { ...miss(refused, false, 'URL fetch refused'), blocked: true };
    }
    const denial = await enforceSandboxNetworkAccess(current.href, {
      toolCallId: dependencies.toolCallId,
      toolName: 'FetchUrl',
      toolInput: parameters,
      // Droid 1.27.0: the permission prompt is cancelled with the call.
      abortSignal: dependencies.abortSignal,
      requestPermissionFn: dependencies.requestPermissionFn,
    });
    if (denial) {
      return { ...miss(denial, false, denial), blocked: true };
    }
    let response: Response;
    try {
      const hopUrl = current;
      response = await withToolApprovedProxyHost(hopUrl.hostname, () =>
        fetch(hopUrl.href, {
          method: 'GET',
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
            Accept:
              'text/html,application/xhtml+xml,text/markdown,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.5',
            'Accept-Language': 'en-US,en;q=0.9',
          },
          redirect: 'manual',
          signal,
          requestType: 'external',
          throwOnHttpError: false,
        })
      );
    } catch (error) {
      if (dependencies.abortSignal?.aborted) throw new ToolAbortError();
      const reason = deadline.aborted
        ? `timed out after ${FETCH_TIMEOUT_MS / 1000} s`
        : error instanceof Error
          ? error.message
          : String(error);
      return miss(`Fetching ${current.href} failed: ${reason}`, true);
    }
    if (REDIRECTS.has(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location || !URL.canParse(location, current)) {
        return miss(`${current.href} redirected without a valid Location`, false);
      }
      current = new URL(location, current);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      // A missing page is the answer; a refusal or an outage may not be.
      const retryable = response.status !== 404 && response.status !== 410;
      return miss(`${current.href} returned HTTP ${response.status}`, retryable);
    }
    const body = await readBounded(response);
    if (body === null) {
      return miss(`${current.href} is over ${MAX_BYTES / 1024 / 1024} MB`, false);
    }
    const mediaType =
      response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ??
      '';
    const isHtml =
      mediaType === 'text/html' ||
      mediaType === 'application/xhtml+xml' ||
      (!mediaType && /^\s*<(!doctype html|html)/i.test(body));
    if (!isHtml && !isText(mediaType)) {
      const kind = mediaType || 'of an unknown type';
      return miss(`${current.href} is ${kind}, not a text page`, true);
    }
    let markdown = body.trim();
    let title: string | null = null;
    let linkedUrls: string[] = [];
    if (isHtml) {
      try {
        const page = htmlToMarkdown(body, current.href);
        markdown = page.markdown;
        title = page.title;
        linkedUrls = page.sameSiteLinks;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return miss(`Could not read ${current.href}: ${reason}`, true);
      }
    }
    return {
      ok: true,
      thin: isHtml && markdown.replace(/\s+/g, ' ').length < THIN_PAGE_CHARS,
      result: {
        markdown: fitToBudget(markdown, MARKDOWN_BUDGET),
        title,
        effectiveUrl: current.href,
        metadata: {
          url: current.href,
          statusCode: response.status,
          error: null,
          title,
        },
        ...(linkedUrls.length > 0 ? { linkedUrls } : {}),
      },
    };
  }
  return miss(`${start.href} redirected more than ${MAX_REDIRECTS} times`, false);
}

function miss(
  error: string,
  retryable: boolean,
  userError = 'URL fetch failed'
): LocalRead {
  return { ok: false, error, userError, retryable };
}

function isText(mediaType: string): boolean {
  return (
    mediaType.startsWith('text/') ||
    mediaType === 'application/json' ||
    mediaType.endsWith('+json') ||
    mediaType === 'application/xml' ||
    mediaType.endsWith('+xml') ||
    mediaType === 'application/javascript'
  );
}

/** The body as text, or null past the size cap. */
async function readBounded(response: Response): Promise<string | null> {
  if (Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel();
    return null;
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

function done(
  result: FetchUrlToolResult,
  url: string,
  helpers: FetchUrlHelpers
): FetchFeedback {
  return {
    type: DraftToolFeedbackType.Result,
    isError: false,
    value: result,
    userValue: helpers.format(result, url),
  };
}

function failure(llmError: string, userError: string): FetchFeedback {
  return {
    type: DraftToolFeedbackType.Result,
    isError: true,
    errorType: ToolExecutionErrorType.ExternalAPIError,
    llmError,
    userError,
  };
}

/**
 * WebSearch with Factory's "you" inputs (`query`, `numResults`, `text`); the
 * "parallel" shape's `objective` and `searchQueries` are read too.
 */
export async function searchWebLocally(
  dependencies: CliClientToolDependencies,
  parameters: WebSearchExecutorInput
): Promise<DraftToolFeedback<YouWebSearchToolResult>> {
  const input = parameters as Record<string, unknown>;
  const query = String(
    (Array.isArray(input.searchQueries) && input.searchQueries[0]) ||
      input.query ||
      input.objective ||
      ''
  )
    .trim()
    .slice(0, 400);
  if (!query) {
    return {
      type: DraftToolFeedbackType.Result,
      isError: true,
      errorType: ToolExecutionErrorType.InvalidParameterLLMError,
      llmError: 'query is required and must be a non-empty string',
      userError: 'Invalid query provided',
    };
  }
  const count = Math.min(
    MAX_RESULTS,
    Math.max(1, Number(input.numResults) || DEFAULT_RESULTS)
  );
  let hits: SearchHit[];
  let engine: string;
  try {
    ({ hits, engine } = await searchWeb(
      query,
      count,
      dependencies.abortSignal
    ));
  } catch (error) {
    if (dependencies.abortSignal?.aborted) throw new ToolAbortError();
    const reason = error instanceof Error ? error.message : String(error);
    const url = /https?:\/\/[^\s"'<>]+/.exec(query)?.[0];
    return {
      type: DraftToolFeedbackType.Result,
      isError: true,
      errorType: ToolExecutionErrorType.ExternalAPIError,
      llmError: `Web search failed: ${reason}.${url ? ` The query names ${url}; FetchUrl can read it directly.` : ''}`,
      userError: 'Web search failed',
    };
  }

  // `text: true` asks for each result's page as well: one TinyFish call reads
  // up to ten of them in a browser.
  const pages = new Map<string, string>();
  if (input.text === true && tinyFishKey()) {
    try {
      for (const page of await tinyFishFetch(
        hits.map((hit) => hit.url),
        dependencies.abortSignal
      )) {
        pages.set(page.url, fitToBudget(page.text.trim(), PAGE_TEXT_BUDGET));
      }
    } catch {
      if (dependencies.abortSignal?.aborted) throw new ToolAbortError();
      // The snippets still answer; the pages were extra.
    }
  }

  const web = hits.map((hit) => ({
    title: hit.title,
    url: hit.url,
    description: hit.snippet || undefined,
    page_age: hit.date,
    ...(pages.has(hit.url)
      ? { contents: { markdown: pages.get(hit.url) } }
      : {}),
  }));
  return {
    type: DraftToolFeedbackType.Result,
    isError: false,
    value: { results: { web } },
    userValue: formatHits(query, engine, web),
  };
}

/** Whole URLs (the model fetches them next) and whole page text when asked. */
function formatHits(
  query: string,
  engine: string,
  web: Array<{
    title: string;
    url: string;
    description?: string;
    page_age?: string;
    contents?: { markdown?: string };
  }>
): string {
  const header = `Web Search Results for: "${query}" (via ${engine})`;
  if (web.length === 0) return `${header}\n\nNo results found.`;
  const entries = web.map((item, index) => {
    const lines = [`${index + 1}. **${item.title}**`, `   URL: ${item.url}`];
    if (item.page_age) lines.push(`   Published: ${item.page_age}`);
    if (item.description) lines.push(`   ${item.description}`);
    if (item.contents?.markdown) {
      lines.push('', '   Page content:', '', item.contents.markdown);
    }
    return lines.join('\n');
  });
  return `${header}\n\n${entries.join('\n\n---\n\n')}\n\nFound ${web.length} result${web.length === 1 ? '' : 's'}`;
}
