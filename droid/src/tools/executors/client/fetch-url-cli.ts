import { ToolExecutionErrorType } from '@factory/common/session';
import { fetch } from '@factory/droid-core/api/fetch';
import {
  FACTORY_DOCS_ORIGINS,
  FACTORY_DOCS_PAGES,
  FETCH_URL_AUTH_REQUIRED_USER_ERROR,
  FetchUrlToolResult,
  FetchUrlToolInput,
  GetUrlContentsRequestSchema,
  GetUrlContentsResponseSchema,
  type GetUrlContentsRequest,
} from '@factory/droid-core/tools/definitions';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import { ToolAbortError } from '@factory/logging/errors';
import { getCustomerPremOrigin } from '@factory/runtime/auth';
import { CredentialAvailability } from '@factory/utils/api';

import { getFactoryApiConfig } from '@/api/config';
import { getRuntimeAuthConfig } from '@/environment';
import { enforceSandboxNetworkAccess } from '@/sandbox/sandboxGuard';
import { withToolApprovedProxyHost } from '@/sandbox/SandboxPermissionPrompt';
import { fetchUrlLocally } from '@/tools/executors/client/local-web';
import {
  buildSignInRequiredError,
  isSignInWall,
} from '@/tools/executors/client/fetch-url-sign-in';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

// Helper function to format fetched URL content nicely
function formatFetchedUrlContent(
  result: FetchUrlToolResult,
  url: string
): string {
  const { markdown, title, metadata, linkedUrls } = result;

  if (!markdown) {
    return `URL Content from: "${url}"\n\nNo content found.`;
  }

  const header = `URL Content from: "${url}"`;
  const titleLine = title ? `\nTitle: ${title}` : '';
  const metadataLine = metadata?.statusCode
    ? `\nStatus: ${metadata.statusCode}`
    : '';

  const contentHeader = `\nMarkdown content:\n`;

  // Add linked URLs section if present
  const linkedUrlsSection =
    linkedUrls && linkedUrls.length > 0
      ? `\n\nLinked URLs found in content:\n${linkedUrls.map((linkedUrl) => `- ${linkedUrl}`).join('\n')}`
      : '';

  return `${header}${titleLine}${metadataLine}${contentHeader}\n${markdown}${linkedUrlsSection}`;
}

function makeToolError(
  errorType: ToolExecutionErrorType,
  llmError: string,
  userError: string
): DraftToolFeedback<FetchUrlToolResult> {
  return {
    type: DraftToolFeedbackType.Result,
    isError: true,
    errorType,
    llmError,
    userError,
  };
}

function isHttpUrl(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  return parsed.protocol === 'http:' || parsed.protocol === 'https:';
}

function makeInvalidEffectiveUrlError(): DraftToolFeedback<FetchUrlToolResult> {
  return makeToolError(
    ToolExecutionErrorType.ToolInternalError,
    'FetchUrl failed closed because the effective URL was missing or invalid',
    'URL fetch failed sandbox validation'
  );
}

// The automatic curl/wget fallback was removed; instead, when the Factory fetch
// service can't return content, tell the agent it can fetch the URL itself. We
// intentionally omit the URL from the hint: the agent already sees the failed
// tool call and its parameters, so it can decide how to proceed.
function curlMitigationHint(): string {
  return ` If you still need this content, you can fetch it yourself with the Execute tool, e.g. \`curl -sSL --max-time 30 -- "<url>"\`.`;
}

const LOCAL_DOCS_FETCH_TIMEOUT_MS = 30_000;
const LOCAL_DOCS_MAX_REDIRECTS = 5;
const LOCAL_DOCS_MAX_BYTES = 5 * 1024 * 1024;
const LOCAL_DOCS_CONTENT_TYPES = new Set([
  'text/markdown',
  'text/x-markdown',
  'text/plain',
]);

function isFactoryDocsUrl(url: URL): boolean {
  return (
    FACTORY_DOCS_ORIGINS.includes(url.origin) && !url.username && !url.password
  );
}

