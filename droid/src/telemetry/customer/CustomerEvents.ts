/**
 * Legacy event emitter: the customer endpoint's default telemetry surface.
 *
 * Under `telemetry.format: 'legacy'` (the default, or `OTEL_TELEMETRY_FORMAT`
 * when the org leaves it unset), the organization's own collector receives
 * these five zero-duration event spans INSTEAD of the agent trace
 * (`@/telemetry/agent/AgentTelemetry`), which is the shape existing org
 * dashboards consume. Factory's leg never carries them — they hold per-user
 * identity and, when content is enabled, message content — which
 * `CustomerOtelClient` enforces by routing the legacy instrumentation scope to
 * the customer leg only. FAC-21282 tracks retiring this surface once the
 * default format flips to `genai`.
 *
 * The span shapes are frozen: byte-faithful names and attributes are this
 * emitter's entire value. Fix bugs here only when they also existed in the
 * retired original.
 */

import { SpanKind, SpanStatusCode } from '@opentelemetry/api';

import { logException } from '@factory/logging';
import { getAuthedUser } from '@factory/runtime/auth';

import { getRuntimeAuthConfig } from '@/environment';
import { getSettingsService } from '@/services/SettingsService';
import { truncateAttribute } from '@/telemetry/agent/AgentTelemetry';
import { isSpanContentEnabled } from '@/telemetry/agent/spanContentGate';
import type { CustomerOtelClient } from '@/telemetry/customer/CustomerOtelClient';
import { OtelEventName } from '@/telemetry/customer/enums';

import type { TelemetrySettings } from '@factory/common/settings';

export class CustomerEvents {
  private static client: CustomerOtelClient | null = null;

  private static managedTelemetry: TelemetrySettings | undefined;

  private static identityAttributes: Promise<Record<string, string>> | null =
    null;

  /**
   * @param managedTelemetry - Org-managed telemetry block, sourced from the
   * Org settings level only, for the per-emit content gate.
   */
  static initialize(
    client: CustomerOtelClient,
    managedTelemetry?: TelemetrySettings
  ) {
    this.client = client;
    this.managedTelemetry = managedTelemetry;
    // Identity can change across a re-login, and login re-runs telemetry
    // initialization, so the memo lives exactly one initialize long.
    this.identityAttributes = null;
  }

  static emitUserMessage(
    content: string,
    sessionId: string,
    promptId?: string
  ): void {
    if (!this.canEmitContent()) return;
    void this.emitEvent(OtelEventName.USER_MESSAGE, {
      'message.role': 'user',
      'message.content': truncateAttribute(content),
      'session.id': sessionId,
      ...(promptId ? { 'prompt.id': promptId } : {}),
    });
  }

  static emitAssistantMessage(
    content: string,
    sessionId: string,
    promptId?: string
  ): void {
    if (!this.canEmitContent()) return;
    void this.emitEvent(OtelEventName.ASSISTANT_MESSAGE, {
      'message.role': 'assistant',
      'message.content': truncateAttribute(content),
      'session.id': sessionId,
      ...(promptId ? { 'prompt.id': promptId } : {}),
    });
  }

  static emitToolCall(
    toolName: string,
    toolId: string,
    input: unknown,
    sessionId: string,
    promptId?: string
  ): void {
    if (!this.canEmitContent()) return;
    // Serialized here rather than inside emitEvent's guard: a circular or
    // BigInt-bearing input must not throw into the AgentEventBus handler.
    let serializedInput = '';
    try {
      serializedInput = JSON.stringify(input) ?? '';
    } catch {
      serializedInput = '';
    }
    void this.emitEvent(OtelEventName.TOOL_CALL, {
      'tool.name': toolName,
      'tool.id': toolId,
      'tool.input': truncateAttribute(serializedInput),
      'session.id': sessionId,
      ...(promptId ? { 'prompt.id': promptId } : {}),
    });
  }

  static emitToolResult(
    toolId: string,
    result: string,
    isError: boolean,
    sessionId: string,
    promptId?: string
  ): void {
    if (!this.canEmitContent()) return;
    void this.emitEvent(OtelEventName.TOOL_RESULT, {
      'tool.id': toolId,
      'tool.result': truncateAttribute(result),
      'tool.is_error': String(isError),
      'session.id': sessionId,
      ...(promptId ? { 'prompt.id': promptId } : {}),
    });
  }

