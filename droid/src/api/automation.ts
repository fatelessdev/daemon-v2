import { z } from 'zod';

import { BackendRoute } from '@factory/common/api/backend';
import {
  Automation,
  AutomationListResponse,
  AutomationListResponseSchema,
  AutomationSchema,
  AutomationWebhookCredentials,
  AutomationWebhookDeliveriesResponse,
  AutomationWebhookDeliveriesResponseSchema,
  CreateAutomationRequestInput,
  CreateAutomationResponse,
  CreateAutomationResponseSchema,
  INCLUDE_ALL_TRIGGER_TYPES_QUERY,
  INCLUDE_WEBHOOK_TRIGGERS_QUERY,
  RotateAutomationWebhookResponseSchema,
  UpdateAutomationRequest,
} from '@factory/common/api/v0/automations';
import {
  encodeLegacySandboxEnvironmentTarget,
  type SandboxEnvironmentTargetAliases,
} from '@factory/droid-sdk-core/protocol/shared';
import { logWarnOnce } from '@factory/logging';
import { FetchError, isFetchError, MetaError } from '@factory/logging/errors';
import { redactedZodIssues } from '@factory/utils/api';

import { BackendClient } from '@/api/BackendClient';

import type { BackendRouteParams } from '@factory/common/api/backend';

const AutomationRunResponseSchema = z.object({
  message: z.string(),
  sessionId: z.string().nullable(),
});

// Compat opt-ins for the webhook and chained (`automation`) trigger types,
// shared with the web app. Without them the backend hides those automations
// from this client entirely: they read as not found and vanish from the
// list. See `filterWebhookAutomations` / `filterAutomationTriggerAutomations`
// in `@factory/utils/automations`.
// Newest deployment first. Each step drops the flag the backend gained most
// recently, so an older deployment serves what it can instead of nothing.
const COMPAT_QUERIES: readonly string[] = [
  INCLUDE_ALL_TRIGGER_TYPES_QUERY,
  INCLUDE_WEBHOOK_TRIGGERS_QUERY,
  '',
];
// The deployment a process talks to does not gain or lose a flag mid-run, so
// the first rung it accepted is where later reads start: a session pays each
// rejected round trip once, not once per list/read/edit.
let firstAcceptedCompatQueryIndex = 0;
const COMPAT_STEP_DOWN_WARN_KEY = 'automation-compat-query-step-down';

// Every automation request goes through the route table, which is what
// authorizes the path on a customer deployment (served by its Prem) and keeps
// it on the hosted backend everywhere else. Built on first use: the client
// reads the runtime auth config, which the composition root initializes after
// this module is loaded.
let backendClient: BackendClient | undefined;
function routes(): BackendClient {
  backendClient ??= new BackendClient();
  return backendClient;
}

/**
 * Re-throw a Factory-API `FetchError` with the response body's `detail` as
 * the user-visible message.
 *
 * The raw wrapper's message is the status code plus the whole JSON body
 * (`400 {"detail":"...","status":400,"title":"Bad Request"}`), which reads
 * as machine noise in a terminal. Backend refusals written for the user
 * (e.g. the automation capacity caps, AUT-2354) carry curated steering copy
 * in `detail` and mark it `displayToUser`; surfacing `detail` verbatim lets
 * the create/edit commands and their agent-tool wrappers steer the user
 * ("...create this automation on a different computer, or delete one from
 * this computer first") instead of dumping an envelope. Non-Factory errors
 * and bodies without a `detail` string keep the original error untouched.
 */
function unwrapFactoryApiDetail(error: unknown): unknown {
  if (!isFetchError(error) || !error.isFactoryBackendApi) return error;
  try {
    const body: unknown = JSON.parse(error.metadata?.errorMessage ?? '');
    const detail =
      typeof body === 'object' &&
      body !== null &&
      typeof (body as { detail?: unknown }).detail === 'string'
        ? (body as { detail: string }).detail
        : undefined;
    if (!detail) return error;
    return new FetchError(detail, error.response, {
      requestUrl: error.requestUrl,
      isFactoryBackendApi: true,
    });
  } catch {
    return error;
  }
}

