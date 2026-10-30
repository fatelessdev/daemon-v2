import { z } from 'zod';

import { ScriptFailureSchema } from '@factory/common/session';
import { MessageAuthorSchema } from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  ScriptRunResultSchema,
  ScriptRunResultValueSchema,
} from '@factory/droid-sdk-core/protocol/tools';

import { ScriptRunStatus } from '@/repl/protocol/enums';

const replTextOutputContentSchema = z.object({
  type: z.literal('text'),
  text: z.string(),
});

const replImageSourceSchema = z.object({
  type: z.literal('base64'),
  mediaType: z.enum(['image/jpeg', 'image/png']),
  data: z.string().min(1),
});

const replImageOutputContentSchema = z.object({
  type: z.literal('image'),
  source: replImageSourceSchema,
  generated: z.boolean().optional(),
});

export const replOutputContentSchema = z.discriminatedUnion('type', [
  replTextOutputContentSchema.strict(),
  replImageOutputContentSchema
    .extend({ source: replImageSourceSchema.strict() })
    .strict(),
]);

const replOutputDeliveryShape = {
  kind: z.literal('notification'),
  eventId: z.string().min(1),
};

const replOutputDeliverySchema = z.object(replOutputDeliveryShape).strict();

/**
 * Set only by the host on the closing or status line it writes, so that line
 * is told apart from program text exactly. `details` is what the closing line
 * counted, from which the status line is rebuilt once the run turns terminal.
 */
const replStatusLineMarkerShape = { details: z.string().optional() };

export const replOutputEntrySchema = z.discriminatedUnion('type', [
  replTextOutputContentSchema
    .extend({
      textCallId: z.string().min(1).optional(),
      delivery: replOutputDeliverySchema.optional(),
      statusLine: z.object(replStatusLineMarkerShape).strict().optional(),
    })
    .strict(),
  replImageOutputContentSchema
    .extend({ source: replImageSourceSchema.strict() })
    .strict(),
]);

const persistedReplFlushOutputDeliverySchema = z.object({
  kind: z.literal('flush'),
  eventId: z.string().min(1),
});

// Builds that had flush_output() persisted its output with a flush delivery.
// It is read as plain pending output, which arrives with the run's next
// result or completion message.
const persistedReplOutputEntrySchema = z
  .discriminatedUnion('type', [
    replTextOutputContentSchema.extend({
      textCallId: z.string().min(1).optional(),
      delivery: z
        .union([
          z.object(replOutputDeliveryShape),
          persistedReplFlushOutputDeliverySchema,
        ])
        .optional(),
      statusLine: z.object(replStatusLineMarkerShape).optional(),
    }),
    replImageOutputContentSchema.extend({
      delivery: persistedReplFlushOutputDeliverySchema.optional(),
    }),
  ])
  .transform((entry): z.infer<typeof replOutputEntrySchema> => {
    if (entry.type === 'image') {
      const { delivery: _flush, ...image } = entry;
      return image;
    }
    const { delivery, ...text } = entry;
    return delivery?.kind === 'notification' ? { ...text, delivery } : text;
  });

export const replToolBindingSchema = z
  .object({
    path: z.array(z.string().min(1)).min(1),
    toolName: z.string().min(1),
  })
  .strict();

/** 1-based position in the evaluated (transpiled) program, as V8 reports it. */
export const replScriptPositionSchema = z
  .object({
    line: z.number().int().positive(),
    column: z.number().int().positive(),
  })
  .strict();

/**
 * A failure the program let escape, attributed to what raised the escaping
 * value, or one the native runtime raised itself.
 */
export const replSerializedErrorSchema = z.discriminatedUnion('origin', [
  z
    .object({
      origin: z.literal('program'),
      message: z.string(),
      /** Present when the failure was thrown from the program's own frames. */
      position: replScriptPositionSchema.optional(),
      /** Present when the escaping value is that nested call's own rejection. */
      toolUseId: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      /** The escaping value is the output budget's own refusal. */
      origin: z.literal('output_limit'),
      message: z.string(),
      position: replScriptPositionSchema.optional(),
    })
    .strict(),
  z
    .object({
      origin: z.literal('runtime'),
      message: z.string(),
    })
    .strict(),
]);

/** Parent-to-worker contract; native parsing is checked against shared fixtures. */
export const replWorkerInboundFrameSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('evaluate'),
      code: z.string(),
      bindings: z.array(replToolBindingSchema),
      // Keep the validated object itself: Zod records discard an own __proto__ key.
      inputs: z
        .custom<Readonly<Record<string, string>>>(
          (value) =>
            typeof value === 'object' &&
            value !== null &&
            !Array.isArray(value) &&
            Object.entries(value).every(
              ([key, item]) => key.length > 0 && typeof item === 'string'
            )
        )
        .optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('tool_result'),
      toolUseId: z.string().min(1),
      isError: z.boolean(),
      // Omitted content reaches the guest as undefined, not JSON null.
      content: z.unknown(),
    })
    .strict(),
]);