// The docs site serves every page as raw Markdown at `<path>.md` and its index
// at `/llms.txt`, so the local path never has to convert HTML.
function toFactoryDocsMarkdownUrl(url: URL): URL {
  const markdownUrl = new URL(url);
  markdownUrl.hash = '';
  const path = markdownUrl.pathname.replace(/\/+$/, '');
  if (path === '') {
    markdownUrl.pathname = '/llms.txt';
  } else if (!/\.(md|txt)$/i.test(path)) {
    markdownUrl.pathname = `${path}.md`;
  }
  return markdownUrl;
}

function makeLocalDocsTooLargeError(): DraftToolFeedback<FetchUrlToolResult> {
  return makeToolError(
    ToolExecutionErrorType.ExternalAPIError,
    `Factory docs response exceeded ${LOCAL_DOCS_MAX_BYTES} bytes.${curlMitigationHint()}`,
    'URL fetch failed'
  );
}

async function readFactoryDocsResponse(
  response: Response,
  effectiveUrl: URL,
  requestedUrl: string
): Promise<DraftToolFeedback<FetchUrlToolResult>> {
  if (!response.ok) {
    await response.body?.cancel();
    return makeToolError(
      ToolExecutionErrorType.ExternalAPIError,
      `Factory docs returned HTTP ${response.status}.${curlMitigationHint()}`,
      'URL fetch failed'
    );
  }
  const mediaType =
    response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ??
    '';
  if (!LOCAL_DOCS_CONTENT_TYPES.has(mediaType)) {
    await response.body?.cancel();
    return makeToolError(
      ToolExecutionErrorType.ExternalAPIError,
      `Factory docs returned unsupported content type "${mediaType || 'unknown'}".${curlMitigationHint()}`,
      'URL fetch failed'
    );
  }
  if (Number(response.headers.get('content-length')) > LOCAL_DOCS_MAX_BYTES) {
    await response.body?.cancel();
    return makeLocalDocsTooLargeError();
  }
  let markdown = '';
  if (response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > LOCAL_DOCS_MAX_BYTES) {
          await reader.cancel();
          return makeLocalDocsTooLargeError();
        }
        markdown += decoder.decode(value, { stream: true });
      }
      markdown += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  }
  const result: FetchUrlToolResult = {
    markdown,
    title: null,
    effectiveUrl: effectiveUrl.href,
    metadata: {
      url: effectiveUrl.href,
      statusCode: response.status,
      error: null,
      title: null,
    },
  };
  return {
    type: DraftToolFeedbackType.Result,
    isError: false,
    value: result,
    userValue: formatFetchedUrlContent(result, requestedUrl),
  };
}

/**
 * Customer deployments deny the Factory fetch route and Prem does not serve
 * it, so Factory docs are fetched directly from this machine instead. Only docs
 * origins are reachable here: redirects are followed by hand so every hop stays
 * on a docs origin and passes the sandbox before it is requested.
 */
