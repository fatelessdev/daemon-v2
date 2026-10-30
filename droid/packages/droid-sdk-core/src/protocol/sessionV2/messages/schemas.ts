import z from 'zod';

import {
  MessageVisibility,
  MessageRole,
  MessageContentBlockType,
  DocumentSourceType,
} from './enums';
import {
  ApiProvider,
  ChatCompletionReasoningField,
  ModelProvider,
  OpenAIPhase,
  ReasoningEffort,
} from '../../llm/enums';
import { SessionOrigin } from '../../session/sources/enums';
import { MissionV2SessionKind } from '../../session/tags/enums';
import { DroidInteractionMode } from '../../shared/enums';
import { tolerantPinnedOptional } from '../../shared/schemas';

// Base content block with optional id field
export const BaseContentBlockSchema = z.object({
  id: z.string().optional(),
});

// Text block
export const TextBlockSchema = BaseContentBlockSchema.extend({
  type: z.literal(MessageContentBlockType.Text),
  text: z.string(),
});

// Image source and block
export const Base64ImageSourceSchema = z.object({
  type: z.literal('base64'),
  data: z.string(),
  mediaType: z.enum(['image/jpeg', 'image/png', 'image/gif', 'image/webp']),
});

export const ImageBlockSchema = BaseContentBlockSchema.extend({
  type: z.literal(MessageContentBlockType.Image),
  source: Base64ImageSourceSchema,
  /**
   * True when the image was produced by the model (image generation) rather
   * than attached by the user. Lets renderers distinguish generated output
   * from user-provided content. Absent/false means user-attached.
   */
  generated: z.boolean().optional(),
});

// Thinking blocks
export const ThinkingBlockSchema = BaseContentBlockSchema.extend({
  type: z.literal(MessageContentBlockType.Thinking),
  signature: z.string(), // required but can be empty string for Gemini
  signatureProvider: z
    .union([z.nativeEnum(ModelProvider), z.literal('unknown')])
    .optional(),
  thinking: z.string(),
  durationMs: z.number().nonnegative().optional(),
});

export const RedactedThinkingBlockSchema = BaseContentBlockSchema.extend({
  type: z.literal(MessageContentBlockType.RedactedThinking),
  data: z.string(),
});

// Tool use block (id is required, not optional)
export const ToolUseSchema = z.object({
  type: z.literal(MessageContentBlockType.ToolUse),
  id: z.string(),
  input: z.record(z.unknown()),
  name: z.string(),
  thoughtSignature: z.string().optional(), // Gemini thought signature
  // OpenAI Responses function_call.namespace (native client tool search).
  // Provider-emitted and replayed verbatim; never synthesized.
  namespace: z.string().optional(),
  scriptExecution: z
    .object({
      runId: z.string(),
      outerToolUseId: z.string(),
    })
    .optional(),
});

// For now, this will be only used to send initial file content from the frontend to the daemon.
// In the future, when we switch off vercel, we'll be able to use this instead of parsedData.
export const Base64PDFSourceSchema = z.object({
  type: z.literal(DocumentSourceType.Base64),
  mediaType: z.literal('application/pdf'),
  data: z.string(),
  parsedData: z.string().optional(),
  name: z.string().optional(),
  path: z.string().optional(),
});

export const PlainTextSourceSchema = z.object({
  type: z.literal(DocumentSourceType.Text),
  mediaType: z.literal('text/plain'),
  data: z.string(),
  name: z.string().optional(),
  mime: z.string().optional(),
});

export const DocumentSourceSchema = z.union([
  Base64PDFSourceSchema,
  PlainTextSourceSchema,
]);

export const DocumentBlockSchema = BaseContentBlockSchema.extend({
  type: z.literal(MessageContentBlockType.Document),
  source: DocumentSourceSchema,
});

/** Content carried by a streamed tool result block. */
const ToolResultContentBlockSchema = z.union([
  TextBlockSchema,
  ImageBlockSchema,
  DocumentBlockSchema,
]);
export const ToolResultContentSchema = z.union([
  z.string(),
  z.array(ToolResultContentBlockSchema),
]);

/**
 * The human who wrote a user message, or answered a permission or AskUser
 * request, when that is not the account the session runs as. The daemon
 * stamps it from the verified identity of the connection that delivered it
 * (a shared-session member, an act-as operator, or a backend relay presenting
 * an attribution grant); clients never supply it. Stored text stays clean;
 * the model sees a `[From member …]` header added at request time, and
 * clients show the name. `name` is a display snapshot and is sanitized
 * wherever it is rendered, so reads stay tolerant; the daemon checks the id
 * when it stamps.
 */
export const MessageAuthorSchema = z.object({
  userId: z.string(),
  name: z.string().optional(),
  /** Where a relayed author wrote from (Slack, Linear, ...); absent in-app. */
  source: tolerantPinnedOptional(z.nativeEnum(SessionOrigin).optional()),
});

// Tool result block
export const ToolResultSchema = BaseContentBlockSchema.extend({
  type: z.literal(MessageContentBlockType.ToolResult),
  toolUseId: z.string(),
  content: ToolResultContentSchema.optional(),
  isError: z.boolean().optional(),
  /**
   * Model-facing text when the model reads something other than `content`:
   * a declared structured payload formatted by the tool, or a text result
   * followed by guidance for the model alone (a Read's line range). Already
   * bounded to the model budget. Every path that builds model input from a
   * tool result must send this in place of `content`: request history
   * through `applyOutputTransforms`, compaction and provider-switch
   * transcripts through `serializeConversation`. Absent when `content` is
   * what the model reads, including every result with image or document
   * blocks, which a string cannot carry.
   */
  modelContent: z.string().optional(),
  /**
   * Who answered the permission or AskUser request that gated this call, when
   * that was not the account the session runs as. Display only; never sent to
   * the model.
   */
  respondedBy: tolerantPinnedOptional(MessageAuthorSchema.optional()),
});

