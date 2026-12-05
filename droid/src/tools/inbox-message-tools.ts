import { z } from 'zod';

import { BackendRoute } from '@factory/common/api/backend';
import {
  INBOX_ACTOR_NAME_MAX_LENGTH,
  INBOX_MESSAGE_SELF_RECIPIENT,
  InboxMessageDeliveryStatus,
  InboxSendMessageResponseSchema,
} from '@factory/common/api/inbox';
import { PremErrorCode } from '@factory/common/api/prem';
import { ToolExecutionErrorType } from '@factory/common/session';
import { sendInboxMessageCliTool } from '@factory/droid-core/tools/definitions';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { Metrics, logInfo, logWarn } from '@factory/logging';
import {
  isFetchError,
  MetaError,
  ToolAbortError,
} from '@factory/logging/errors';
import { formatList } from '@factory/utils/format';
import { truncateInboxText } from '@factory/utils/inbox';
import {
  getActingSessionId,
  getMissionV2SessionTagMetadata,
} from '@factory/utils/session';

import { BackendClient, readRequestOrganizationId } from '@/api/BackendClient';
import { getEnv, getRuntimeAuthConfig } from '@/environment';
import { isCloudSessionSyncEnabled } from '@/services/CloudSyncService';
import { getSessionService } from '@/services/SessionService';
import { getTUIToolRegistry } from '@/tools/registry';
import type { CliClientToolDependencies } from '@/tools/types';

import type { InboxSendMessageRequest } from '@factory/common/api/inbox';
import type { SendInboxMessageParams } from '@factory/droid-core/tools/definitions/cli';
import type { DraftToolFeedback } from '@factory/droid-core/tools/types';

const METRIC = 'send_inbox_message_tool_invocation_count';
const UNAVAILABLE =
  'Inbox messages are not available on this deployment; tell the user.';
/** How the model reads a failed request, by `status` or `status:code`; anything else is the service's fault. */
const REQUEST_FAILURES: Partial<
  Record<string, { errorType: ToolExecutionErrorType; guidance?: string }>
> = {
  400: { errorType: ToolExecutionErrorType.InvalidParameterLLMError },
  413: { errorType: ToolExecutionErrorType.InvalidParameterLLMError },
  // A Prem without the route; the route's own 404 carries a code.
  404: {
    errorType: ToolExecutionErrorType.EnvironmentStateError,
    guidance: UNAVAILABLE,
  },
  [`404:${PremErrorCode.InboxMessageSessionUnknown}`]: {
    errorType: ToolExecutionErrorType.EnvironmentStateError,
    guidance:
      'This session has not been synced to Factory yet (or was deleted). Wait for the next sync and retry once, or tell the user.',
  },
};
const BUCKET_BY_STATUS: Partial<Record<string, 'delivered' | 'disabled'>> = {
  [InboxMessageDeliveryStatus.Created]: 'delivered',
  [InboxMessageDeliveryStatus.Duplicate]: 'delivered',
  [InboxMessageDeliveryStatus.Disabled]: 'disabled',
};
/** What is read from Prem's error body: `detail` for the model, `code` for the table above. */
const ErrorBodySchema = z.object({
  detail: z.string().optional(),
  code: z.string().optional(),
});

/** A send that stopped: what the model is told, and how the outcome is counted. */
class SendRefusal extends MetaError {
  constructor(
    message: string,
    readonly errorType = ToolExecutionErrorType.EnvironmentStateError,
    readonly outcome: 'failure' | 'undelivered' = 'failure'
  ) {
    super(message);
    this.name = 'SendRefusal';
    Object.setPrototypeOf(this, SendRefusal.prototype);
  }
}

