import { z } from 'zod';

import { BackendRoute } from '@factory/common/api/backend';
import {
  AUTOMATION_MEMORY_FILE_NOT_FOUND_ERROR_TYPE,
  AUTOMATION_PARTIAL_CHANGE_ERROR_TYPE,
  AUTOMATION_SKILL_FILE_NOT_FOUND_ERROR_TYPE,
  Automation,
  AutomationListResponse,
  AutomationListResponseSchema,
  AutomationMemoryEditRequest,
  AutomationMemoryEditResponse,
  AutomationMemoryEditResponseSchema,
  AutomationMemoryFileResponse,
  AutomationMemoryFileResponseSchema,
  AutomationMemoryFileSummarySchema,
  AutomationMemoryListResponse,
  AutomationRunListResponse,
  AutomationRunListResponseSchema,
  AutomationSchema,
  AutomationSkillEditRequest,
  AutomationSkillEditResponse,
  AutomationSkillEditResponseSchema,
  AutomationSkillFileResponse,
  AutomationSkillFileResponseSchema,
  AutomationSkillListResponse,
  AutomationSkillSummarySchema,
  AutomationWebhookCredentials,
  AutomationWebhookDeliveriesResponse,
  AutomationWebhookDeliveriesResponseSchema,
  CreateAutomationRequestInput,
  CreateAutomationResponse,
  CreateAutomationResponseSchema,
  INCLUDE_ALL_TRIGGER_TYPES_QUERY,
  INCLUDE_WEBHOOK_TRIGGERS_QUERY,
  RotateAutomationWebhookResponseSchema,
  RunAutomationQueuedResponse,
  RunAutomationQueuedResponseSchema,
  UpdateAutomationRequest,
} from '@factory/common/api/v0/automations';
import {
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_SKILLS_DIR,
  AutomationPrivacyLevel,
} from '@factory/common/automations';
import { AutomationRunOutcomeOverrideSummarySchema } from '@factory/droid-sdk-core/protocol/daemon';
import { AutomationRunOutcomeStatusSchema } from '@factory/droid-sdk-core/protocol/droid';
import {
  encodeLegacySandboxEnvironmentTarget,
  type SandboxEnvironmentTargetAliases,
} from '@factory/droid-sdk-core/protocol/shared';
import { logWarnOnce } from '@factory/logging';
import { FetchError, isFetchError, MetaError } from '@factory/logging/errors';
import { redactedZodIssues } from '@factory/utils/api';

import { BackendClient } from '@/api/BackendClient';
import {
  AutomationMemoryListEnvelopeSchema,
  AutomationRunListEnvelopeSchema,
  AutomationSkillListEnvelopeSchema,
  FactoryApiErrorBodySchema,
  parseEachDroppingUnreadable,
  SharedAutomationListEnvelopeSchema,
} from '@/api/schemas';
import type {
  RunOutcomeChangeAnswer,
  UpdateAutomationRunOutcomeInput,
} from '@/api/types';
import {
  AUTOMATION_PARTIAL_CHANGE_REASON,
  UNKNOWN_CHANGE_OUTCOME_NOTE,
} from '@/services/automations/constants';

import type { BackendRouteParams } from '@factory/common/api/backend';
import type { AutomationContentSection } from '@factory/common/automations';

// Compat opt-ins for the webhook and chained (`automation`) trigger types,
// shared with the web app. Without them the backend hides those automations
// from this client entirely: they read as not found and vanish from the
// list. See `filterOptInTriggerTypes` in `@factory/utils/automations`.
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
 * The `detail` and `metadata.errorType` of a Factory-API error body, read
 * through its schema, when the response carried one (and, with `status`,
 * answered with that status); `undefined` for any other error. The memory
 * and skills routes mark the answers a client must tell apart from others
 * of the same status with an error type, and refusals written for the user
 * carry their copy in `detail`.
 */