// Automation and execution template payloads carry user-authored content
// (names, prompts, repositories, setup scripts), so response bodies must never
// be attached to error metadata. Surface only the failing field paths and Zod
// issue codes for debugging.
export function parseFailureMetadata(error: z.ZodError): {
  data: { issues: string[] };
} {
  return { data: { issues: redactedZodIssues(error) } };
}

/**
 * The JSON body of a successful automation response. The parser's own
 * message quotes the text it rejected, which a customer deployment's Prem,
 * or a proxy in front of it, may fill with private diagnostics, so a body
 * that is not JSON keeps only the status.
 */
async function readAutomationJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new MetaError('Automation response was not valid JSON', {
      statusCode: response.status,
    });
  }
}

/**
 * Create a cloud automation. Webhook creates carry one-time credentials on
 * `webhook`; every other trigger type leaves it absent.
 */
export async function createAutomation(
  body: CreateAutomationRequestInput & SandboxEnvironmentTargetAliases
): Promise<CreateAutomationResponse> {
  let response: Response;
  try {
    response = await routes().request({
      route: BackendRoute.CreateAutomation,
      init: {
        headers: { 'Content-Type': 'application/json' },
        // LEGACY_TEMPLATE_WIRE(SBX-1533): retain the selector for older backend/Prem write readers.
        body: JSON.stringify(encodeLegacySandboxEnvironmentTarget(body)),
      },
    });
  } catch (error) {
    // AUT-2354: a capacity-cap refusal must read as steering copy, not as
    // the raw JSON envelope.
    throw unwrapFactoryApiDetail(error);
  }
  const data = await readAutomationJson(response);
  const result = CreateAutomationResponseSchema.safeParse(data);
  if (!result.success) {
    throw new MetaError(
      'Invalid automation response from create',
      parseFailureMetadata(result.error)
    );
  }
  return result.data;
}

/** Trigger an immediate run of an automation. Returns the started session. */
export async function runAutomation(
  automationId: string
): Promise<z.infer<typeof AutomationRunResponseSchema>> {
  let response: Response;
  try {
    response = await routes().request({
      route: BackendRoute.RunAutomation,
      params: { automationId },
    });
  } catch (error) {
    // The run endpoint's refusals (already running, host offline, host's
    // droid too old) are written for the owner; surface them, not the
    // envelope.
    throw unwrapFactoryApiDetail(error);
  }
  const data = await readAutomationJson(response);
  const result = AutomationRunResponseSchema.safeParse(data);
  if (!result.success) {
    throw new MetaError(
      'Invalid automation run response',
      parseFailureMetadata(result.error)
    );
  }
  return result.data;
}

/**
 * GET `route` with the trigger opt-in flags, stepping down one flag at a time
 * on a 400: the automation routes validate their query strings strictly, so
 * a deployment that predates a trigger type rejects its flag outright.
 */
async function fetchWithCompatQueries(
  route: BackendRoute,
  params: BackendRouteParams = {}
): Promise<Response> {
  const lastIndex = COMPAT_QUERIES.length - 1;
  for (let index = firstAcceptedCompatQueryIndex; index <= lastIndex; index++) {
    const query = COMPAT_QUERIES[index];
    try {
      return await routes().request({
        route,
        params,
        ...(query ? { query: new URLSearchParams(query) } : {}),
      });
    } catch (error) {
      if (
        index === lastIndex ||
        !isFetchError(error) ||
        error.response.status !== 400
      ) {
        throw error;
      }
      firstAcceptedCompatQueryIndex = index + 1;
      // The fallback succeeds silently for the caller, so this is the only
      // signal that a deployment predates one of the trigger types.
      logWarnOnce(
        COMPAT_STEP_DOWN_WARN_KEY,
        '[Automation] Automation read rejected a compat flag; retrying with fewer flags',
        { cause: error, query }
      );
    }
  }
  // Unreachable: the last attempt either returns or rethrows above.
  throw new MetaError('Automation read produced no response', {
    reason: 'automation_read_no_response',
  });
}

