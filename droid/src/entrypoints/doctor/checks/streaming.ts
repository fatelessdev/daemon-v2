import { randomUUID } from 'crypto';

import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Sse from 'effect/encoding/Sse';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as Stream from 'effect/Stream';
import * as Tracer from 'effect/Tracer';

import { LlmProxyPath } from '@factory/common/api/llm-proxy';
import { YOU_ARE_DROID_SYSTEM_PROMPT } from '@factory/common/cli';
import { ProviderRoute } from '@factory/droid-core/llms/client/enums';
import { resolveProviderRoute } from '@factory/droid-core/llms/client/providerRouting';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { MetaError } from '@factory/logging/errors';
import {
  DiagnosticStatus,
  type DiagnosticContext,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';
import { getLLMConfig, isRouterModel } from '@factory/utils/llm';

import { LLM_PROXY_SESSION_ID_HEADER } from '@/constants/constants';
import { Env } from '@/entrypoints/bootstrap/effect/services';
import {
  ANTHROPIC_EVENT_SCHEMA,
  RESPONSES_EVENT_SCHEMA,
  CHAT_CHUNK_SCHEMA,
  GEMINI_CHUNK_SCHEMA,
  REQUEST_ID_SCHEMA,
} from '@/entrypoints/doctor/checks/schemas';
import { DoctorCategory } from '@/entrypoints/doctor/enums';
import {
  ProbeTimeout,
  StreamingSkipped,
  StreamSettled,
} from '@/entrypoints/doctor/errors';
import {
  describeNetworkError,
  failAfter,
  monotonicMillis,
  toMillis,
} from '@/entrypoints/doctor/probe';
import { ManagedLlmAccess } from '@/entrypoints/doctor/services';
import type {
  StreamProbeOutcome,
  StreamProbeRequest,
  StreamProbeRoute,
  StreamProbeTarget,
} from '@/entrypoints/doctor/types';

import type { InferenceRegion } from '@factory/common/shared';
import type {
  ApiProvider,
  ModelID,
} from '@factory/droid-sdk-core/protocol/llm';
import type { LLMModelConfig } from '@factory/utils/llm';

const STREAM_CHECK_ID = 'stream.llm';
const STREAM_CHECK_LABEL = 'LLM streaming request';
/** Matches the protocol version the Anthropic SDK pins for Messages calls. */
const ANTHROPIC_VERSION = '2023-06-01';
const PROBE_PROMPT = 'Reply only OK.';
/**
 * Room for a reasoning model to think before it answers; a short answer
 * stops well below it, so the cap bounds only a runaway response.
 */
const PROBE_MAX_OUTPUT_TOKENS = 1024;
const REQUEST_ID_HEADERS = ['x-vercel-id', 'x-request-id', 'request-id'];
/** OpenAI wire efforts, cheapest first. */
const LOWEST_OPENAI_EFFORTS = [
  ReasoningEffort.None,
  ReasoningEffort.Minimal,
  ReasoningEffort.Low,
] as const;
const NO_REASONING_EFFORTS: ReadonlySet<ReasoningEffort> = new Set([
  ReasoningEffort.None,
  ReasoningEffort.Off,
]);

/**
 * Wire protocols the managed LLM client streams over, in report order. Image
 * generation, Bedrock Converse (BYOK only), and the E2E mock are not probed.
 */
const PROBED_ROUTES = {
  [ProviderRoute.Anthropic]: {
    label: 'Anthropic Messages',
    path: LlmProxyPath.AnthropicMessages,
  },
  [ProviderRoute.OpenAIResponses]: {
    label: 'OpenAI Responses',
    path: LlmProxyPath.OpenAIResponses,
  },
  [ProviderRoute.OpenAIChat]: {
    label: 'OpenAI Chat Completions',
    path: LlmProxyPath.OpenAIChatCompletions,
  },
  [ProviderRoute.Gemini]: {
    label: 'Gemini',
    path: LlmProxyPath.GeminiGenerate,
  },
} satisfies Record<StreamProbeRoute, { label: string; path: LlmProxyPath }>;

function isProbedRoute(route: ProviderRoute): route is StreamProbeRoute {
  return route in PROBED_ROUTES;
}

/**
 * A model a user could pick for a whole agent session: it streams, reads
 * images and PDFs, and can reason. A model that lacks one of these takes a
 * narrower request path, so it would not represent the agent's requests.
 */
export function hasFullAgentCapabilities(
  config: Pick<LLMModelConfig, 'images' | 'pdf' | 'streaming'> & {
    reasoningEffort: { supported: readonly ReasoningEffort[] };
  }
): boolean {
  return (
    config.images !== false &&
    config.pdf &&
    config.streaming !== false &&
    config.reasoningEffort.supported.some(
      (effort) => !NO_REASONING_EFFORTS.has(effort)
    )
  );
}

/**
 * Picks the cheapest model with full agent capabilities for each probed wire
 * protocol, so a failure isolated to one provider family (for example a
 * proxy that blocks only one upstream) is not hidden behind another protocol,
 * and the probes cost as little as possible. Ties break by model ID so the
 * pick is stable.
 */
export function selectStreamProbeTargets(
  modelIds: readonly ModelID[],
  tokenMultiplier: (modelId: ModelID) => number | undefined
): StreamProbeTarget[] {
  const cheapestByRoute = new Map<
    StreamProbeRoute,
    { modelId: ModelID; cost: number }
  >();
  for (const modelId of modelIds) {
    // A router model resolves to a concrete model per turn, so it has no
    // wire protocol of its own.
    if (isRouterModel(modelId)) continue;
    const config = getLLMConfig({ modelId });
    if (!hasFullAgentCapabilities(config)) continue;
    const route = resolveProviderRoute({
      modelProvider: config.provider,
      apiModelProvider: config.apiModelProvider,
      modelId,
      e2eMockEnabled: false,
    });
    if (!isProbedRoute(route)) continue;
    const cost = tokenMultiplier(modelId) ?? Number.POSITIVE_INFINITY;
    const current = cheapestByRoute.get(route);
    if (
      !current ||
      cost < current.cost ||
      (cost === current.cost && modelId.localeCompare(current.modelId) < 0)
    ) {
      cheapestByRoute.set(route, { modelId, cost });
    }
  }
  return Object.values(ProviderRoute)
    .filter(isProbedRoute)
    .flatMap((route) => {
      const cheapest = cheapestByRoute.get(route);
      return cheapest ? [{ route, modelId: cheapest.modelId }] : [];
    });
}

function lowestOpenAIEffort(modelId: ModelID): ReasoningEffort | undefined {
  const { supported } = getLLMConfig({ modelId }).reasoningEffort;
  return LOWEST_OPENAI_EFFORTS.find((effort) => supported.includes(effort));
}

/**
 * Builds a small streaming request for each protocol. Every body carries the
 * droid identity prompt in the protocol's system slot, because the proxy's
 * fraud guard rejects managed requests without it.
 */
export function buildStreamProbeRequest(
  target: StreamProbeTarget
): StreamProbeRequest {
  const { route, modelId } = target;
  switch (route) {
    case ProviderRoute.Anthropic:
      return {
        path: PROBED_ROUTES[route].path,
        headers: { 'anthropic-version': ANTHROPIC_VERSION },
        body: {
          model: modelId,
          max_tokens: PROBE_MAX_OUTPUT_TOKENS,
          stream: true,
          system: YOU_ARE_DROID_SYSTEM_PROMPT,
          messages: [{ role: 'user', content: PROBE_PROMPT }],
        },
      };
    case ProviderRoute.OpenAIResponses: {
      const effort = lowestOpenAIEffort(modelId);
      return {
        path: PROBED_ROUTES[route].path,
        headers: {},
        body: {
          model: modelId,
          max_output_tokens: PROBE_MAX_OUTPUT_TOKENS,
          stream: true,
          store: false,
          instructions: YOU_ARE_DROID_SYSTEM_PROMPT,
          input: [{ role: 'user', content: PROBE_PROMPT }],
          ...(effort ? { reasoning: { effort } } : {}),
        },
      };
    }
    case ProviderRoute.OpenAIChat:
      return {
        path: PROBED_ROUTES[route].path,
        headers: {},
        body: {
          model: modelId,
          max_tokens: PROBE_MAX_OUTPUT_TOKENS,
          stream: true,
          messages: [
            { role: 'system', content: YOU_ARE_DROID_SYSTEM_PROMPT },
            { role: 'user', content: PROBE_PROMPT },
          ],
        },
      };
    case ProviderRoute.Gemini:
      return {
        path: PROBED_ROUTES[route].path,
        headers: {},
        body: {
          model: modelId,
          systemInstruction: { parts: [{ text: YOU_ARE_DROID_SYSTEM_PROMPT }] },
          contents: [{ role: 'user', parts: [{ text: PROBE_PROMPT }] }],
          generationConfig: { maxOutputTokens: PROBE_MAX_OUTPUT_TOKENS },
        },
      };
    default: {
      const exhaustive: never = route;
      throw new MetaError('unhandled stream probe route', {
        value: exhaustive,
      });
    }
  }
}

/** What one SSE event means for the protocol's request lifecycle. */
interface StreamEventMeaning {
  start?: boolean;
  text?: boolean;
  complete?: boolean;
  failure?: 'stream-error' | 'incomplete' | 'malformed-event';
}

/** Gemini finish reasons that end a normal response. */
const GEMINI_COMPLETE_REASONS = new Set(['STOP', 'MAX_TOKENS']);
/** Chat Completions finish reasons that end a normal response. */
const CHAT_COMPLETE_REASONS = new Set(['stop', 'length']);

function parseJson(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
}

/**
 * Reads only the lifecycle of one SSE event: whether the response started,
 * streamed text, completed, or failed. Text content is never retained.
 */
export function interpretStreamEvent(
  route: StreamProbeRoute,
  event: { readonly event: string; readonly data: string }
): StreamEventMeaning {
  switch (route) {
    case ProviderRoute.Anthropic: {
      if (event.event === 'error') return { failure: 'stream-error' };
      const parsed = ANTHROPIC_EVENT_SCHEMA.safeParse(parseJson(event.data));
      if (!parsed.success || event.event !== parsed.data.type) {
        return { failure: 'malformed-event' };
      }
      const { type, delta } = parsed.data;
      return {
        start: type === 'message_start',
        text:
          type === 'content_block_delta' &&
          delta?.type === 'text_delta' &&
          Boolean(delta.text),
        complete: type === 'message_stop',
      };
    }
    case ProviderRoute.OpenAIResponses: {
      const parsed = RESPONSES_EVENT_SCHEMA.safeParse(parseJson(event.data));
      if (!parsed.success) return { failure: 'malformed-event' };
      const { type, delta } = parsed.data;
      if (type === 'error' || type === 'response.failed') {
        return { failure: 'stream-error' };
      }
      if (type === 'response.incomplete') return { failure: 'incomplete' };
      return {
        start: type === 'response.created',
        text:
          type === 'response.output_text.delta' &&
          typeof delta === 'string' &&
          delta.length > 0,
        complete: type === 'response.completed',
      };
    }
    case ProviderRoute.OpenAIChat: {
      if (event.data.trim() === '[DONE]') return { complete: true };
      const parsed = CHAT_CHUNK_SCHEMA.safeParse(parseJson(event.data));
      if (!parsed.success) return { failure: 'malformed-event' };
      if (parsed.data.error !== undefined) return { failure: 'stream-error' };
      const choice = parsed.data.choices?.[0];
      const finishReason = choice?.finish_reason;
      if (finishReason && !CHAT_COMPLETE_REASONS.has(finishReason)) {
        return { failure: 'incomplete' };
      }
      return {
        start: parsed.data.choices !== undefined,
        text: Boolean(choice?.delta?.content),
        complete: Boolean(finishReason),
      };
    }
    case ProviderRoute.Gemini: {
      const parsed = GEMINI_CHUNK_SCHEMA.safeParse(parseJson(event.data));
      if (!parsed.success) return { failure: 'malformed-event' };
      if (parsed.data.error !== undefined) return { failure: 'stream-error' };
      const candidate = parsed.data.candidates?.[0];
      const finishReason = candidate?.finishReason;
      if (finishReason && !GEMINI_COMPLETE_REASONS.has(finishReason)) {
        return { failure: 'incomplete' };
      }
      return {
        start: parsed.data.candidates !== undefined,
        text: Boolean(
          candidate?.content?.parts?.some((part) => part.text && !part.thought)
        ),
        complete: Boolean(finishReason),
      };
    }
    default: {
      const exhaustive: never = route;
      throw new MetaError('unhandled stream probe route', {
        value: exhaustive,
      });
    }
  }
}

function readRequestId(
  headers: Readonly<Record<string, string | undefined>>
): string | undefined {
  for (const name of REQUEST_ID_HEADERS) {
    const value = headers[name];
    if (value !== undefined) {
      const parsed = REQUEST_ID_SCHEMA.safeParse(value);
      return parsed.success ? parsed.data : undefined;
    }
  }
  return undefined;
}

/**
 * Sends a small real streaming request to the managed LLM proxy and follows
 * the response through the protocol's completion marker. The outcome records
 * timings and counts only: proxy error bodies and model output can contain
 * secrets or customer content, so neither is read into the report.
 */
export function probeLlmStreaming({
  route,
  url,
  headers,
  body,
  timeoutMs,
}: {
  route: StreamProbeRoute;
  url: URL;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  timeoutMs: number;
}): Effect.Effect<StreamProbeOutcome, never, HttpClient.HttpClient> {
  return Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const started = yield* monotonicMillis;
    const elapsedMs = Effect.map(monotonicMillis, (now) =>
      Math.round(now - started)
    );
    const progress = {
      status: undefined as number | undefined,
      eventCount: 0,
      started: false,
      firstEventMs: undefined as number | undefined,
      firstTextMs: undefined as number | undefined,
    };
    const invalid = (
      reason: Extract<StreamProbeOutcome, { kind: 'invalid-stream' }>['reason']
    ): StreamProbeOutcome => ({
      kind: 'invalid-stream',
      status: progress.status ?? 0,
      reason,
    });

    const onEvent = Effect.fnUntraced(function* (event: Sse.Event) {
      const meaning = interpretStreamEvent(route, event);
      if (meaning.failure) {
        return yield* new StreamSettled({ outcome: invalid(meaning.failure) });
      }
      progress.eventCount += 1;
      progress.firstEventMs ??= yield* elapsedMs;
      if (meaning.start) progress.started = true;
      if (meaning.text) {
        if (!progress.started) {
          return yield* new StreamSettled({
            outcome: invalid('missing-start'),
          });
        }
        progress.firstTextMs ??= yield* elapsedMs;
      }
      if (meaning.complete) {
        if (!progress.started) {
          return yield* new StreamSettled({
            outcome: invalid('missing-start'),
          });
        }
        if (progress.firstTextMs === undefined) {
          return yield* new StreamSettled({ outcome: invalid('missing-text') });
        }
        return yield* new StreamSettled({
          outcome: {
            kind: 'ok',
            status: progress.status ?? 0,
            firstEventMs: progress.firstEventMs,
            firstTokenMs: progress.firstTextMs,
            completionMs: yield* elapsedMs,
            eventCount: progress.eventCount,
          },
        });
      }
    });

    const attempt = Effect.gen(function* () {
      const response = yield* client
        .execute(
          HttpClientRequest.post(url).pipe(
            HttpClientRequest.setHeaders(headers),
            HttpClientRequest.bodyText(JSON.stringify(body), 'application/json')
          )
        )
        .pipe(
          Effect.mapError(
            (error) =>
              new StreamSettled({
                outcome: {
                  kind: 'network-error',
                  message: describeNetworkError(
                    error.reason.cause ?? error.reason
                  ),
                },
              })
          )
        );
      progress.status = response.status;

      if (response.status < 200 || response.status >= 300) {
        const requestId = readRequestId(response.headers);
        return {
          kind: 'http-error',
          status: response.status,
          ...(requestId ? { requestId } : {}),
        } satisfies StreamProbeOutcome;
      }
      const contentType = response.headers['content-type']
        ?.split(';')[0]
        ?.trim()
        .toLowerCase();
      if (contentType !== 'text/event-stream') {
        return invalid('unexpected-content-type');
      }

      yield* response.stream.pipe(
        Stream.decodeText(),
        Stream.pipeThroughChannel(Sse.decode()),
        Stream.runForEach(onEvent),
        Effect.mapError((error) =>
          error._tag === 'StreamSettled'
            ? error
            : new StreamSettled({
                outcome: invalid(
                  error._tag === 'HttpClientError' &&
                    error.reason._tag === 'EmptyBodyError'
                    ? 'missing-body'
                    : 'stream-error'
                ),
              })
        )
      );
      return invalid('missing-completion');
    });

    return yield* attempt.pipe(
      // Interrupting the request aborts the fetch, and interrupting the body
      // read cancels the reader, so a fetch implementation that ignores an
      // abort during a body read still cannot hold the probe open.
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () =>
          Effect.succeed<StreamProbeOutcome>(
            progress.status === undefined
              ? { kind: 'no-response', timeoutMs }
              : {
                  kind: 'stalled',
                  status: progress.status,
                  timeoutMs,
                  eventCount: progress.eventCount,
                  receivedText: progress.firstTextMs !== undefined,
                }
          ),
      }),
      Effect.catchTag('StreamSettled', ({ outcome }) => Effect.succeed(outcome))
    );
  }).pipe(
    // Trace headers would make the probe differ from the request the LLM
    // client sends.
    Effect.provideService(Tracer.DisablePropagation, true)
  );
}