function readFactoryApiErrorBody(
  error: unknown,
  status?: number
): { detail?: string; errorType?: string } | undefined {
  if (
    !isFetchError(error) ||
    !error.isFactoryBackendApi ||
    (status !== undefined && error.response.status !== status)
  ) {
    return undefined;
  }
  let body: unknown;
  try {
    body = JSON.parse(error.metadata?.errorMessage ?? '');
  } catch (parseError) {
    if (parseError instanceof SyntaxError) return undefined;
    throw parseError;
  }
  const parsed = FactoryApiErrorBodySchema.safeParse(body);
  if (!parsed.success) return undefined;
  const { detail, metadata } = parsed.data;
  return {
    ...(detail === undefined ? {} : { detail }),
    ...(metadata?.errorType === undefined
      ? {}
      : { errorType: metadata.errorType }),
  };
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
  const detail = readFactoryApiErrorBody(error)?.detail;
  if (!detail || !isFetchError(error)) return error;
  return new FetchError(detail, error.response, {
    requestUrl: error.requestUrl,
    isFactoryBackendApi: true,
  });
}

/**
 * `unwrapFactoryApiDetail` for a route whose failure is relayed into a tool
 * result: a Factory-backend answer that carries no `detail` (an older
 * backend's 404 page, a proxy's HTML) keeps only its status and reason
 * phrase, since the raw body is machine noise the model and the user would
 * otherwise read in place of the outcome.
 */
