import z from 'zod';

import { DocRefSchema } from '../../context/doc-comments';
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
import {
  readableListSchema,
  tolerantPinnedOptional,
  UnknownKindVariantSchema,
  unknownKindVariant,
  withUnknownVariant,
} from '../../shared/schemas';
import {
  MAX_MESSAGE_REACTION_EMOJI_LENGTH,
  MAX_MESSAGE_SENDER_TITLE_LENGTH,
  MESSAGE_REACTION_EMOJI_PATTERN,
  WORK_UPDATE_SENDER_KIND,
} from '../constants';
import {
  MessageVisibility,
  MessageRole,
  MessageContentBlockType,
  DocumentSourceType,
  SystemNoticeKind,
} from './enums';

// Base content block with optional id field
export const BaseContentBlockSchema = z.object({
  id: z.string().optional(),
});

/**
 * Present only on display-projected messages. The block's payload (image or
 * document `source.data`, or tool_result `content`) is intentionally empty;
 * fetch the full block with daemon.get_message_blocks.
 */
export const ElidedSchema = z.object({
  bytes: z.number().int().nonnegative(),
  lines: z.number().int().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  preview: z.string().optional(),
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
  elided: ElidedSchema.optional(),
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
  /**
   * The text is a progress update the model wrote for the user (Anthropic
   * `thinking.display: "updates"`), shown like assistant text rather than
   * as reasoning.
   */
  progressUpdate: z.boolean().optional(),
});

/**
 * A progress update with text to show. Surfaces render these as assistant
 * text; an empty one is dropped rather than shown as reasoning.
 */
export function isVisibleProgressUpdate(block: {
  type?: string;
  progressUpdate?: boolean;
  thinking?: string;
}): boolean {
  return (
    block.type === MessageContentBlockType.Thinking &&
    block.progressUpdate === true &&
    !!block.thinking?.trim()
  );
}

export const RedactedThinkingBlockSchema = BaseContentBlockSchema.extend({
  type: z.literal(MessageContentBlockType.RedactedThinking),
  data: z.string(),
});

/**
 * The step of a Script's program a call is in: the comment line the program
 * wrote above it, trimmed, and that comment's offset in the program. The
 * offset is the step's identity, so two comments with the same text head two
 * steps, and every call a loop body makes under its one comment is in one.
 * The step is lexical: it is the comment above the statement that holds the
 * call's site in the program text, so a call made inside a helper is in the
 * step the helper was written under, not the one it was called from.
 * The program is the text the runtime read. It differs from the text the
 * Script's tool use holds when the call has directive lines or input blocks,
 * which the runtime lifts out, or parses only once its argument markup is
 * repaired. So an offset in the program, a step's or a call's `site`, is an
 * identity within its run and does not index the tool use's `script` input.
 */
export const ScriptStepSchema = z.object({
  offset: z.number(),
  text: z.string(),
});

/**
 * One preview row of a Script's nested calls, folded from the oracle's dry
 * run (`@factory/utils/messages` `ScriptOracleRow`). A string the oracle
 * knows only in stretches arrives as `{ $gaps: [...] }`, a value it does not
 * know as `{ $gap: true }`; both are plain JSON inside `input`.
 */
export const ScriptOracleRowSchema = z.object({
  id: z.string(),
  site: z.number().optional(),
  toolName: z.string(),
  path: z.array(z.string()),
  input: z.record(z.unknown()),
  count: z.number(),
});

