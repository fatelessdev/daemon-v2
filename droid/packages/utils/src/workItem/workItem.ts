import type { ParsedWorkItem } from './types';

// Linear issue keys look like TEAM-123.
const TICKET_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
const SCHEME_PATTERN = /^[a-zA-Z][\w+.-]*:\/\//;

function toTicketId(candidate: string | undefined): string | null {
  if (!candidate || !TICKET_KEY_PATTERN.test(candidate)) {
    return null;
  }
  return candidate.toUpperCase();
}

/**
 * The stored URL is persisted plaintext and exported to analytics, so this is
 * a disclosure boundary: credentials, the query string, and the fragment
 * never carry Linear work-item identity but can carry tokens, so none of them
 * may survive. A WHATWG URL serializes from a closed set of components
 * (scheme, username/password, host, port, path, query, fragment); rebuilding
 * from `origin` + `pathname` keeps only scheme/host/port/path by
 * construction, so the other components are dropped wholesale rather than
 * cleared field by field.
 */
function toIdentityOnlyUrl(parsed: URL): URL {
  return new URL(`${parsed.origin}${parsed.pathname}`);
}

/**
 * Index of the first `issue` path segment immediately followed by a valid
 * ticket key, or -1. Requiring the pair (not just any `issue` segment) keeps
 * workspaces or slugs literally named "issue" from confusing key
 * extraction.
 */
function findIssueKeyPairIndex(segments: string[]): number {
  for (let i = 0; i + 1 < segments.length; i++) {
    if (
      segments[i] === 'issue' &&
      TICKET_KEY_PATTERN.test(segments[i + 1] ?? '')
    ) {
      return i;
    }
  }
  return -1;
}

/**
 * Recognizes a Linear work-item URL and strips the parts we refuse to
 * persist; the authoritative ticket extraction for analytics happens
 * offline. Credentials, the query string, and the fragment are always
 * dropped (they can carry tokens and never carry Linear identity). The path
 * is kept lossless: slugs stay as given, and slug-content sensitivity is
 * handled by the field's CMEK classification, not by rewriting URLs here.
 *
 * Prepends `https://` when the scheme is missing. Returns null when the input
 * is not a usable http(s) URL or does not belong to Linear (callers
 * hard-reject those).
 */
export function parseWorkItemUrl(raw: string): ParsedWorkItem | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const candidate = SCHEME_PATTERN.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  if (!URL.canParse(candidate)) {
    return null;
  }
  const parsed = new URL(candidate);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
  if (host !== 'linear.app' && !host.endsWith('.linear.app')) {
    // Not a Linear URL — reject so random URLs are never stored.
    return null;
  }

  const normalized = toIdentityOnlyUrl(parsed);

  const segments = normalized.pathname.split('/').filter(Boolean);
  const issueIndex = findIssueKeyPairIndex(segments);

  return {
    platform: 'linear',
    ticketId: issueIndex >= 0 ? toTicketId(segments[issueIndex + 1]) : null,
    url: normalized.toString(),
  };
}
