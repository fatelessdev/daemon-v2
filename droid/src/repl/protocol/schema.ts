import { z } from 'zod';

import {
  ScriptFailureCategory,
  ScriptFailureSchema,
} from '@factory/common/session';
import { MessageAuthorSchema } from '@factory/droid-sdk-core/protocol/sessionV2';
import { ScriptRunResultSchema } from '@factory/droid-sdk-core/protocol/tools';

import { ScriptOracleStatus, ScriptRunStatus } from '@/repl/protocol/enums';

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
    path: z.array(z.string().min(1)).min(1).readonly(),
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

const positiveInt = z.number().int().positive();

/**
 * Every budget the worker enforces for one evaluation, and the slot size it
 * encodes text() by. `heldBytes` bounds what every Script in the host process
 * holds together, not one evaluation: each result carries the host's figure
 * for the other workers, and the worker admits against the sum.
 */
const replEvaluateLimitsSchema = z
  .object({
    heldBytes: positiveInt,
    inputBytes: positiveInt,
    outstandingCalls: positiveInt,
    outputBytes: positiveInt,
    outputItems: positiveInt,
    heapBytes: positiveInt,
    slotBytes: positiveInt,
  })
  .strict();

/**
 * What text() received, as the worker sends it: a string or a structure,
 * encoded like a tool result (its large strings as slots, installed here),
 * so an echoed result arrives as the slots it was.
 */
const replWorkerTextContentSchema = z
  .object({
    type: z.literal('text'),
    value: z.unknown(),
    // How the host renders the value when not as the JSON of its structure:
    // a lone Execute result passed to text() crosses as the structure it
    // is, its output as its own slot, and renders as console.log would.
    render: z.literal('execute').optional(),
  })
  .strict()
  .refine((content) => 'value' in content);

/** Content a worker frame carries: a text() value, or an image. */
export const replWorkerContentSchema = z.union([
  replWorkerTextContentSchema,
  replImageOutputContentSchema
    .extend({ source: replImageSourceSchema.strict() })
    .strict(),
]);

/**
 * One string lifted out of a frame header: where it lands and how many bytes
 * follow the header. A key is a well-formed string, as the worker reads it;
 * a value under a key with a lone surrogate stays inline.
 */
const replSlotHeaderSchema = z
  .object({
    path: z.array(
      z.union([
        z.string().refine((key) => key.isWellFormed()),
        z.number().int().nonnegative(),
      ])
    ),
    bytes: z.number().int().nonnegative(),
  })
  .strict();

/**
 * Parent-to-worker frame headers, mirrored field for field by `Header` in
 * script-runtime/src/protocol.rs and checked against it by the shared
 * fixtures. Not on the hot path: the host builds these frames, it never
 * parses them.
 */
export const replWorkerInboundFrameSchema = z.union([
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
      // Exposes mission.record() to the program; the worker refuses a mission
      // that is not enabled.
      mission: z
        .object({ enabled: z.literal(true) })
        .strict()
        .optional(),
      // The code is an oracle dry run, whose prelude replaces the stack hook.
      dryRun: z.literal(true).optional(),
      limits: replEvaluateLimitsSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('tool_result'),
      toolUseId: z.string().min(1),
      isError: z.boolean(),
      // Omitted content reaches the guest as undefined, not JSON null.
      content: z.unknown(),
      slots: z.array(replSlotHeaderSchema).optional(),
      // What the host's figure gives every other live worker in its process
      // when this result was sent; admission adds it to the worker's own.
      heldElsewhere: z.number().int().nonnegative(),
    })
    .strict()
    // Slots land in the content; with none to land in, there is nothing valid to install.
    .refine((frame) => !frame.slots?.length || 'content' in frame),
]);

/** One nested call the oracle observed in its dry run. */
const scriptOracleCallSchema = z.object({
  /** Offset of the `tools` read in the program text; absent for a call made through an alias of the root. */
  site: z.number().int().nonnegative().optional(),
  path: z.array(z.string()),
  /**
   * Plain JSON. A string field that carries taint keeps its literal parts
   * around the tainted stretches as `{ $gaps: [...] }`; a field tainted
   * through and through is `{ $gap: true }`. Exact iff `taint` is empty.
   */
  input: z.record(z.unknown()),
  /** Key paths whose value carries taint; empty means the input is exactly what the real run sends. */
  taint: z.array(z.object({ path: z.string() })),
  /**
   * A real run may not make the call: it sits under a branch, loop, or
   * callback decided on a tainted value, or follows an exit a tainted test may
   * have taken or an operation that may have thrown in a real run (one over a
   * tainted value, or a call the transport may refuse).
   */
  conditional: z.boolean(),
  /** The run had read something that may differ between real runs (a result, the clock, randomness, a pending input, a timer's firing, a settlement order) before it made the call. */
  observed: z.literal(true).optional(),
  /**
   * How many earlier calls had settled when the run made the call. Calls
   * settle in issue order, so these are the first that many.
   */
  settled: z.number().int().positive().optional(),
});