/** The oracle's preview of one Script while its text streams. */
export const ScriptOracleStateSchema = z.object({
  /** Every call the dry run saw, including those folded into rows past the row cap. */
  callCount: z.number(),
  rows: z.array(ScriptOracleRowSchema),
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
      /**
       * Offset of the `tools` identifier that made this call, in the program
       * as {@link ScriptStepSchema} defines it. Read from persisted transcripts
       * and notifications, so no range check: a reader never fails a message
       * over a value it would not have written.
       */
      site: z.number().optional(),
      /** The step the site is in; absent when the program wrote no comment line above it. */
      step: ScriptStepSchema.optional(),
      /**
       * Tool replies the program had received when it issued this call.
       * Calls with equal values were issued together; a call that used a
       * reply always has a larger value than the call that produced it.
       * Absent on calls recorded before the runtime stamped it.
       */
      seen: z.number().optional(),
    })
    .optional(),
  /** On a Script call: the oracle's preview while its text streams. */
  scriptOracle: ScriptOracleStateSchema.optional(),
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
  elided: ElidedSchema.optional(),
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
  /**
   * Set when the person wrote as a member of a session its owner shared with
   * them; absent for an act-as operator and a relayed author, who are not
   * members.
   */
  sharedSessionMember: tolerantPinnedOptional(z.literal(true).optional()),
  /**
   * The backend's attribution receipt for this person acting for the
   * session's principal, issued when it verified the connection's grant or relay claim. Opaque to
   * clients; the CLI forwards it with the tool calls this person caused so
   * the backend can record the attribution as verified rather than asserted.
   * It grants nothing.
   */
  receipt: z.string().optional(),
});

/**
 * A person a message mentions. `name` is a display snapshot, sanitized like
 * an author's name. On a user message the text keeps the plain `@name`, the
 * id tells apart people who share a name, and the `userId` comes from the
 * client unchecked: it is not verified to be a session member, so anything
 * that notifies must check membership itself. On an assistant message the
 * text writes a mention link (`formatMention`), and the daemon listed the id
 * only after checking it against the session's members and submitting it
 * for notification; a transcript draws a chip only for an id listed here.
 * Never sent to the model.
 */
export const MessageMentionSchema = z.object({
  userId: z.string(),
  name: z.string(),
});

/**
 * How every reader takes a message's `mentions`: an entry it cannot read is
 * skipped, and a value that is not a list reads as absent, so neither fails
 * the message nor costs the other entries.
 */
export const MessageMentionListSchema = tolerantPinnedOptional(
  readableListSchema(MessageMentionSchema).optional()
);

/**
 * How every reader takes a message's `replyTo`, as it takes `mentions`: an
 * entry it cannot read is skipped and a value that is not a list reads as
 * absent. The worker keeps only ids a chat can name (`sanitizeChatReplyTo`).
 */
export const MessageReplyToListSchema = tolerantPinnedOptional(
  readableListSchema(z.string()).optional()
);

/**
 * A Unicode emoji and nothing else; custom shortcodes and words are refused.
 * Requests that add or take back a reaction enforce it, so the transcript
 * only ever records such an emoji, while readers take any non-empty string
 * and a newer writer's emoji never breaks them.
 */
export const MessageReactionEmojiSchema = z
  .string()
  .min(1)
  .max(MAX_MESSAGE_REACTION_EMOJI_LENGTH)
  .regex(MESSAGE_REACTION_EMOJI_PATTERN);

/**
 * One person's emoji on one message. The session's computer writes it from
 * the verified identity of the person who reacted; `name` is a display
 * snapshot taken then, kept after they leave the session. Never part of the
 * message itself, so a message's stored line never changes.
 */
export const MessageReactionSchema = z.object({
  messageId: z.string().min(1),
  emoji: z.string().min(1),
  userId: z.string().min(1),
  name: z.string().optional(),
});

