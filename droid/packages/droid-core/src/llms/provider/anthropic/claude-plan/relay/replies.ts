import type { ServerResponse } from 'node:http';

import type { ClaudePlanErrorCode } from '../enums';

/**
 * What the relay writes back. Droid gets Anthropic's error shape with the
 * relay's code at the top level, where `findErrorCode` reads it through the
 * SDK's `error.error`. Claude Code gets a made-up `end_turn` reply that
 * carries the real rate-limit headers, so it exits cleanly under
 * `--max-turns 1` and never sees Droid's tool calls.
 */

type Headers = Record<string, string | string[] | undefined>;

export function sendRelayError(
  res: ServerResponse,
  status: number,
  code: ClaudePlanErrorCode,
  message: string
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const type =
    status === 429
      ? 'rate_limit_error'
      : status === 403
        ? 'permission_error'
        : status === 401
          ? 'authentication_error'
          : 'api_error';
  res
    .writeHead(status, { 'content-type': 'application/json' })
    .end(JSON.stringify({ type: 'error', error: { type, message }, code }));
}

/** A local refusal for a request Claude Code should not have made. */
export function sendTurnConsumed(res: ServerResponse): void {
  res
    .writeHead(400, { 'content-type': 'application/json' })
    .end(
      JSON.stringify({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'CLAUDE_PLAN_RELAY_TURN_CONSUMED',
        },
      })
    );
}

export function sendSyntheticReply(
  res: ServerResponse,
  {
    upstreamHeaders,
    stream,
    model,
  }: { upstreamHeaders: Headers; stream: boolean; model: string }
): void {
  if (res.headersSent || res.destroyed) return;
  const headers: Record<string, string | string[]> = {
    'content-type': stream ? 'text/event-stream' : 'application/json',
  };
  for (const [key, value] of Object.entries(upstreamHeaders)) {
    if (value === undefined) continue;
    if (key.startsWith('anthropic-ratelimit') || key === 'request-id') {
      headers[key] = value;
    }
  }
  const message = {
    id: 'msg_claude_plan_relay',
    type: 'message',
    role: 'assistant',
    model,
    content: [] as unknown[],
    stop_reason: null as string | null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  if (!stream) {
    res.writeHead(200, headers).end(
      JSON.stringify({
        ...message,
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
      })
    );
    return;
  }
  const event = (type: string, data: object) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  res.writeHead(200, headers);
  res.end(
    event('message_start', { message }) +
      event('content_block_start', {
        index: 0,
        content_block: { type: 'text', text: '' },
      }) +
      event('content_block_delta', {
        index: 0,
        delta: { type: 'text_delta', text: 'ok' },
      }) +
      event('content_block_stop', { index: 0 }) +
      event('message_delta', {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      }) +
      event('message_stop', {})
  );
}
