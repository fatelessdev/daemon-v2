/**
 * Daemon: per-session values in a custom model's `extraHeaders`.
 *
 * A header value of exactly `{sessionId}` is sent as the Droid session id of
 * the request, so a gateway can keep one conversation together. OpenCode Go
 * requires `x-opencode-session` for routing and prompt caching
 * (opencode.ai/docs/console/harnesses, "Headers"), and a static header can't
 * name a session. Opt-in per model: other values pass through unchanged.
 * Without a session, each call is sent under a fresh id.
 */
export const SESSION_ID_PLACEHOLDER = '{sessionId}';

export function resolveCustomModelHeaders(
  headers: Record<string, string>,
  sessionId: string | undefined
): Record<string, string> {
  let resolved: Record<string, string> | undefined;
  // A call outside any session (a title, say) gets an id of its own: the
  // literal placeholder would put every such call in one conversation at the
  // gateway, and leaving the header out fails where it is required.
  let id = sessionId;
  for (const [name, value] of Object.entries(headers)) {
    if (value !== SESSION_ID_PLACEHOLDER) continue;
    resolved ??= { ...headers };
    id ||= crypto.randomUUID();
    resolved[name] = id;
  }
  return resolved ?? headers;
}