/** The failed request as the model is told it: Prem's detail when the body carries one, never a raw page. */
function requestFailure(error: unknown): SendRefusal {
  if (!isFetchError(error)) {
    return new SendRefusal(
      `Sending the inbox message failed: ${error instanceof Error ? error.message : String(error)}`,
      ToolExecutionErrorType.ExternalAPIError
    );
  }
  const { status, statusText } = error.response;
  let body: z.infer<typeof ErrorBodySchema> = {};
  try {
    body = ErrorBodySchema.parse(
      JSON.parse(String(error.metadata?.errorMessage))
    );
  } catch {
    // Not a JSON object; the status line stands in for it.
  }
  const failure =
    REQUEST_FAILURES[`${status}:${body.code}`] ?? REQUEST_FAILURES[status];
  const detail = body.detail ?? (statusText || `HTTP ${status}`);
  return new SendRefusal(
    `Sending the inbox message failed (HTTP ${status}): ${detail}${failure?.guidance ? ` ${failure.guidance}` : ''}`,
    failure?.errorType ?? ToolExecutionErrorType.ExternalAPIError
  );
}

/** The request as sent: trimmed, `me` in its canonical spelling, and a mission session's title naming a sender whose identity names no person. */
function buildRequest(
  { recipients, title, body }: SendInboxMessageParams,
  toolCallId: string
): InboxSendMessageRequest {
  const request = {
    recipients: recipients
      .map((recipient) => recipient.trim())
      .filter((recipient) => recipient.length > 0)
      .map((recipient) =>
        recipient.toLowerCase() === INBOX_MESSAGE_SELF_RECIPIENT
          ? INBOX_MESSAGE_SELF_RECIPIENT
          : recipient
      ),
    title: title.trim(),
    body: body.trim(),
    toolCallId,
  };
  const sessions = getSessionService();
  const senderName = getMissionV2SessionTagMetadata(
    sessions.getCurrentSessionTags()
  )
    ? sessions.getSessionTitle()?.trim()
    : undefined;
  // Clamped whole characters at a time: a split surrogate pair is a name
  // the store refuses.
  return senderName
    ? {
        ...request,
        senderName: truncateInboxText(senderName, INBOX_ACTOR_NAME_MAX_LENGTH),
      }
    : request;
}

/**
 * The outcome as the model relays it: who has the message, who does not
 * and why as far as the sender may know, and where it opens. The link is
 * the user's own copy, so it is given only when they received one.
 */
function formatReport(
  deliveries: ReadonlyArray<{ recipient: string; status: string }>,
  url: string
): { text: string; delivered: number } {
  const named = (bucket: string) =>
    deliveries
      .filter(
        ({ status }) => (BUCKET_BY_STATUS[status] ?? 'unreached') === bucket
      )
      .map(({ recipient }) =>
        recipient === INBOX_MESSAGE_SELF_RECIPIENT ? 'you' : recipient
      );
  const delivered = named('delivered');
  const disabled = named('disabled');
  const unreached = named('unreached');
  const addresses = unreached.filter((name) => name !== 'you');
  const lines = [
    delivered.length > 0 && `Delivered to ${formatList(delivered, 'en')}.`,
    disabled.length > 0 &&
      `Not delivered to ${formatList(disabled, 'en')}: the inbox, or agent messages in it, is turned off in Settings > Inbox, or the inbox is not enabled for this organization.`,
    // Only a service account's `me` goes unreached: nobody started or joined its session.
    unreached.includes('you') &&
      'Not delivered to you: this session has no members to deliver to.',
    addresses.length > 0 &&
      `Not delivered to ${formatList(addresses, 'en')}: not a member of this organization with the inbox turned on. Do not retry these addresses.`,
    delivered.includes('you')
      ? `Open it: ${url}`
      : delivered.length > 0 && 'Each recipient finds it in their inbox.',
  ];
  return {
    text: lines.filter((line) => typeof line === 'string').join('\n'),
    delivered: delivered.length,
  };
}

/** Where the user opens their copy; the organization keeps the link valid for someone signed into another, and without it the active organization's inbox opens. */
async function itemUrl(itemId: string): Promise<string> {
  const url = new URL('/inbox', getEnv().appBaseUrl);
  url.searchParams.set('filter', 'all');
  url.searchParams.set('item', itemId);
  try {
    const orgId = await readRequestOrganizationId(getRuntimeAuthConfig());
    if (orgId) url.searchParams.set('activeOrganizationId', orgId);
  } catch (cause) {
    logWarn('[Tool] Inbox message link names no organization', { cause });
  }
  return url.toString();
}

