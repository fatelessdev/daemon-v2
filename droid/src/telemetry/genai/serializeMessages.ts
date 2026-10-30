/**
 * Serializers for `gen_ai.input.messages` and `gen_ai.output.messages`, whose
 * semconv value is the normative message JSON as a string.
 *
 * The content these build with is whatever the agent trace already wrote to the
 * raw span: the content gate ran at write time, so nothing here re-gates,
 * truncates, or adds material of its own.
 */

import { logWarn } from '@factory/logging';

import {
  GenAiMessagePartType,
  GenAiMessageRole,
} from '@/telemetry/genai/enums';

interface GenAiTextPart {
  type: GenAiMessagePartType.Text;
  content: unknown;
}

interface GenAiMessage {
  role: GenAiMessageRole;
  parts: GenAiTextPart[];
  finish_reason?: string;
}

/**
 * JSON for the wire, or `undefined` when the content cannot be serialized —
 * the caller then omits the attribute. A telemetry mapper must not throw into
 * the export path, and content arrives as a span attribute value that the
 * mapper did not construct.
 */
function stringifyMessages(messages: GenAiMessage[]): string | undefined {
  try {
    return JSON.stringify(messages) ?? undefined;
  } catch (error) {
    logWarn('[GenAi] Failed to serialize messages attribute', { cause: error });
    return undefined;
  }
}

/** The user side of one turn, as `gen_ai.input.messages`. */
export function serializeInputMessages(content: unknown): string | undefined {
  return stringifyMessages([
    {
      role: GenAiMessageRole.User,
      parts: [{ type: GenAiMessagePartType.Text, content }],
    },
  ]);
}

/**
 * The assistant side of one LLM round-trip, as `gen_ai.output.messages`.
 *
 * @param finishReason - Carried on the message when the raw span recorded a
 * stop reason; omitted otherwise rather than defaulted.
 */
export function serializeOutputMessages(
  content: unknown,
  finishReason?: string
): string | undefined {
  return stringifyMessages([
    {
      role: GenAiMessageRole.Assistant,
      parts: [{ type: GenAiMessagePartType.Text, content }],
      ...(finishReason !== undefined ? { finish_reason: finishReason } : {}),
    },
  ]);
}