// Tool result block
export const ToolResultSchema = BaseContentBlockSchema.extend({
  type: z.literal(MessageContentBlockType.ToolResult),
  toolUseId: z.string(),
  content: ToolResultContentSchema.optional(),
  elided: ElidedSchema.optional(),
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
  /**
   * Set on the result of a call only the model is shown: no surface renders
   * the call or its result. A Script the oracle refused before its approval
   * prompt is one; the model fixes its program from the refusal, and the
   * user had nothing to approve.
   */
  modelOnly: z.boolean().optional(),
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

type NonStreamingContentBlockSchema = Exclude<
  (typeof ContentBlockSchema.options)[number],
  typeof TextBlockSchema | typeof ThinkingBlockSchema
>;

const streamingBlockShape = { isStreaming: z.boolean().optional() };

/**
 * Content blocks as a live session holds them. A live session's load snapshot
 * serves the in-flight reply from memory, so its open text or thinking block
 * carries `isStreaming`. Persisted and public messages never carry the flag
 * and use `ContentBlockSchema`; every other member is shared with it.
 */
export const RuntimeContentBlockSchema = z.discriminatedUnion('type', [
  TextBlockSchema.extend(streamingBlockShape),
  ThinkingBlockSchema.extend({
    ...streamingBlockShape,
    // A provider added after this client must not fail a newer daemon's
    // whole load snapshot.
    signatureProvider: tolerantPinnedOptional(
      ThinkingBlockSchema.shape.signatureProvider
    ),
  }),
  ...ContentBlockSchema.options.filter(
    (schema): schema is NonStreamingContentBlockSchema =>
      schema !== TextBlockSchema && schema !== ThinkingBlockSchema
  ),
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

export const PersistedHookResultSchema = z.object({
  exitCode: z.number(),
  stdout: z.string(),
  stderr: z.string(),
  suppressOutput: z.boolean().optional(),
  cancelled: tolerantPinnedOptional(z.literal(true).optional()).describe(
    "The run's abort ended this hook before it exited; exitCode, stdout and stderr are the cancellation's, not the hook's."
  ),
  error: z
    .string()
    .optional()
    .describe(
      'Diagnostic for this hook alone, never its decision: why it failed (it could not run, timed out, printed JSON that does not parse or fails validation, or exited non-zero with plain-text stdout, or with any stdout where onFailure: "block" applies), or, for an exit 2, its stderr, else its plain-text stdout, else its exit code. A JSON block or deny alone does not create a diagnostic. Absent when the hook succeeded or was cancelled, and on rows recorded before this field existed even if the hook failed. A non-zero exitCode alone is not a failure: exit 1 with valid JSON output succeeds, except on a PreToolUse, PostToolUse, UserPromptSubmit or PreCompact hook with onFailure: "block", which fails on any exit other than 0 or 2.'
    ),
});

/**
 * Whether the run's abort ended a hook before it exited. Only `true` marks
 * one: a session file is also read as parsed JSON with no schema.
 */
export function isCancelledHookResult(result: {
  cancelled?: unknown;
}): boolean {
  return result.cancelled === true;
}

/**
 * A hook failed when its result says why; the exit code alone does not
 * decide (exit 1 with valid JSON output succeeds unless the hook's
 * onFailure: "block" applies, exit 0 with invalid JSON output fails). A
 * cancelled hook did not fail.
 */
export function isFailedHookResult(result: { error?: unknown }): boolean {
  return result.error !== undefined;
}

/**
 * What of a hook row shows: the command/result pairs whose hook the run's
 * abort did not end (a command with no result yet stays). Undefined when the
 * abort ended every hook the row settled: that row shows nothing and counts
 * nothing, whatever its status.
 */
export function shownHookRow<
  Command,
  Result extends { exitCode: number; cancelled?: unknown },
>(row: {
  hookCommands?: readonly Command[];
  hookResults?: readonly Result[];
}): { hookCommands: Command[]; hookResults: Result[] } | undefined {
  const results = row.hookResults ?? [];
  const hookResults = results.filter(
    (result) => !isCancelledHookResult(result)
  );
  if (results.length > 0 && hookResults.length === 0) {
    return undefined;
  }
  return {
    hookCommands: (row.hookCommands ?? []).filter((_, index) => {
      const result = results[index];
      return result === undefined || !isCancelledHookResult(result);
    }),
    hookResults,
  };
}

/**
 * A session title as a sender carries it. Single line: the title is
 * interpolated into the attribution header the model reads.
 */
const senderTitleSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_MESSAGE_SENDER_TITLE_LENGTH)
  .regex(/^\P{Cc}+$/u, 'Sender titles cannot contain control characters');

/**
 * The peer mission session that authored a user-role message, when it was not
 * the human; `kind` is the sender's role in the mission, or the user's
 * top-level session writing into work the user owns. Stored text stays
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
    title: senderTitleSchema,
    sessionId: z.string().min(1),
  }),
  z.object({
    kind: z.literal(MissionV2SessionKind.TopLevel),
    /** The user's top-level session. */
    sessionId: z.string().min(1),
  }),
  z.object({
    kind: z.literal(WORK_UPDATE_SENDER_KIND),
    /**
     * The watched sessions whose changes the note reports, most recent
     * first. Notes that queue while the top-level session is busy arrive as
     * one message, so there can be several.
     */
    sessions: z
      .array(
        z.object({
          sessionId: z.string().min(1),
          title: senderTitleSchema,
        })
      )
      .min(1),
  }),
]);