async function fetchFactoryDocsLocally(
  dependencies: CliClientToolDependencies,
  parameters: FetchUrlToolInput
): Promise<DraftToolFeedback<FetchUrlToolResult>> {
  const requestedUrl = new URL(parameters.url);
  if (!isFactoryDocsUrl(requestedUrl)) {
    return makeToolError(
      ToolExecutionErrorType.InvalidParameterLLMError,
      `FetchUrl can only read ${FACTORY_DOCS_PAGES} on this customer deployment.${curlMitigationHint()}`,
      'URL fetch is limited to Factory docs on this deployment'
    );
  }

  let remainingFetchTimeMs = LOCAL_DOCS_FETCH_TIMEOUT_MS;
  let currentUrl = toFactoryDocsMarkdownUrl(requestedUrl);
  for (let hop = 0; hop <= LOCAL_DOCS_MAX_REDIRECTS; hop++) {
    // Kept outside the network try/catch, like the cloud path below, so a
    // failed approval flow is never reported as a fetch failure with a curl
    // hint for a URL the sandbox did not approve.
    const denial = await enforceSandboxNetworkAccess(currentUrl.href, {
      toolCallId: dependencies.toolCallId,
      toolName: 'FetchUrl',
      toolInput: parameters,
      abortSignal: dependencies.abortSignal,
      requestPermissionFn: dependencies.requestPermissionFn,
    });
    if (denial) {
      return makeToolError(
        ToolExecutionErrorType.ToolInternalError,
        denial,
        denial
      );
    }

    // Approval waits do not spend the shared network budget across hops.
    const fetchStartedAt = performance.now();
    const timeout = AbortSignal.timeout(
      Math.max(0, Math.ceil(remainingFetchTimeMs))
    );
    const signal = dependencies.abortSignal
      ? AbortSignal.any([dependencies.abortSignal, timeout])
      : timeout;
    let location: string | null;
    try {
      const hopUrl = currentUrl;
      const response = await withToolApprovedProxyHost(hopUrl.hostname, () =>
        fetch(hopUrl.href, {
          method: 'GET',
          headers: { Accept: 'text/markdown, text/plain;q=0.9' },
          redirect: 'manual',
          signal,
          requestType: 'external',
          throwOnHttpError: false,
        })
      );

      if (response.status < 300 || response.status >= 400) {
        return await readFactoryDocsResponse(
          response,
          currentUrl,
          parameters.url
        );
      }

      await response.body?.cancel();
      location = response.headers.get('location');
    } catch (error) {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
      return makeToolError(
        ToolExecutionErrorType.ExternalAPIError,
        `Failed to fetch Factory docs directly: ${error instanceof Error ? error.message : 'Unknown error'}.${curlMitigationHint()}`,
        'URL fetch failed'
      );
    }

    remainingFetchTimeMs -= performance.now() - fetchStartedAt;
    const nextUrl =
      location && URL.canParse(location, currentUrl)
        ? new URL(location, currentUrl)
        : null;
    if (!nextUrl || !isFactoryDocsUrl(nextUrl)) {
      return makeToolError(
        ToolExecutionErrorType.ToolInternalError,
        'FetchUrl failed closed because Factory docs redirected outside the docs site',
        'URL fetch failed sandbox validation'
      );
    }
    currentUrl = nextUrl;
  }
  return makeToolError(
    ToolExecutionErrorType.ExternalAPIError,
    `Factory docs redirected more than ${LOCAL_DOCS_MAX_REDIRECTS} times.${curlMitigationHint()}`,
    'URL fetch failed'
  );
}

async function makeSignInRequiredError(
  dependencies: CliClientToolDependencies,
  url: string,
  reason: string
): Promise<DraftToolFeedback<FetchUrlToolResult>> {
  const { llmError, userError } = await buildSignInRequiredError({
    url,
    reason,
    modelId: dependencies.topLevelModel.id,
    abortSignal: dependencies.abortSignal,
  });
  return makeToolError(
    ToolExecutionErrorType.EnvironmentStateError,
    llmError,
    userError
  );
}

