import { fetch } from '@factory/droid-core/api/fetch';
import { parseHTML } from 'linkedom';

import { tinyFishSearch } from './tinyfish';

/** One search hit, whichever engine found it. */
export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  date?: string;
}

export interface SearchOutcome {
  hits: SearchHit[];
  /** The engine that answered. */
  engine: 'TinyFish' | 'DuckDuckGo' | 'Bing';
  /** Engines that failed before it, and why. */
  skipped: string[];
}

const ENGINE_TIMEOUT_MS = 20_000;
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX = 100;
const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml',
  'Accept-Language': 'en-US,en;q=0.9',
};

// Repeating a query within a few minutes (a model re-searching the same
// words across turns) answers from memory instead of the network.
const cache = new Map<string, { at: number; outcome: SearchOutcome }>();

/**
 * TinyFish first (needs `TINYFISH_API_KEY`), then DuckDuckGo's HTML page,
 * then Bing's: the scraped engines need no key but turn bots away at times.
 */
export async function searchWeb(
  query: string,
  count: number,
  signal: AbortSignal | undefined
): Promise<SearchOutcome> {
  const key = `${count}:${query.trim().toLowerCase()}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.outcome;

  const skipped: string[] = [];
  const engines: Array<
    [SearchOutcome['engine'], () => Promise<SearchHit[]>]
  > = [
    ['TinyFish', () => tinyFishSearch(query, signal)],
    ['DuckDuckGo', () => searchDuckDuckGo(query, signal)],
    ['Bing', () => searchBing(query, signal)],
  ];
  for (const [engine, search] of engines) {
    try {
      const hits = (await search()).slice(0, count);
      if (hits.length === 0) {
        skipped.push(`${engine}: no results`);
        continue;
      }
      const outcome = { hits, engine, skipped };
      cache.delete(key);
      cache.set(key, { at: Date.now(), outcome });
      if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
      return outcome;
    } catch (error) {
      if (signal?.aborted) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      skipped.push(`${engine}: ${reason}`);
    }
  }
  throw new Error(`Every search engine failed — ${skipped.join('; ')}`);
}

/**
 * DuckDuckGo's HTML endpoint answers a plain GET with an "anomaly" challenge
 * (HTTP 202, no results) but a form POST, as its own page sends, with
 * results (jcode's finding).
 */
async function searchDuckDuckGo(
  query: string,
  signal: AbortSignal | undefined
): Promise<SearchHit[]> {
  const response = await fetch('https://html.duckduckgo.com/html/', {
    method: 'POST',
    headers: {
      ...BROWSER_HEADERS,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ q: query, kl: 'us-en' }).toString(),
    signal: withTimeout(signal),
    requestType: 'external',
    throwOnHttpError: false,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  const html = await response.text();
  const { document } = parseHTML(html);
  const hits: SearchHit[] = [];
  for (const block of document.querySelectorAll('.result')) {
    const link = block.querySelector('a.result__a');
    const url = link && unwrapDuckDuckGo(link.getAttribute('href') ?? '');
    if (!url || new URL(url).hostname.endsWith('duckduckgo.com')) continue;
    hits.push({
      title: text(link),
      url,
      snippet: text(block.querySelector('.result__snippet')),
    });
  }
  // A challenge page comes back 200 with no results; only then is it one.
  const challenge = /anomaly-modal|anomaly\.js|challenge-platform|cf-challenge/;
  if (hits.length === 0 && challenge.test(html)) {
    throw new Error('served a bot challenge instead of results');
  }
  return hits;
}

/** `//duckduckgo.com/l/?uddg=<encoded>&rut=…` → the destination. */
function unwrapDuckDuckGo(href: string): string | null {
  const absolute = href.startsWith('//') ? `https:${href}` : href;
  if (!URL.canParse(absolute)) return null;
  const parsed = new URL(absolute);
  const target = parsed.searchParams.get('uddg') ?? absolute;
  return /^https?:\/\//.test(target) ? target : null;
}

async function searchBing(
  query: string,
  signal: AbortSignal | undefined
): Promise<SearchHit[]> {
  const url = new URL('https://www.bing.com/search');
  url.searchParams.set('q', query);
  url.searchParams.set('setlang', 'en');
  const response = await fetch(url, {
    headers: BROWSER_HEADERS,
    signal: withTimeout(signal),
    requestType: 'external',
    throwOnHttpError: false,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  const html = await response.text();
  const { document } = parseHTML(html);
  const hits: SearchHit[] = [];
  for (const block of document.querySelectorAll('li.b_algo')) {
    const link = block.querySelector('h2 a');
    const url = link && unwrapBing(link.getAttribute('href') ?? '');
    if (!url) continue;
    hits.push({
      title: text(link),
      url,
      snippet: text(block.querySelector('.b_caption p, p')),
    });
  }
  if (hits.length === 0 && /captcha|challenge-platform/i.test(html)) {
    throw new Error('served a bot challenge instead of results');
  }
  return hits;
}

/**
 * Bing wraps some results as `bing.com/ck/a?…&u=a1<base64url destination>`.
 */
function unwrapBing(href: string): string | null {
  if (!URL.canParse(href)) return null;
  const parsed = new URL(href);
  if (!parsed.hostname.endsWith('bing.com')) {
    return /^https?:$/.test(parsed.protocol) ? href : null;
  }
  const wrapped = parsed.searchParams.get('u');
  if (!wrapped?.startsWith('a1')) return null;
  const target = Buffer.from(wrapped.slice(2), 'base64url').toString('utf8');
  return /^https?:\/\//.test(target) ? target : null;
}

function text(element: { textContent: string | null } | null): string {
  return element?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
}

function withTimeout(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(ENGINE_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