/**
 * The doc comment thread a user message hands to an agent. The message text
 * carries the thread itself; this tells clients which thread to open.
 */
export const DocCommentThreadRefSchema = z.object({
  threadId: z.string().uuid(),
  doc: DocRefSchema,
  /** The doc's path when the message was sent, for display. */
  documentPath: z.string().min(1),
});

/**
 * {@link DocCommentThreadRefSchema} as clients read it back: a doc kind from a
 * newer client reads as the `unknown` variant, so the message still names
 * its thread.
 */
export const ReadDocCommentThreadRefSchema = DocCommentThreadRefSchema.extend({
  doc: withUnknownVariant(
    DocRefSchema,
    UnknownKindVariantSchema,
    unknownKindVariant
  ).describe(
    'The `unknown` form records a doc reference that could not be read, such as one whose `kind` a newer client added; `reportedKind` is the `kind` it carried.'
  ),
});

/**
 * A session rename recorded in the transcript so clients can render it as a
 * dedicated rename row instead of the plain fallback text.
 */
export const SessionRenameSchema = z.object({
  title: z.string(),
});

export const MessageSequenceSchema = z.number().int().nonnegative();

// FactoryDroidMessage schema (used in JSON-RPC protocol and application)
export const FactoryDroidMessageSchema = z.object({
  id: z.string(),
  role: z.nativeEnum(MessageRole),
  content: z.array(ContentBlockSchema),
  createdAt: z
    .number()
    .describe('Unix timestamp, in milliseconds, when the message was created.'),
  updatedAt: z
    .number()
    .describe(
      'Unix timestamp, in milliseconds, when the message last changed.'
    ),
  parentId: z.string().optional(),
  /**
   * Per-session monotonic order stamped at the daemon's JSONL persistence
   * boundary. The transcript's presentation order everywhere; absent on
   * messages persisted before the field existed and on unconfirmed
   * (not-yet-persisted) messages.
   */
  seq: MessageSequenceSchema.optional(),
  userMessageSource: z.nativeEnum(SessionOrigin).optional(),
  /**
   * Set on user messages nobody typed into the session: an automation's
   * event its sender composed. Its sender chose every byte of the text, so
   * nothing in it records what the session did: a skill block in it names no
   * skill the session loaded, and an attachment note no image its user
   * attached.
   */
  literalText: z.literal(true).optional().catch(undefined),
  /**
   * Set on user messages another mission session sent; absent for the human.
   * A sender kind this reader does not know reads as absent, so the message
   * still shows.
   */
  sender: tolerantPinnedOptional(MessageSenderSchema.optional()),
  /** Set on user messages a shared-session member wrote; absent otherwise. */
  author: MessageAuthorSchema.optional(),
  /** Set on user messages that send a doc comment thread; absent otherwise. */
  docCommentThread: tolerantPinnedOptional(
    ReadDocCommentThreadRefSchema.optional()
  ),
  /** Set on user-only rename notices; absent otherwise. */
  sessionRename: tolerantPinnedOptional(SessionRenameSchema.optional()),
  /**
   * People the message mentions (see {@link MessageMentionSchema}). Absent
   * when it mentions no one and on messages from before the field existed.
   */
  mentions: MessageMentionListSchema,
  /**
   * The messages a user message replies to: human messages or orchestrator
   * `MessageUser` calls. Absent at the top level.
   */
  replyTo: MessageReplyToListSchema,
  /**
   * Interaction mode the session was in when this message was sent.
   * Stamped on user messages at persist time; absent on older messages.
   */
  interactionMode: z.nativeEnum(DroidInteractionMode).optional(),
  visibility: z.nativeEnum(MessageVisibility).optional(),
  systemNotice: z
    .literal(true)
    .optional()
    .describe(
      'Marks a notice the harness wrote into the conversation, such as a provider error or a skill activation. The role is unchanged by it, so readers that predate the marker still show its text.'
    )
    .catch(undefined),
  // A kind this reader does not know reads as absent.
  noticeKind: tolerantPinnedOptional(
    z.nativeEnum(SystemNoticeKind).optional()
  ).describe(
    'On a system notice: what it reports. More values may be added; treat a value you do not know as unknown. A client that hides system notices should still show the reasoning_effort_disabled kind, because it explains why the reasoning level in use differs from the one selected.'
  ),
  reasoningEffortStepDown: tolerantPinnedOptional(
    z
      .object({
        modelId: z.string(),
        // A level added later reads as absent, so the notice is compared as
        // a different step-down instead of failing the row.
        requested: tolerantPinnedOptional(
          z.nativeEnum(ReasoningEffort).optional()
        ),
        used: tolerantPinnedOptional(z.nativeEnum(ReasoningEffort).optional()),
      })
      .optional()
  ).describe(
    'On a reasoning_effort_disabled notice: the model, the selected reasoning level the organization disabled, and the level that ran instead. Absent on notices written before the field existed.'
  ),
  hookRowId: z
    .string()
    .optional()
    .describe(
      "On a notice that repeats a hook's error: the id of the hook row that already shows the error. A client that draws that hook row can leave the notice out."
    ),
  endedEarly: z
    .literal(true)
    .optional()
    .describe(
      'Marks an assistant message that ended early. When the session is loaded, a model-owned call of it that has no result is not run or resumed, unless a pending marker reserves that call or a message without the mark also makes it.'
    )
    .catch(undefined),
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
  hookStartTime: z
    .number()
    .optional()
    .describe('Unix timestamp, in milliseconds, when the hook started.'),
  hookEndTime: z
    .number()
    .optional()
    .describe('Unix timestamp, in milliseconds, when the hook finished.'),
  isParallelExecution: z.boolean().optional(),
  parallelGroupId: z.string().optional(),
});