// Content block discriminated union
export const ContentBlockSchema = z.discriminatedUnion('type', [
  TextBlockSchema,
  ImageBlockSchema,
  ThinkingBlockSchema,
  RedactedThinkingBlockSchema,
  ToolUseSchema,
  ToolResultSchema,
  DocumentBlockSchema,
]);

// Cache label for caching support
export const CacheLabelSchema = z.object({
  cache_control: z
    .object({
      type: z.literal('ephemeral'),
      ttl: z.enum(['5m', '1h']).optional(),
    })
    .optional(),
});

const PersistedHookCommandSchema = z.object({
  command: z.string(),
  timeout: z.number().optional(),
});

const PersistedHookResultSchema = z.object({
  exitCode: z.number(),
  stdout: z.string(),
  stderr: z.string(),
  suppressOutput: z.boolean().optional(),
});

/**
 * The peer mission session that authored a user-role message, when it was not
 * the human; `kind` is the sender's role in the mission. Stored text stays
 * clean; the model sees a `[From …]` header added at request time, and
 * clients render the sender distinctly.
 */
export const MessageSenderSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal(MissionV2SessionKind.Orchestrator),
    /** The orchestrator's session id (the mission id). */
    sessionId: z.string().min(1),
  }),
  z.object({
    kind: z.literal(MissionV2SessionKind.Agent),
    /**
     * The agent's session title when it sent the message. Single line: the
     * title is interpolated into the attribution header the model reads.
     */
    title: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^\P{Cc}+$/u, 'Sender titles cannot contain control characters'),
    sessionId: z.string().min(1),
  }),
]);

export const MessageSequenceSchema = z.number().int().nonnegative();

// FactoryDroidMessage schema (used in JSON-RPC protocol and application)
export const FactoryDroidMessageSchema = z.object({
  id: z.string(),
  role: z.nativeEnum(MessageRole),
  content: z.array(ContentBlockSchema),
  createdAt: z.number(),
  updatedAt: z.number(),
  parentId: z.string().optional(),
  /**
   * Per-session monotonic order stamped at the daemon's JSONL persistence
   * boundary. The transcript's presentation order everywhere; absent on
   * messages persisted before the field existed and on unconfirmed
   * (not-yet-persisted) messages.
   */
  seq: MessageSequenceSchema.optional(),
  userMessageSource: z.nativeEnum(SessionOrigin).optional(),
  /** Set on user messages another mission session sent; absent for the human. */
  sender: MessageSenderSchema.optional(),
  /** Set on user messages a shared-session member wrote; absent otherwise. */
  author: MessageAuthorSchema.optional(),
  /**
   * Interaction mode the session was in when this message was sent.
   * Stamped on user messages at persist time; absent on older messages.
   */
  interactionMode: z.nativeEnum(DroidInteractionMode).optional(),
  visibility: z.nativeEnum(MessageVisibility).optional(),
  openaiMessageId: z.string().optional(),
  openaiPhase: z
    .enum([OpenAIPhase.Commentary, OpenAIPhase.FinalAnswer])
    .nullable()
    .optional(),
  openaiEncryptedContent: z.string().optional(),
  openaiReasoningId: z.string().optional(),
  openaiReasoningSummary: z.string().optional(),
  geminiThoughtSignature: z
    .string()
    .optional()
    .describe(
      '@deprecated Use thinking block `signature` fields with `signatureProvider: "google"` instead. Do not use in new code.'
    ),
  chatCompletionReasoningField: z
    .nativeEnum(ChatCompletionReasoningField)
    .optional(),
  chatCompletionReasoningContent: z.string().optional(),
  /** Opaque native Gemini model content JSON. Replay only; never visible text. */
  geminiNativeContent: z.string().optional(),
  isUserVisible: z.boolean().optional(), // deprecated
  isError: z.boolean().optional(),
  /** Concrete model id that served this turn. Assistant messages only. */
  modelId: z.string().optional(),
  /**
   * API route that served this turn. Assistant messages only; absent on
   * messages persisted before this field existed and on BYOK custom models,
   * which route directly rather than through a Factory proxy provider.
   *
   * Reasoning replay depends on this: OpenAI `encrypted_content` is sealed by
   * the org behind the route that issued it, so a blob is only replayable to
   * the same `apiProvider`.
   */
  apiProvider: z.nativeEnum(ApiProvider).optional(),
  /**
   * Router pseudo-model id (e.g. "auto") that picked `modelId` when the
   * active slot was router-configured. Unset for non-router turns.
   */
  routerId: z.string().optional(),
  /** Reasoning effort used for the request that produced this message. */
  reasoningEffort: z.nativeEnum(ReasoningEffort).optional(),
  hookEventName: z.string().optional(),
  hookMatcher: z.string().optional(),
  hookCommands: z.array(PersistedHookCommandSchema).optional(),
  hookStatus: z.enum(['executing', 'completed', 'error']).optional(),
  hookResults: z.array(PersistedHookResultSchema).optional(),
  hookToolCallId: z.string().optional(),
  hookParentId: z.string().optional(),
  hookOrder: z.number().optional(),
  hookPreventedAction: z.boolean().optional(),
  hiddenFromUserViews: z.boolean().optional(),
  hookStartTime: z.number().optional(),
  hookEndTime: z.number().optional(),
  isParallelExecution: z.boolean().optional(),
  parallelGroupId: z.string().optional(),
});

// FactoryDroidMessageWithCaching schema
export const FactoryDroidMessageWithCachingSchema =
  FactoryDroidMessageSchema.extend({
    content: z.array(ContentBlockSchema.and(CacheLabelSchema)),
  });