function streamInterferenceRemediation(host: string): string {
  return (
    `Compare with the connectivity results for ${host} and share this report with Factory support. ` +
    `A slow upstream, client transport failure, or proxy buffering/SSL inspection can cause this; it does not establish which. Request an IT-approved comparison before changing network policy.`
  );
}

/** Pure mapping from a probe outcome to a doctor check result. */
export function evaluateStreamProbe({
  outcome,
  url,
  target,
  apiProvider,
  durationMs,
}: {
  outcome: StreamProbeOutcome;
  url: URL;
  target: StreamProbeTarget;
  apiProvider?: ApiProvider;
  durationMs: number;
}): DiagnosticResult {
  const base = {
    id: `${STREAM_CHECK_ID}.${target.route}`,
    category: DoctorCategory.Inference,
    label: `${STREAM_CHECK_LABEL} (${PROBED_ROUTES[target.route].label}, ${target.modelId}) ${url}`,
    data: {
      model: target.modelId,
      route: target.route,
      ...(apiProvider ? { apiProvider } : {}),
      scope: 'managed-stream-probe',
      maxOutputTokens: PROBE_MAX_OUTPUT_TOKENS,
    },
    durationMs,
  };

  switch (outcome.kind) {
    case 'ok':
      return {
        ...base,
        status: DiagnosticStatus.Pass,
        detail: `HTTP ${outcome.status}, first SSE event in ${outcome.firstEventMs}ms, first text in ${outcome.firstTokenMs}ms, completed in ${outcome.completionMs}ms`,
        data: {
          ...base.data,
          eventCount: outcome.eventCount,
          firstEventMs: outcome.firstEventMs,
          firstTokenMs: outcome.firstTokenMs,
          completionMs: outcome.completionMs,
          limitation:
            'A short completed response does not rule out buffering of longer responses or a hang in exec/TUI initialization.',
        },
      };
    case 'no-response':
      return {
        ...base,
        status: DiagnosticStatus.Fail,
        detail: `no response within ${outcome.timeoutMs}ms`,
        remediation: `The streaming POST hung without any response, which matches the CLI freezing on its first assistant reply. ${streamInterferenceRemediation(url.hostname)}`,
      };
    case 'stalled':
      return {
        ...base,
        status: DiagnosticStatus.Fail,
        detail: `HTTP ${outcome.status}, ${outcome.eventCount} SSE events, ${outcome.receivedText ? 'text received but no completion' : 'no text'} within ${outcome.timeoutMs}ms`,
        remediation: streamInterferenceRemediation(url.hostname),
      };
    case 'invalid-stream':
      return {
        ...base,
        status: DiagnosticStatus.Fail,
        detail: `HTTP ${outcome.status}, invalid or incomplete SSE response: ${outcome.reason}`,
        remediation: streamInterferenceRemediation(url.hostname),
      };
    case 'http-error':
      return {
        ...base,
        status: DiagnosticStatus.Warn,
        detail: `HTTP ${outcome.status} (probe model: ${target.modelId})${outcome.requestId ? `, request ID: ${outcome.requestId}` : ''}`,
        data: {
          ...base.data,
          ...(outcome.requestId ? { requestId: outcome.requestId } : {}),
        },
        remediation:
          outcome.status === 401
            ? 'The request was rejected as unauthorized. Compare with authentication checks before logging in again.'
            : 'The request was rejected before streaming started. Factory support should distinguish API/model policy errors from intermediary responses; this is not a successful streaming check.',
      };
    case 'network-error':
      return {
        ...base,
        status: DiagnosticStatus.Fail,
        detail: outcome.message,
        remediation:
          'The streaming request failed outright; compare with the DNS/TCP/TLS results above to locate the failing layer.',
      };
    default: {
      const exhaustive: never = outcome;
      throw new MetaError('unhandled stream probe outcome', {
        outcome: exhaustive,
      });
    }
  }
}