/** Validated worker-to-parent frames. */
export const replWorkerOutboundFrameSchema = z.union([
  z
    .object({
      type: z.literal('ready'),
      protocolVersion: z.literal(1),
    })
    .strict(),
  z
    .object({
      type: z.literal('evaluation_started'),
    })
    .strict(),
  z
    .object({
      type: z.literal('tool_call'),
      toolUseId: z.string().min(1),
      toolName: z.string().min(1),
      input: z.record(z.unknown()),
    })
    .strict(),
  z.union([
    z
      .object({
        type: z.literal('content'),
        content: replTextOutputContentSchema.strict(),
        // One text() invocation may span multiple transport frames. This ID
        // is kept outside model-facing content and shared by every frame.
        textCallId: z.string().min(1),
        // Set on every frame of a text() except its last.
        more: z.literal(true).optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal('content'),
        content: replImageOutputContentSchema
          .extend({ source: replImageSourceSchema.strict() })
          .strict(),
      })
      .strict(),
  ]),
  z
    .object({
      type: z.literal('notify'),
      eventId: z.string().min(1),
      message: z.string().min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal('exit'),
    })
    .strict(),
  z
    .object({
      type: z.literal('result'),
      output: ScriptRunResultValueSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('error'),
      error: replSerializedErrorSchema,
    })
    .strict(),
]);

// Disk formats intentionally strip unknown fields. Persisted additions must be
// optional or defaulted so binaries can read records written by other releases.
const replRunStateBaseSchema = z.object({
  runId: z.string().min(1),
  parentSessionId: z.string().min(1),
  toolUseId: z.string().min(1),
  transcriptPath: z.string().min(1),
  evaluationStartedAt: z.number().int().nonnegative().optional(),
  // When the run became terminal; its status line reports the elapsed time
  // from this.
  endedAt: z.number().optional(),
  // The program's item cap is enforced at admission, and the host adds its
  // own entries past it; a reader accepts whatever another release wrote
  // (docs/api-compatibility.md).
  output: z.array(persistedReplOutputEntrySchema).optional(),
  outputDeliveredThrough: z.number().int().nonnegative().optional(),
  // Set when this run's terminal result was folded into one coalesced
  // session-load summary turn; that turn's id then owns publication proof.
  terminalDeliveryBatchId: z.string().min(1).optional(),
  outputReservation: z
    .object({
      outerToolUseId: z.string().min(1),
      from: z.number().int().nonnegative().optional(),
      through: z.number().int().positive(),
      kind: z
        .enum(['outer-tool-result', 'terminal-turn', 'queued-turn'])
        .optional(),
      labeled: z.boolean().optional(),
    })
    .optional(),
  // The LLM-only interrupt notice that reported this run's cancellation. It
  // proves terminal publication for a run the model had already released as
  // running, so recovery never wakes the agent for a user-initiated stop.
  interruptNoticeMessageId: z.string().min(1).optional(),
  // Set on a terminal run whose fence could not durably write an interrupted
  // result for every unresolved nested call; session recovery owes them.
  transcriptRepairPending: z.literal(true).optional(),
  // Who answered the permission prompt of each call the repair owes, keyed
  // by tool use id, so the repaired results keep their attribution. A
  // malformed map drops only attribution.
  transcriptRepairRespondedBy: z
    .record(z.string(), MessageAuthorSchema)
    .optional()
    .catch(undefined),
  // Set when a terminal notice pointed the model at WaitForScript instead of
  // inlining the result; the run owes that observation before release.
  resultOwed: z.literal(true).optional(),
});

const replRunResultKeys = new Set([
  'status',
  'result',
  'resultPath',
  'error',
  'interruptedCalls',
  'backgroundTasks',
]);

// Internal cancellation fences. They are persisted before side effects so a
// recovering process can continue Escape and explicit-kill policies without
// guessing from a stale `running` record.
const cancellingRunStateSchema = z
  .object({
    status: z.enum([ScriptRunStatus.Interrupting, ScriptRunStatus.Killing]),
  })
  // The result-side preprocessor also retains public Script result keys.
  // Cancellation fences intentionally discard those stale payloads while the
  // intersected base schema retains the run identity.
  .strip();

// The failure classification is durable state beside the public result, which
// stays the strict SDK shape; only a failed run records one, and records
// written before the classification existed carry none.
const persistedReplRunResultSchema = z
  .preprocess(
    (value) => {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return value;
      }
      const persisted = Object.fromEntries(
        Object.entries(value).filter(([key]) => replRunResultKeys.has(key))
      );
      return {
        result: { ...persisted, toolCallId: Reflect.get(value, 'toolUseId') },
        failure: Reflect.get(value, 'failure'),
      };
    },
    z.object({
      result: z.union([ScriptRunResultSchema, cancellingRunStateSchema]),
      failure: ScriptFailureSchema.optional(),
    })
  )
  .refine(
    ({ result, failure }) =>
      failure === undefined || result.status === 'failed',
    'Only a failed Script run records a failure'
  )
  .transform(({ result, failure }) => {
    if (!('toolCallId' in result)) return result;
    const { toolCallId: _toolCallId, ...persistedResult } = result;
    return persistedResult.status === 'failed'
      ? { ...persistedResult, ...(failure ? { failure } : {}) }
      : persistedResult;
  });

/** Validated durable lifecycle state for one logical REPL run. */
export const replRunStateSchema = z.intersection(
  replRunStateBaseSchema,
  persistedReplRunResultSchema
);