/**
 * Fetch a single automation by ID. Returns null if not found (404). Steps
 * down the same compat ladder as the list, so read/edit/run keep working
 * against a deployment that predates one of the trigger opt-in flags.
 */
export async function getAutomation(
  automationId: string
): Promise<Automation | null> {
  try {
    const response = await fetchWithCompatQueries(BackendRoute.GetAutomation, {
      automationId,
    });
    const data = await readAutomationJson(response);
    const result = AutomationSchema.safeParse(data);
    if (!result.success) {
      throw new MetaError(
        'Invalid automation response',
        parseFailureMetadata(result.error)
      );
    }
    return result.data;
  } catch (error) {
    if (isFetchError(error) && error.response.status === 404) {
      return null;
    }
    // The read is gated like the writes (Automations API not enabled for
    // the org), and that refusal is written for the user too.
    throw unwrapFactoryApiDetail(error);
  }
}

/**
 * List all cloud automations for the authenticated user's org.
 *
 * The list endpoint validates its query string strictly, so a backend that
 * predates a trigger type rejects its compat flag with a 400. Retry with one
 * flag fewer rather than let a new CLI lose every remote automation against
 * an older deployment; the automations that backend knows about list as
 * before, the newer trigger types stay hidden, which is exactly what it would
 * serve anyway.
 *
 * Any 400 is treated as that rejection: the request carries no body, and the
 * endpoint's other refusals are 401/403.
 */
export async function listAutomations(): Promise<AutomationListResponse> {
  const response = await fetchWithCompatQueries(BackendRoute.ListAutomations);
  const data = await readAutomationJson(response);
  const result = AutomationListResponseSchema.safeParse(data);
  if (!result.success) {
    throw new MetaError(
      'Invalid automation list response',
      parseFailureMetadata(result.error)
    );
  }
  return result.data;
}

/** Update an automation by ID. */
export async function updateAutomation(
  automationId: string,
  body: UpdateAutomationRequest
): Promise<Automation> {
  let response: Response;
  try {
    response = await routes().request({
      route: BackendRoute.UpdateAutomation,
      params: { automationId },
      init: {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    });
  } catch (error) {
    // AUT-2354: schedule/target edits and resumes can be refused by the
    // capacity caps; surface the steering copy rather than the envelope.
    throw unwrapFactoryApiDetail(error);
  }
  const data = await readAutomationJson(response);
  const result = AutomationSchema.safeParse(data);
  if (!result.success) {
    throw new MetaError(
      'Invalid automation response from update',
      parseFailureMetadata(result.error)
    );
  }
  return result.data;
}

/** Delete (soft) an automation by ID. */
export async function deleteAutomation(automationId: string): Promise<void> {
  await routes().request({
    route: BackendRoute.DeleteAutomation,
    params: { automationId },
  });
}

/**
 * Rotate a webhook automation's secret. The old secret stops verifying the
 * moment this returns, and the replacement is revealed exactly once here.
 */
export async function rotateAutomationWebhookSecret(
  automationId: string
): Promise<AutomationWebhookCredentials> {
  const response = await routes().request({
    route: BackendRoute.RotateAutomationWebhook,
    params: { automationId },
  });
  const data = await readAutomationJson(response);
  const result = RotateAutomationWebhookResponseSchema.safeParse(data);
  if (!result.success) {
    throw new MetaError(
      'Invalid automation webhook rotate response',
      parseFailureMetadata(result.error)
    );
  }
  return result.data.webhook;
}

/** Newest-first delivery outcomes for a webhook automation. */
export async function listAutomationWebhookDeliveries(
  automationId: string
): Promise<AutomationWebhookDeliveriesResponse> {
  const response = await routes().request({
    route: BackendRoute.ListAutomationWebhookDeliveries,
    params: { automationId },
  });
  const data = await readAutomationJson(response);
  const result = AutomationWebhookDeliveriesResponseSchema.safeParse(data);
  if (!result.success) {
    throw new MetaError(
      'Invalid automation webhook deliveries response',
      parseFailureMetadata(result.error)
    );
  }
  return result.data;
}