/** One record the dry run's prelude flushes through the worker's oracle op (see worker/dryRunPrelude.js). */
export const scriptOracleFrameSchema = z.object({
  status: z.nativeEnum(ScriptOracleStatus),
  calls: z.array(scriptOracleCallSchema),
  /** The run decided a branch, loop, or callback on a tainted value. */
  undecided: z.literal(true).optional(),
  /**
   * A read of a `tools` path the bindings lack, made where every real run
   * makes it before reading anything that may differ between real runs,
   * that ended the program uncaught. `path` ends at the first missing
   * segment; `callee` is the whole static `tools.<path>` of the call the
   * read is the root of, when the program wrote one.
   */
  unbound: z
    .object({
      site: z.number().int().nonnegative(),
      path: z.array(z.string()),
      callee: z.array(z.string()).optional(),
      /** How many calls had settled when it made the read. */
      settled: z.number().int().positive().optional(),
    })
    .optional(),
});

/** Validated worker-to-parent frames, slots installed. */
export const replWorkerOutboundFrameSchema = z
  .discriminatedUnion('type', [
    z
      .object({
        type: z.literal('ready'),
        // Any version parses, so the client can name the one it refuses.
        protocolVersion: z.number().int().nonnegative(),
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
        /**
         * Offset of the `tools` read in the program that made the call.
         * Absent when the program reached the binding another way.
         * Attribution only: it groups rows and never authorizes a call.
         */
        site: z.number().int().nonnegative().optional(),
        // Tool replies the guest had received when it issued this call.
        seen: z.number().int().nonnegative(),
      })
      .strict(),
    z
      .object({
        type: z.literal('content'),
        content: replWorkerContentSchema,
        // The text() call this content came from, kept outside the
        // model-facing content; an image carries none.
        textCallId: z.string().min(1).optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal('notify'),
        eventId: z.string().min(1),
        message: z.string().min(1),
      })
      .strict(),
    z.object({
      type: z.literal('oracle'),
      record: scriptOracleFrameSchema,
    }),
    z
      .object({
        type: z.literal('exit'),
      })
      .strict(),
    // What the worker holds and has taken, sent before it waits and only on
    // change: `bytes` is the live held total, `taken` the cumulative held
    // bytes of every result taken, admitted or refused. A gauge beside a
    // counter tells a collection from an acknowledgement.
    z
      .object({
        type: z.literal('held'),
        bytes: z.number().int().nonnegative(),
        taken: z.number().int().nonnegative(),
      })
      .strict(),
    // The program called then, catch or finally on a Task it had already
    // launched in the background, sent as it happens.
    z.object({
      type: z.literal('task_claimed'),
      toolUseId: z.string().min(1),
    }),
    z
      .object({
        type: z.literal('result'),
      })
      .strict(),
    z
      .object({
        type: z.literal('error'),
        error: replSerializedErrorSchema,
      })
      .strict(),
  ])
  .refine(
    (frame) =>
      frame.type !== 'content' ||
      (frame.content.type === 'text') === (frame.textCallId !== undefined),
    'A text() frame names its call; an image frame has none'
  );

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
  // The id of the stored message that told the model of this run's
  // cancellation: the LLM-only interrupt notice, or the outer ToolResult that
  // carried its words. It proves terminal publication for a run the model had
  // already released as running, so recovery never wakes the agent for a
  // user-initiated stop.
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

/** What a state no fence produced holds of an interrupt reason: none. */
const noInterruptReason: { interruptReason?: undefined } = {};

// The failure classification and the interrupt reason are durable state beside
// the public result, which stays the strict SDK shape. Only a failed run
// records a failure, and records written before the classification existed
// carry none. Only a fence records an interrupt reason, the cause of the
// interrupt that stopped the run, so only a fenced run and the run it ends as
// hold one: cancelled, or failed for a Task cleanup the cancellation could
// not finish. There it is kept as written, so an update does not erase a
// cause another release recorded; `scriptInterruptReason` reads a cause this
// release does not know as none. Any other record that carries one loads
// without it.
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
        interruptReason: Reflect.get(value, 'interruptReason'),
      };
    },
    z.object({
      result: z.union([ScriptRunResultSchema, cancellingRunStateSchema]),
      failure: ScriptFailureSchema.optional(),
      interruptReason: z.string().min(1).optional().catch(undefined),
    })
  )
  .refine(
    ({ result, failure }) =>
      failure === undefined || result.status === 'failed',
    'Only a failed Script run records a failure'
  )
  .transform(({ result, failure, interruptReason }) => {
    const recorded: { interruptReason?: string } =
      interruptReason === undefined ? {} : { interruptReason };
    if (!('toolCallId' in result)) return { ...result, ...recorded };
    const { toolCallId: _toolCallId, ...persistedResult } = result;
    switch (persistedResult.status) {
      case 'cancelled':
        return { ...persistedResult, ...recorded };
      case 'failed':
        return {
          ...persistedResult,
          ...(failure ? { failure } : {}),
          ...(failure?.category === ScriptFailureCategory.TaskCleanup
            ? recorded
            : noInterruptReason),
        };
      default:
        return { ...persistedResult, ...noInterruptReason };
    }
  });

/** Validated durable lifecycle state for one logical REPL run. */
export const replRunStateSchema = z.intersection(
  replRunStateBaseSchema,
  persistedReplRunResultSchema
);
