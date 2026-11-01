import { fetch } from '@factory/droid-core/api/fetch';

/**
 * TinyFish's Search and Fetch APIs (docs.tinyfish.ai): free within a daily
 * allowance (12,000 searches and 1,000 fetched URLs at the time of writing),
 * keyed by `TINYFISH_API_KEY`. Search results come from a live browser, and
 * Fetch renders the page in one, which reads pages built with JavaScript.
 */
const SEARCH_URL = 'https://api.search.tinyfish.ai';
const FETCH_URL = 'https://api.fetch.tinyfish.ai';
// Fetch's backend allows 110 s per URL behind a 120 s ceiling.
const FETCH_TIMEOUT_MS = 150_000;
const SEARCH_TIMEOUT_MS = 30_000;

export interface TinyFishSearchResult {
  title: string;
  url: string;
  snippet: string;
  date?: string;
}

export interface TinyFishPage {
  url: string;
  finalUrl: string;
  title: string | null;
  text: string;
}

export class TinyFishError extends Error {
  constructor(
    message: string,
    /** HTTP status, when TinyFish answered. */
    readonly status?: number
  ) {
    super(message);
  }
}

export function tinyFishKey(): string | undefined {
  return process.env.TINYFISH_API_KEY?.trim() || undefined;
}

export async function tinyFishSearch(
  query: string,
  signal: AbortSignal | undefined
): Promise<TinyFishSearchResult[]> {
  const key = tinyFishKey();
  if (!key) throw new TinyFishError('TINYFISH_API_KEY is not set');
  const url = new URL(SEARCH_URL);
  url.searchParams.set('query', query);
  const response = await fetch(url, {
    headers: { 'X-API-Key': key, Accept: 'application/json' },
    signal: withTimeout(signal, SEARCH_TIMEOUT_MS),
    requestType: 'external',
    throwOnHttpError: false,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new TinyFishError(describeStatus(response.status), response.status);
  }
  const body = (await response.json()) as {
    results?: Array<{
      title?: string;
      url?: string;
      snippet?: string;
      date?: string;
    }>;
  };
  return (body.results ?? []).flatMap((result) =>
    result.url
      ? [
          {
            title: result.title?.trim() || result.url,
            url: result.url,
            snippet: result.snippet?.trim() ?? '',
            date: result.date,
          },
        ]
      : []
  );
}

/** Pages as Markdown, in the order asked; a page TinyFish could not read is left out. */
export async function tinyFishFetch(
  urls: string[],
  signal: AbortSignal | undefined
): Promise<TinyFishPage[]> {
  const key = tinyFishKey();
  if (!key) throw new TinyFishError('TINYFISH_API_KEY is not set');
  const response = await fetch(FETCH_URL, {
    method: 'POST',
    headers: {
      'X-API-Key': key,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ urls: urls.slice(0, 10), format: 'markdown' }),
    signal: withTimeout(signal, FETCH_TIMEOUT_MS),
    requestType: 'external',
    throwOnHttpError: false,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new TinyFishError(describeStatus(response.status), response.status);
  }
  const body = (await response.json()) as {
    results?: Array<{
      url?: string;
      final_url?: string;
      title?: string;
      text?: string;
    }>;
    errors?: Array<{ url?: string; error?: string; status?: number }>;
  };
  const pages = (body.results ?? []).flatMap((page) =>
    page.url && page.text?.trim()
      ? [
          {
            url: page.url,
            finalUrl: page.final_url || page.url,
            title: page.title?.trim() || null,
            text: page.text,
          },
        ]
      : []
  );
  if (pages.length === 0 && body.errors?.length) {
    const [first] = body.errors;
    throw new TinyFishError(
      `TinyFish could not read the page (${first.error ?? 'error'}` +
        `${first.status ? `, HTTP ${first.status}` : ''})`
    );
  }
  return pages;
}

function describeStatus(status: number): string {
  switch (status) {
    case 401:
      return 'TinyFish rejected TINYFISH_API_KEY (HTTP 401)';
    case 402:
      return "TinyFish's free daily allowance is used up (HTTP 402)";
    case 429:
      return 'TinyFish is rate limiting requests (HTTP 429)';
    default:
      return `TinyFish returned HTTP ${status}`;
  }
}

function withTimeout(
  signal: AbortSignal | undefined,
  ms: number
): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