export class FetchUrlExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  FetchUrlToolResult,
  never,
  FetchUrlToolInput
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: FetchUrlToolInput
  ): AsyncGenerator<DraftToolFeedback<FetchUrlToolResult>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }

    const { url } = parameters;

    // Reject non-HTTP(S) schemes to prevent file:// and other local access
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          llmError: `Unsupported URL scheme: ${parsed.protocol} — only http and https are allowed`,
          userError: 'Only http and https URLs are supported',
        };
        return;
      }
    } catch {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: `Invalid URL: ${url}`,
        userError: 'Invalid URL provided',
      };
      return;
    }

    if (getCustomerPremOrigin(getRuntimeAuthConfig())) {
      yield await fetchFactoryDocsLocally(dependencies, parameters);
      return;
    }

    // Our build: airgap keeps Droid off Factory's servers, so pages are read
    // from this machine (local-web), Factory's docs included.
    if (getRuntimeAuthConfig().airgapEnabled) {
      yield await fetchUrlLocally(dependencies, parameters, {
        isFactoryDocsUrl,
        toFactoryDocsMarkdownUrl,
        format: formatFetchedUrlContent,
        curlHint: curlMitigationHint,
      });
      return;
    }

    const apiConfig = getFactoryApiConfig();
    if (
      (await apiConfig.getCredentialAvailability?.()) ===
      CredentialAvailability.Absent
    ) {
      yield makeToolError(
        ToolExecutionErrorType.EnvironmentStateError,
        `FetchUrl fetches pages through the Factory API, which needs a Factory login or FACTORY_API_KEY, and this session has neither.${curlMitigationHint()}`,
        'URL fetch needs a Factory login'
      );
      return;
    }

    // The backend finds the Slack session behind the request by this id, and
    // that session decides whose channels a Slack link is judged by. A local
    // session id that is not a UUID names no session there.
    const sessionId = GetUrlContentsRequestSchema.shape.sessionId
      .unwrap()
      .safeParse(dependencies.sessionId);

    let parsedResponse: ReturnType<
      typeof GetUrlContentsResponseSchema.safeParse
    >;
    try {
      const response = await fetch(
        '/api/tools/get-url-contents',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            url,
            ...(sessionId.success && { sessionId: sessionId.data }),
          } satisfies GetUrlContentsRequest),
          signal: dependencies.abortSignal,
        },
        apiConfig
      );
      // Validate the backend response shape. A malformed payload (for example,
      // one missing the canonical effective URL) fails closed rather than
      // surfacing unvalidated content.
      parsedResponse = GetUrlContentsResponseSchema.safeParse(
        await response.json()
      );
    } catch (error) {
      if (
        dependencies.abortSignal?.aborted ||
        (error instanceof Error && error.name === 'AbortError')
      ) {
        throw new ToolAbortError();
      }
      yield makeToolError(
        ToolExecutionErrorType.ExternalAPIError,
        `Failed to fetch URL content from the Factory API.${curlMitigationHint()}`,
        'URL fetch failed'
      );
      return;
    }

    if (!parsedResponse.success) {
      yield makeInvalidEffectiveUrlError();
      return;
    }

    const result = parsedResponse.data;

    // Backend returned a structured error — surface it, plus a hint that the
    // agent can fetch the URL manually now that the curl/wget fallback is gone.
    if (!result.data) {
      // A page that answers 401/403 needs credentials curl does not have
      // either, so point at connectors instead of the curl fallback.
      if (result.error?.userError === FETCH_URL_AUTH_REQUIRED_USER_ERROR) {
        yield await makeSignInRequiredError(
          dependencies,
          url,
          'requires authentication'
        );
        return;
      }
      yield makeToolError(
        result.error?.type ?? ToolExecutionErrorType.ExternalAPIError,
        `${result.error?.llmError ?? 'Failed to fetch URL content'}${curlMitigationHint()}`,
        result.error?.userError ?? 'URL fetch failed'
      );
      return;
    }

    const apiResult = result.data;

    // Revalidate the backend's canonical effective URL against the sandbox
    // before surfacing content. The backend resolves redirects server-side, so a
    // denied final host must fail closed here even though the request itself ran
    // on trusted infrastructure. These security fail-closed paths intentionally
    // omit the curl hint so we never suggest curling a blocked URL.
    if (!isHttpUrl(apiResult.effectiveUrl)) {
      yield makeInvalidEffectiveUrlError();
      return;
    }
    const denial = await enforceSandboxNetworkAccess(apiResult.effectiveUrl, {
      toolCallId: dependencies.toolCallId,
      toolName: 'FetchUrl',
      toolInput: parameters,
      abortSignal: dependencies.abortSignal,
      requestPermissionFn: dependencies.requestPermissionFn,
    });
    if (denial) {
      yield makeToolError(
        ToolExecutionErrorType.ToolInternalError,
        denial,
        denial
      );
      return;
    }

    if (isSignInWall(url, apiResult)) {
      yield await makeSignInRequiredError(
        dependencies,
        url,
        'redirected to a sign-in page'
      );
      return;
    }

    yield {
      type: DraftToolFeedbackType.Result,
      isError: false,
      value: apiResult,
      userValue: formatFetchedUrlContent(apiResult, url),
    };
  }
}
