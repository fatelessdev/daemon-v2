/**
 * The error a relay reports for a redirect that repeats `iss`. RFC 6749
 * §3.1 forbids repeated response parameters, and choosing one would let an
 * injected duplicate decide the comparison.
 */
export const MCP_OAUTH_REPEATED_ISS_ERROR = {
  error: 'invalid_request',
  errorDescription: 'The authorization response repeated the iss parameter.',
} as const;