  /** Carries only token counts, so it is not content-gated. */
  static emitTurnComplete(
    tokenUsage: {
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
    },
    sessionId: string,
    promptId?: string
  ): void {
    const attrs: Record<string, string> = { 'session.id': sessionId };
    if (promptId) attrs['prompt.id'] = promptId;
    if (tokenUsage.inputTokens !== undefined) {
      attrs['token.input'] = String(tokenUsage.inputTokens);
    }
    if (tokenUsage.outputTokens !== undefined) {
      attrs['token.output'] = String(tokenUsage.outputTokens);
    }
    if (tokenUsage.cacheReadTokens !== undefined) {
      attrs['token.cache_read'] = String(tokenUsage.cacheReadTokens);
    }
    if (tokenUsage.cacheWriteTokens !== undefined) {
      attrs['token.cache_write'] = String(tokenUsage.cacheWriteTokens);
    }
    void this.emitEvent(OtelEventName.TURN_COMPLETE, attrs);
  }

  /**
   * Content gate for the four message/tool events, checked before the caller
   * pays for serialization or truncation; a closed gate drops these events
   * entirely, matching the retired subscriber. Content stays behind the same
   * opt-in and granularity rules as agent-trace content
   * (`isSpanContentEnabled`), read per emit so the two surfaces cannot drift.
   *
   * The sink argument is the legacy tracer's own existence rather than
   * `hasDistinctCustomerTraceSink`, which tracks the AGENT trace's leg and is
   * false in this format. A non-null legacy tracer is the equivalent proof for
   * this surface: it exists only when the customer leg routes the legacy
   * scope, which already requires a distinct customer sink and non-aggregate
   * granularity, and Factory's leg never carries that scope.
   */
  private static canEmitContent(): boolean {
    if (!this.client?.getLegacyEventTracer()) return false;
    return isSpanContentEnabled({
      managedTelemetry: this.managedTelemetry,
      hasDistinctCustomerTraceSink: true,
    });
  }

  /**
   * Identity resolution walks the credentials file (read + decrypt + parse),
   * so it runs once per initialize rather than once per span. Identity is
   * stamped unconditionally — no aggregate-granularity strip like
   * `AttributeEnhancingExporter` — because `initializeTraces` refuses to
   * activate legacy spans under aggregate granularity in the first place.
   */
  private static getIdentityAttributes(): Promise<Record<string, string>> {
    this.identityAttributes ??= (async () => {
      const attrs: Record<string, string> = {};
      try {
        const auth = await getAuthedUser(getRuntimeAuthConfig());
        attrs['user.id'] = auth?.userId ?? 'anonymous';
        attrs['user.email'] = auth?.email || 'unknown';
        attrs['organization.id'] = auth?.orgId ?? 'unknown';
      } catch {
        attrs['user.id'] = 'anonymous';
      }
      const parentSessionId = process.env.DROID_PARENT_SESSION_ID;
      if (parentSessionId) attrs['parent_session.id'] = parentSessionId;
      return attrs;
    })();
    return this.identityAttributes;
  }

  private static async getCommonAttributes(): Promise<Record<string, string>> {
    const attrs = { ...(await this.getIdentityAttributes()) };
    try {
      // Read per emit: the model can change mid-session and this is a sync
      // settings lookup, unlike identity.
      const modelId = getSettingsService().getModel();
      if (modelId) attrs['model.id'] = modelId;
    } catch {
      // not initialized
    }
    return attrs;
  }

  private static async emitEvent(
    name: OtelEventName,
    attributes: Record<string, string>
  ): Promise<void> {
    // Null wherever the customer leg does not route the legacy scope, so
    // every emitter above is a no-op in those configurations.
    const tracer = this.client?.getLegacyEventTracer();
    if (!tracer) return;

    try {
      const common = await this.getCommonAttributes();
      const span = tracer.startSpan(name, {
        kind: SpanKind.INTERNAL,
        attributes: { ...common, ...attributes },
      });
      span.setStatus({ code: SpanStatusCode.OK });
      span.end();
    } catch (error) {
      logException(error, '[CustomerEvents] Failed to emit event');
    }
  }

  /** Test affordance; production teardown is process exit. */
  static reset(): void {
    this.client = null;
    this.managedTelemetry = undefined;
    this.identityAttributes = null;
  }
}