function skipResult(detail: string): DiagnosticResult {
  return {
    id: STREAM_CHECK_ID,
    category: DoctorCategory.Inference,
    label: STREAM_CHECK_LABEL,
    status: DiagnosticStatus.Skip,
    detail,
  };
}

const runStreamProbe = Effect.fnUntraced(function* ({
  target,
  baseUrl,
  authHeaders,
  inferenceRegion,
  timeoutMs,
}: {
  target: StreamProbeTarget;
  baseUrl: string;
  authHeaders: Record<string, string>;
  inferenceRegion: InferenceRegion;
  timeoutMs: number;
}) {
  const request = buildStreamProbeRequest(target);
  const apiProvider = yield* (yield* ManagedLlmAccess).apiProvider(
    target.modelId,
    inferenceRegion
  );
  const url = new URL(request.path, baseUrl);
  const headers: Record<string, string> = {
    ...authHeaders,
    ...request.headers,
    'content-type': 'application/json',
    accept: 'text/event-stream',
    [LLM_PROXY_SESSION_ID_HEADER]: randomUUID(),
    ...(apiProvider ? { 'x-api-provider': apiProvider } : {}),
  };
  const [elapsed, outcome] = yield* Effect.timed(
    probeLlmStreaming({
      route: target.route,
      url,
      headers,
      body: request.body,
      timeoutMs,
    })
  );
  return evaluateStreamProbe({
    outcome,
    url,
    target,
    apiProvider,
    durationMs: toMillis(elapsed),
  });
});

