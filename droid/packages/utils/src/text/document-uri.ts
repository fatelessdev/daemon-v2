import { ContextPathSchema } from '@factory/droid-sdk-core/protocol/context';

import type { DocumentUri } from './types';

// The URL parser resolves `.` and `..` path segments, so without this check
// `document://specs/../plan.md` would quietly become `specs/plan.md`.
const DOT_SEGMENT = /\/(?:\.|%2e){1,2}(?=[/?]|$)/i;

// The URL parser drops an empty port, so without this check
// `document://C:/plan.md` would quietly become `C/plan.md`.
const AUTHORITY_COLON = /^[^:]+:\/\/[^/?#]*:/;

function decode(component: string): string | undefined {
  try {
    return decodeURIComponent(component);
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
}

// `URL.canParse` is missing from browsers the web app still renders in.
function parseUrl(href: string): URL | undefined {
  try {
    return new URL(href);
  } catch (error) {
    // `new URL` rejects an unparseable value with a TypeError.
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}

/**
 * Whether `href` parses as a URL with the `document:` scheme, whether or not
 * {@link parseDocumentUri} accepts it.
 */
export function isWorkstreamDocScheme(href: string): boolean {
  return parseUrl(href)?.protocol === 'document:';
}

/**
 * Parses `document://<path>#<heading>`. Returns undefined for another scheme,
 * user info, a port, a query, a bad escape, or a path `ContextPathSchema`
 * refuses, such as an absolute or drive path, a `\`, or a `..` segment,
 * because callers read the path inside a shared folder.
 */
export function parseDocumentUri(uri: string): DocumentUri | undefined {
  const url = parseUrl(uri);
  if (url?.protocol !== 'document:') return undefined;

  const [beforeFragment = ''] = uri.split('#', 1);

  if (
    url.host === '' ||
    url.username !== '' ||
    url.password !== '' ||
    url.port !== '' ||
    url.search !== '' ||
    DOT_SEGMENT.test(beforeFragment) ||
    AUTHORITY_COLON.test(beforeFragment)
  )
    return undefined;

  // A URL with a scheme other than http, file, and the like reads the first
  // path segment as its host.
  const path = decode(`${url.host}${url.pathname}`);
  const heading = decode(url.hash.slice(1));

  if (
    path === undefined ||
    heading === undefined ||
    !ContextPathSchema.safeParse(path).success
  )
    return undefined;

  return { path, heading: heading === '' ? undefined : heading };
}