function getToolSessionId(
  dependencies: CliClientToolDependencies
): string | undefined {
  const sessionService = getSessionService();
  return getActingSessionId(
    sessionService.getCurrentSessionTags(),
    dependencies.sessionId === 'unknown'
      ? (sessionService.getCurrentSessionId() ?? undefined)
      : dependencies.sessionId
  );
}

/** Sends the message and returns the report, or throws the `SendRefusal` the model is told about. */
async function sendInboxMessage(
  dependencies: CliClientToolDependencies,
  parameters: SendInboxMessageParams
): Promise<string> {
  const sessionId = getToolSessionId(dependencies);
  if (!sessionId) {
    throw new SendRefusal('No active session to send an inbox message from.');
  }
  // The message is keyed by the tool call; a call the runtime could not
  // name would collide with every other such call from this session.
  const { toolCallId } = dependencies;
  if (!toolCallId || toolCallId === 'unknown') {
    throw new SendRefusal(
      'This call has no id to key the message by; try again.'
    );
  }
  // The server knows the session only once it has been synced.
  if (!isCloudSessionSyncEnabled()) {
    throw new SendRefusal(
      'Session contents sync is required to send inbox messages, but it is currently disabled.'
    );
  }
  const request = buildRequest(parameters, toolCallId);
  const client = new BackendClient();
  // Inbox items live on Prem; an organization served by the hosted backend
  // alone has nowhere to deliver a message.
  if (!(await client.resolvePremBaseHost())) throw new SendRefusal(UNAVAILABLE);
  let payload: unknown;
  try {
    const raw = await client.request({
      route: BackendRoute.SendInboxMessage,
      params: { sessionId },
      init: {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        signal: dependencies.abortSignal,
      },
      requireCredentials: true,
    });
    payload = await raw.json();
  } catch (error) {
    if (dependencies.abortSignal?.aborted) throw new ToolAbortError();
    throw requestFailure(error);
  }
  const response = InboxSendMessageResponseSchema.safeParse(payload);
  if (!response.success) {
    throw new SendRefusal(
      'The inbox service returned an unexpected response.',
      ToolExecutionErrorType.ExternalAPIError
    );
  }
  const { itemId, deliveries } = response.data;
  const report = formatReport(deliveries, await itemUrl(itemId));
  logInfo('[Tool] Inbox message sent', { sessionId, count: report.delivered });
  if (report.delivered === 0) {
    throw new SendRefusal(report.text, undefined, 'undelivered');
  }
  return report.text;
}

/** `isToolEnabled` is read live, so an inbox or mission that appears after the catalog was built still gets the tool. */
export function registerInboxMessageTools({
  isToolEnabled,
}: {
  isToolEnabled: () => boolean;
}): void {
  getTUIToolRegistry().register({
    tool: { ...sendInboxMessageCliTool, isToolEnabled },
    executorFactory: () => ({
      async *execute(
        dependencies: CliClientToolDependencies,
        parameters: SendInboxMessageParams
      ): AsyncGenerator<DraftToolFeedback<string>> {
        if (dependencies.abortSignal?.aborted) throw new ToolAbortError();
        try {
          const value = await sendInboxMessage(dependencies, parameters);
          Metrics.addToCounter(METRIC, 1, { status: 'success' });
          yield { type: DraftToolFeedbackType.Result, isError: false, value };
        } catch (error) {
          if (!(error instanceof SendRefusal)) throw error;
          Metrics.addToCounter(METRIC, 1, { status: error.outcome });
          yield {
            type: DraftToolFeedbackType.Result,
            isError: true,
            errorType: error.errorType,
            userError: error.message,
            llmError: error.message,
          };
        }
      },
    }),
  });
}