/**
 * Runs a credential, whoami, or model lookup that has no timeout of its own,
 * so the doctor cannot hang on the failure it diagnoses.
 */
function loadWithin<A, E extends { readonly cause: unknown }, R>(
  load: Effect.Effect<A, E, R>,
  {
    timeoutMs,
    onError,
    onTimeout,
  }: {
    timeoutMs: number;
    onError: (cause: string) => string;
    onTimeout: string;
  }
): Effect.Effect<A, StreamingSkipped, R> {
  return load.pipe(
    failAfter(timeoutMs, 'streaming setup'),
    Effect.mapError(
      (error) =>
        new StreamingSkipped({
          detail:
            error instanceof ProbeTimeout
              ? onTimeout
              : onError(describeNetworkError(error.cause)),
        })
    )
  );
}

/**
 * End-to-end streaming probes against the managed LLM proxy, one for each
 * wire protocol a fully capable allowed model uses. The probes run
 * concurrently, so the whole check stays within one timeout. Requires stored
 * credentials (doctor bootstraps with skipAuth, but the keyring/API key is
 * still readable); skips cleanly when not logged in.
 */
export const runStreamingChecks = Effect.fn('runStreamingChecks')(
  function* (ctx: DiagnosticContext) {
    const llm = yield* ManagedLlmAccess;
    const authHeaders = yield* loadWithin(llm.authHeaders, {
      timeoutMs: ctx.timeoutMs,
      onError: (cause) => `skipped: could not load credentials (${cause})`,
      onTimeout: `skipped: credentials did not load within ${ctx.timeoutMs}ms (see the authentication results below)`,
    });
    if (!authHeaders.Authorization) {
      return yield* new StreamingSkipped({
        detail:
          'skipped: not logged in. Run `droid`, sign in, and re-run doctor to test the LLM streaming path.',
      });
    }

    // Doctor bootstraps with skipAuth, so nothing has populated the whoami
    // cache yet. Without this lookup an org pinned to a region would probe
    // the global host with models that region does not serve.
    const authConfig = yield* (yield* Env).authConfig;
    const { inferenceRegion, baseUrl } = yield* loadWithin(
      llm.region(authConfig),
      {
        timeoutMs: ctx.timeoutMs,
        onError: (cause) =>
          `skipped: could not resolve the organization region (${cause})`,
        onTimeout: `skipped: the organization region did not resolve within ${ctx.timeoutMs}ms (see the authentication results below)`,
      }
    );

    const modelIds = yield* loadWithin(llm.modelIds(inferenceRegion), {
      timeoutMs: ctx.timeoutMs,
      onError: (cause) =>
        `skipped: could not resolve the models to probe (${cause})`,
      onTimeout: `skipped: the models to probe did not resolve within ${ctx.timeoutMs}ms`,
    });
    const tokenMultipliers = new Map(
      yield* Effect.forEach(modelIds, (modelId) =>
        Effect.map(
          llm.tokenMultiplier(modelId),
          (multiplier) => [modelId, multiplier] as const
        )
      )
    );
    const targets = yield* Effect.try({
      try: () =>
        selectStreamProbeTargets(modelIds, (modelId) =>
          tokenMultipliers.get(modelId)
        ),
      catch: (error) =>
        new StreamingSkipped({
          detail: `skipped: could not resolve the models to probe (${describeNetworkError(error)})`,
        }),
    });
    if (targets.length === 0) {
      return yield* new StreamingSkipped({
        detail:
          'skipped: no Factory-managed model with full agent capabilities is available to this account',
      });
    }

    return yield* Effect.forEach(
      targets,
      (target) =>
        runStreamProbe({
          target,
          baseUrl,
          authHeaders,
          inferenceRegion,
          timeoutMs: ctx.timeoutMs,
        }),
      { concurrency: 'unbounded' }
    );
  },
  Effect.catchTag('StreamingSkipped', ({ detail }) =>
    Effect.succeed([skipResult(detail)])
  )
);