function unwrapFactoryApiDetailOrStatus(error: unknown): unknown {
  const unwrapped = unwrapFactoryApiDetail(error);
  if (
    unwrapped !== error ||
    !isFetchError(error) ||
    !error.isFactoryBackendApi
  ) {
    return unwrapped;
  }
  return new FetchError(
    error.response.statusText || 'request failed',
    error.response,
    { requestUrl: error.requestUrl, isFactoryBackendApi: true }
  );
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

/**
 * Whether this deployment can start a run on demand: a customer deployment has
 * no run endpoint.
 */
export function isRunAutomationAvailable(): boolean {
  return routes().isRouteAvailable(BackendRoute.RunAutomation);
}

/**
 * Trigger an immediate run of an automation. Returns the run's own new
 * session, or, for an automation that delivers into an existing session, that
 * session.
 */
export async function runAutomation(
  automationId: string
): Promise<RunAutomationQueuedResponse> {
  let response: Response;
  try {
    response = await routes().request({
      route: BackendRoute.RunAutomation,
      params: { automationId },
    });
  } catch (error) {
    // The run endpoint's refusals (host offline, host's droid too old) are
    // written for the owner; surface them, not the envelope.
    throw unwrapFactoryApiDetail(error);
  }
  const data = await readAutomationJson(response);
  const result = RunAutomationQueuedResponseSchema.safeParse(data);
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

/**
 * An automation shared with the organization, by id, or null when none is
 * shared under that id. The detail endpoint is write-scoped: a member who may
 * read a shared automation (and its memory) but not change it gets 404
 * there, so a read-scoped caller falls back to the organization-shared
 * list. That endpoint reads its query parameters individually, so a backend
 * predating a trigger opt-in ignores the flag instead of rejecting it.
 */
export async function getSharedAutomation(
  automationId: string
): Promise<Automation | null> {
  try {
    const response = await routes().request({
      route: BackendRoute.ListSharedAutomations,
      init: {},
      query: new URLSearchParams(
        `privacy=${AutomationPrivacyLevel.Organization}&${INCLUDE_ALL_TRIGGER_TYPES_QUERY}`
      ),
    });
    const data = await readAutomationJson(response);
    // Decoded entry by entry: an unrelated shared automation this build
    // cannot read (a trigger type a newer backend added, say) must not keep
    // a member from the one it asked for.
    const envelope = SharedAutomationListEnvelopeSchema.safeParse(data);
    if (!envelope.success) {
      throw new MetaError(
        'Invalid shared automation list response',
        parseFailureMetadata(envelope.error)
      );
    }
    const automations = parseEachDroppingUnreadable(
      envelope.data.automations,
      AutomationSchema,
      'Shared automation list skipped unreadable automations'
    );
    return (
      automations.find((automation) => automation.id === automationId) ?? null
    );
  } catch (error) {
    throw unwrapFactoryApiDetail(error);
  }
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

/**
 * One newest-first page of an automation's run history, without credit
 * totals, and how many of its rows could not be read. The failure is relayed
 * into a tool result, so a body that is not a Factory error keeps only its
 * status.
 */
export async function listAutomationRuns(
  automationId: string,
  limit: number
): Promise<AutomationRunListResponse & { unreadableRunCount: number }> {
  let response: Response;
  try {
    response = await routes().request({
      route: BackendRoute.ListAutomationRuns,
      params: { automationId },
      query: new URLSearchParams({
        limit: String(limit),
        includeFactoryStandardCredits: 'false',
      }),
    });
  } catch (error) {
    throw unwrapFactoryApiDetailOrStatus(error);
  }
  const data = await readAutomationJson(response);
  const envelope = AutomationRunListEnvelopeSchema.safeParse(data);
  if (!envelope.success) {
    throw new MetaError(
      'Invalid automation runs response',
      parseFailureMetadata(envelope.error)
    );
  }
  const runs = parseEachDroppingUnreadable(
    envelope.data.runs,
    AutomationRunListResponseSchema.shape.runs.element,
    'Dropped unreadable automation runs'
  );
  return {
    ...envelope.data,
    runs,
    unreadableRunCount: envelope.data.runs.length - runs.length,
  };
}

// The cloud copy of an automation's memory/ files, for automations whose
// runs start on a fresh Computer each time. The routes' refusals (a
// read-only or hidden path, a file synced by name only, a file too large
// for the cloud copy) are written for the caller, so `detail` is surfaced.

/** Every memory file of the automation's cloud copy and the sync limits it is over. */
export async function listAutomationMemory(
  automationId: string
): Promise<AutomationMemoryListResponse> {
  let response: Response;
  try {
    response = await routes().request({
      route: BackendRoute.ListAutomationMemory,
      params: { automationId },
      init: {},
    });
  } catch (error) {
    throw unwrapFactoryApiDetail(error);
  }
  const data = await readAutomationJson(response);
  const result = AutomationMemoryListEnvelopeSchema.safeParse(data);
  if (!result.success) {
    throw new MetaError(
      'Invalid automation memory list response',
      parseFailureMetadata(result.error)
    );
  }
  return {
    ...result.data,
    files: parseEachDroppingUnreadable(
      result.data.files,
      AutomationMemoryFileSummarySchema,
      'Automation memory listing skipped unreadable files'
    ),
  };
}

/**
 * Whether a Factory-API 404 is the memory file route's "no file at this
 * path" answer. The same status also means the automation is not visible
 * or the memory routes are off for the organization, and a caller that
 * mirrors the cloud copy must not read those as a deletion.
 */
function isMemoryFileNotFound(error: unknown): boolean {
  return (
    readFactoryApiErrorBody(error, 404)?.errorType ===
    AUTOMATION_MEMORY_FILE_NOT_FOUND_ERROR_TYPE
  );
}

/** The skill file route's "no such skill or file" 404, told apart from the others as for memory. */
function isSkillFileNotFound(error: unknown): boolean {
  return (
    readFactoryApiErrorBody(error, 404)?.errorType ===
    AUTOMATION_SKILL_FILE_NOT_FOUND_ERROR_TYPE
  );
}

/**
 * The memory edit, skills, and run outcome routes' 424 for a change that
 * landed in part, as its own error (one mark for the three routes): an
 * edit or a skill operation that may have been applied, or a run outcome
 * change one of the two records took and the other did not. Its detail
 * says what to check before retrying. The other 424s of these routes
 * surface as the refusals they are, each decided before anything was
 * written.
 */
function toPartialChangeError(error: unknown): MetaError | undefined {
  const body = readFactoryApiErrorBody(error, 424);
  if (body?.errorType !== AUTOMATION_PARTIAL_CHANGE_ERROR_TYPE) {
    return undefined;
  }
  return new MetaError(
    body.detail ?? (error instanceof Error ? error.message : String(error)),
    { reason: AUTOMATION_PARTIAL_CHANGE_REASON }
  );
}

/**
 * One memory file of the automation's cloud copy; null when the cloud copy
 * has none at `path`. Every other refusal throws, including a 404 for an
 * automation this caller cannot read.
 */
export async function getAutomationMemoryFile(
  automationId: string,
  path: string
): Promise<AutomationMemoryFileResponse | null> {
  let response: Response;
  try {
    response = await routes().request({
      route: BackendRoute.GetAutomationMemoryFile,
      params: { automationId },
      init: {},
      query: new URLSearchParams({ path }),
    });
  } catch (error) {
    if (isMemoryFileNotFound(error)) return null;
    throw unwrapFactoryApiDetail(error);
  }
  const data = await readAutomationJson(response);
  const result = AutomationMemoryFileResponseSchema.safeParse(data);
  if (!result.success) {
    throw new MetaError(
      'Invalid automation memory file response',
      parseFailureMetadata(result.error)
    );
  }
  return result.data;
}

/**
 * The body of an edit the backend answered, parsed with its read schema,
 * which reads an answer it cannot interpret as `unknown` for the service to
 * report. The backend commits an edit before it answers, so a body that
 * cannot be read as JSON leaves the edit's outcome unknown too; that error
 * carries the reason the edit route's 424 does and the note for the
 * section, so the caller is told to read back before retrying rather than
 * to retry a failure.
 */
async function readEditResponse<T>(
  response: Response,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  section: AutomationContentSection
): Promise<T> {
  let data: unknown;
  try {
    data = await readAutomationJson(response);
  } catch (error) {
    if (!(error instanceof MetaError)) throw error;
    throw new MetaError(
      `${error.message}. ${UNKNOWN_CHANGE_OUTCOME_NOTE[section]}`,
      { ...error.metadata, reason: AUTOMATION_PARTIAL_CHANGE_REASON }
    );
  }
  return schema.parse(data);
}

/**
 * Apply one edit to a memory file of the automation's cloud copy. A
 * conflict (the edit could not apply; the current content comes with it)
 * is a normal answer; only a path, size, or permission refusal throws.
 */
export async function editAutomationMemory(
  automationId: string,
  body: AutomationMemoryEditRequest
): Promise<AutomationMemoryEditResponse> {
  let response: Response;
  try {
    response = await routes().request({
      route: BackendRoute.EditAutomationMemory,
      params: { automationId },
      init: {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    });
  } catch (error) {
    throw toPartialChangeError(error) ?? unwrapFactoryApiDetail(error);
  }
  return await readEditResponse(
    response,
    AutomationMemoryEditResponseSchema,
    AUTOMATION_MEMORY_DIR
  );
}

// The `skills/` section of an automation's cloud copy, the memory routes'
// sibling for automations whose runs start on a fresh Computer each time:
// paths are automation-relative (`skills/triage/SKILL.md`), in requests and
// answers alike.

/** Every skill of the automation's cloud copy with its files and digest, and the sync limits the skills are over. */
export async function listAutomationSkills(
  automationId: string
): Promise<AutomationSkillListResponse> {
  let response: Response;
  try {
    response = await routes().request({
      route: BackendRoute.ListAutomationSkills,
      params: { automationId },
      init: {},
    });
  } catch (error) {
    throw unwrapFactoryApiDetail(error);
  }
  const data = await readAutomationJson(response);
  const result = AutomationSkillListEnvelopeSchema.safeParse(data);
  if (!result.success) {
    throw new MetaError(
      'Invalid automation skill list response',
      parseFailureMetadata(result.error)
    );
  }
  return {
    ...result.data,
    skills: parseEachDroppingUnreadable(
      result.data.skills,
      AutomationSkillSummarySchema,
      'Automation skill listing skipped unreadable skills'
    ),
  };
}

/**
 * One skill file of the automation's cloud copy, by its automation-relative
 * path (`skills/triage/SKILL.md`), with the digest of the skill directory it
 * sits in; null when the cloud copy has no such skill or file.
 */
export async function getAutomationSkillFile(
  automationId: string,
  path: string
): Promise<AutomationSkillFileResponse | null> {
  let response: Response;
  try {
    response = await routes().request({
      route: BackendRoute.GetAutomationSkillFile,
      params: { automationId },
      init: {},
      query: new URLSearchParams({ path }),
    });
  } catch (error) {
    // Only the route's own answer means the file is absent: an older backend
    // without the route answers 404 too, and a caller that mirrors the cloud
    // copy must not remove its local file for that.
    if (isSkillFileNotFound(error)) return null;
    throw unwrapFactoryApiDetail(error);
  }
  const data = await readAutomationJson(response);
  const result = AutomationSkillFileResponseSchema.safeParse(data);
  if (!result.success) {
    throw new MetaError(
      'Invalid automation skill file response',
      parseFailureMetadata(result.error)
    );
  }
  return result.data;
}

/**
 * Apply one operation to a path under `skills/` of the automation's cloud
 * copy: an edit of a file, or a create, move, or delete of a skill
 * directory. A conflict (the operation could not apply; the file's current
 * content, or the directory's files, come with it) is a normal answer; only
 * a name, path, size, or permission refusal throws.
 */
export async function editAutomationSkill(
  automationId: string,
  body: AutomationSkillEditRequest
): Promise<AutomationSkillEditResponse> {
  let response: Response;
  try {
    response = await routes().request({
      route: BackendRoute.EditAutomationSkill,
      params: { automationId },
      init: {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    });
  } catch (error) {
    throw toPartialChangeError(error) ?? unwrapFactoryApiDetail(error);
  }
  return await readEditResponse(
    response,
    AutomationSkillEditResponseSchema,
    AUTOMATION_SKILLS_DIR
  );
}

/**
 * The fields of the changed run this client reads back. The whole run row
 * (`AutomationRunSchema`) closes `status` and `type` over this build's
 * enums, which a newer backend may extend, and a 2xx already says the change
 * was saved: a row this build cannot read in full must not report the change
 * as failed and send the user into a retry that fails the same way. An
 * `outcome` or `outcomeOverride` it cannot read is dropped, as the row
 * reader drops an unreadable override.
 */
export const RunOutcomeChangeAnswerSchema = z.object({
  outcome: AutomationRunOutcomeStatusSchema.optional().catch(undefined),
  failureReason: z.string().optional(),
  errorMessage: z.string().optional(),
  outcomeOverride:
    AutomationRunOutcomeOverrideSummarySchema.optional().catch(undefined),
  outcomeOverrideRevision: z
    .number()
    .int()
    .positive()
    .optional()
    .catch(undefined),
  /** Whether the change also reached the automation's own `runs.json`; see `UpdateAutomationRunOutcomeResponseSchema`. */
  fileUpdated: z.boolean().optional(),
});

/**
 * Set or clear (`outcomeOverride: null`) a user's change to a finished run's
 * outcome on the backend's run record. Returns what the run now shows:
 * `outcome` already reflects the change, `outcomeOverride` carries the
 * recorded outcome and who changed it, and `outcomeOverrideRevision` is
 * the number the backend stamped on the change, which a local projection
 * orders by (a backend that predates it answers without one).
 */
export async function updateAutomationRunOutcome({
  automationId,
  runId,
  body,
}: UpdateAutomationRunOutcomeInput): Promise<RunOutcomeChangeAnswer> {
  let response: Response;
  try {
    response = await routes().request({
      route: BackendRoute.UpdateAutomationRunOutcome,
      params: { automationId, runId },
      init: {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    });
  } catch (error) {
    // The route's refusals (unknown run, run not finished) are written for
    // the owner; surface them, not the envelope. The one 424 that is not a
    // refusal says one of the two records changed and the other did not.
    throw toPartialChangeError(error) ?? unwrapFactoryApiDetailOrStatus(error);
  }
  const data = await readAutomationJson(response);
  const result = RunOutcomeChangeAnswerSchema.safeParse(data);
  if (!result.success) {
    throw new MetaError(
      'Invalid automation run response from outcome update',
      parseFailureMetadata(result.error)
    );
  }
  return result.data;
}