/**
 * The marker for a harness notice of this visibility: every notice the user
 * sees carries it, and one only the model sees carries none. An absent
 * visibility is `Both`.
 */
export function systemNoticeMarker(
  visibility?: MessageVisibility
): Pick<z.infer<typeof FactoryDroidMessageSchema>, 'systemNotice'> {
  return visibility === MessageVisibility.LLMOnly ? {} : { systemNotice: true };
}

/**
 * Whether a row is a harness notice. Only `true` marks one: a session file is
 * also read as parsed JSON with no schema, where the value can be anything.
 */
export function isSystemNotice(row: { systemNotice?: unknown }): boolean {
  return row.systemNotice === true;
}

type FactoryDroidMessageFields = z.infer<typeof FactoryDroidMessageSchema>;

/**
 * The rename notice a user message carries, which clients draw as its own row
 * in place of the fallback text. A peer agent's message keeps its own row.
 */
export function getSessionRename(
  message: Pick<FactoryDroidMessageFields, 'role' | 'sender' | 'sessionRename'>
): FactoryDroidMessageFields['sessionRename'] {
  return message.role === MessageRole.User && !message.sender
    ? message.sessionRename
    : undefined;
}

// FactoryDroidMessageWithCaching schema
export const FactoryDroidMessageWithCachingSchema =
  FactoryDroidMessageSchema.extend({
    content: z.array(ContentBlockSchema.and(CacheLabelSchema)),
  });
