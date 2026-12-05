import z from 'zod';

import { SessionOrigin } from '../session/sources/enums';
import {
  DIRECT_DAEMON_REQUEST_SURFACE,
  JSONRPC_VERSION,
  LEGACY_FACTORY_API_VERSION,
} from './constants';
import {
  ClientType,
  CredentialRefusalReason,
  DaemonAuthenticateFailureReason,
  DroidInteractionMode,
  ExecOutputFormat,
  ExecInputFormat,
  JsonRpcErrorCode,
  JsonRpcInternalErrorReason,
  JsonRpcMessageType,
  ToolExecutionMode,
} from './enums';
import { wireRole } from './wire-role';

import type { SandboxEnvironmentTargetAliases } from './types';

/** Compare config manifest and binding paths without changing the spelling stored on disk. */
export function configPathKey(path: string): string {
  return path.normalize('NFC').toUpperCase().toLowerCase();
}

/** Both spellings of the session startup-load gate that a sender may still use. */
interface StartupLoadAliases {
  blockOnStartupLoad?: boolean;
  blockOnMcpLoad?: boolean;
}

/**
 * Normalize the deprecated blockOnMcpLoad input at session-creation boundaries;
 * downstream code uses only blockOnStartupLoad.
 *
 * Precedence: `blockOnStartupLoad` wins whenever it is set, so an explicit
 * `false` overrides a legacy `blockOnMcpLoad: true`. `blockOnMcpLoad` is read
 * only when `blockOnStartupLoad` is absent. When neither is set, the result
 * leaves `blockOnStartupLoad` unset rather than defaulting it.
 */
export function normalizeStartupLoadOptions<T extends StartupLoadAliases>({
  blockOnMcpLoad,
  ...params
}: T): Omit<T, 'blockOnMcpLoad'> {
  const blockOnStartupLoad = params.blockOnStartupLoad ?? blockOnMcpLoad;
  return blockOnStartupLoad === undefined
    ? params
    : { ...params, blockOnStartupLoad };
}

/**
 * LEGACY_STARTUP_LOAD_WIRE(SBX-1785): daemons and CLIs built before the rename
 * read only blockOnMcpLoad and strip blockOnStartupLoad. Mirror the canonical
 * value before serialization until the supported peer floor reads the new key.
 * Conflicting inputs resolve as in {@link normalizeStartupLoadOptions}; both
 * wire keys then carry that one value.
 */
export function encodeLegacyStartupLoadOptions<T extends StartupLoadAliases>(
  input: T
) {
  const params = normalizeStartupLoadOptions(input);
  return params.blockOnStartupLoad === undefined
    ? params
    : { ...params, blockOnMcpLoad: params.blockOnStartupLoad };
}

/**
 * LEGACY_TEMPLATE_WIRE(SBX-1533): compatibility removal is blocked pending
 * verified backend/Prem releases supporting canonical reads and every affected
 * write contract, canonical daemon read outputs, an established supported-peer
 * fleet floor with adoption evidence, and approved SDK deprecation/consumer
 * migration policy. Actual backend release and daemon fleet floors are unknown.
 * Historical source protocol 1.267 and an unreleased 1.268 candidate establish
 * neither a released capability nor a minimum supported version.
 * Keep shipped wire aliases/schemas and storage identities per compatibility
 * policy; a version bump does not authorize their removal or incompatible rename.
 */

function isForwardCompatibleEnumIssue(issue: z.ZodIssue): boolean {
  if (
    issue.code === 'invalid_enum_value' ||
    issue.code === 'invalid_union_discriminator'
  ) {
    return true;
  }

  return (
    issue.code === 'invalid_union' &&
    issue.unionErrors.length > 0 &&
    issue.unionErrors.every(
      (error) =>
        error.issues.length > 0 &&
        error.issues.every(isForwardCompatibleEnumIssue)
    )
  );
}

/** Distinguish unknown peer variants from malformed known fields before choosing a read fallback. */
export function isForwardCompatibleEnumFailure(error: z.ZodError): boolean {
  return (
    error.issues.length > 0 && error.issues.every(isForwardCompatibleEnumIssue)
  );
}

/**
 * Keep required protocol arrays required while dropping entries whose only
 * problems are what {@link isForwardCompatibleEnumFailure} accepts: enum values
 * unknown to this SDK version, and union discriminators that are missing or
 * unknown. Other malformed entries stay in the input, so the array fails and
 * the producer error reaches the caller's invalid-response handling unless an
 * enclosing fallback such as {@link tolerantPinnedOptional} reads the array as
 * absent.
 */
export function filterInvalidArrayEntries<T extends z.ZodTypeAny>(
  itemSchema: T,
  minLength?: number
) {
  const arraySchema =
    minLength === undefined
      ? z.array(itemSchema)
      : z.array(itemSchema).min(minLength);

  return z.preprocess(
    (value) =>
      Array.isArray(value)
        ? value.filter((entry) => {
            const parsed = itemSchema.safeParse(entry);
            return (
              parsed.success || !isForwardCompatibleEnumFailure(parsed.error)
            );
          })
        : value,
    arraySchema
  );
}

class ReadableListSchema<Item extends z.ZodTypeAny> extends z.ZodArray<Item> {
  override _parse(input: z.ParseInput): z.ParseReturnType<z.output<Item>[]> {
    if (!Array.isArray(input.data)) return super._parse(input);
    const items: z.output<Item>[] = [];
    for (const value of input.data) {
      const parsed = this.element.safeParse(value);
      if (parsed.success) items.push(parsed.data);
    }
    return z.OK(items);
  }
}

/**
 * A response list that keeps every item it can read and skips the rest, so
 * one item from a newer server never fails the whole response. Unlike
 * {@link filterInvalidArrayEntries}, it skips malformed items too, not just
 * ones with unknown enum values. It is a `ZodArray` of the item, so the
 * generated protocol and OpenAPI schemas project the item type, and each item
 * is parsed once, so nested readable lists do not parse a leaf once per
 * enclosing list.
 */
export function readableListSchema<Item extends z.ZodTypeAny>(
  item: Item
): z.ZodArray<Item> {
  return new ReadableListSchema({
    type: item,
    minLength: null,
    maxLength: null,
    exactLength: null,
    typeName: z.ZodFirstPartyTypeKind.ZodArray,
  });
}

/**
 * An optional field that reads an invalid value as absent instead of
 * rejecting the whole payload; `schema` must accept `undefined`. ZodCatch is
 * not supported by the OpenAPI generator, so a preprocess fallback keeps the
 * schema's projection.
 */
export function tolerantPinnedOptional<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess(
    (value) => (schema.safeParse(value).success ? value : undefined),
    schema
  );
}

/**
 * What a reader of a `kind`-tagged union answers for a payload it cannot
 * interpret: a kind a newer writer added, or a known kind in a shape this
 * reader does not read. `reportedKind` is the kind the writer sent, when it
 * sent one, so the reader can name it.
 */
export const UnknownKindVariantSchema = z.object({
  kind: z.literal('unknown'),
  reportedKind: z.string().optional(),
});

const ReportedKindSchema = z.object({ kind: z.string() });

/** The `UnknownKindVariantSchema` value for a payload the reader could not interpret. */
export function unknownKindVariant(
  input: unknown
): z.infer<typeof UnknownKindVariantSchema> {
  const reported = ReportedKindSchema.safeParse(input);
  return {
    kind: 'unknown',
    ...(reported.success ? { reportedKind: reported.data.kind } : {}),
  };
}

/**
 * A read schema for a tagged union that may gain variants: a payload the
 * `known` variants parse reads as is; any other reads as the `unknown`
 * variant `toUnknown` builds from it, instead of failing the whole parse
 * (docs/api-compatibility.md). A preprocess rather than `.catch()`, which
 * the OpenAPI generator does not support, and so that the unknown variant
 * is part of the schema's own type.
 */
export function withUnknownVariant<
  Known extends z.ZodTypeAny,
  Unknown extends z.ZodTypeAny,
>(
  known: Known,
  unknown: Unknown,
  toUnknown: (input: unknown) => z.input<Unknown>
) {
  return z.preprocess(
    (value) => (known.safeParse(value).success ? value : toUnknown(value)),
    z.union([known, unknown])
  );
}

/**
 * The `major.minor.patch` components of a protocol version, or `undefined`
 * when it is not three runs of digits.
 */
export function readProtocolVersion(value: string): number[] | undefined {
  return /^\d+\.\d+\.\d+$/.test(value)
    ? value.split('.').map(Number)
    : undefined;
}

/**
 * Whether a peer's `major.minor.patch` protocol version is at least
 * `minimum`. A version is three runs of digits: an absent or unreadable
 * version is not at least any minimum, and none is at least an unreadable one.
 */
export function isProtocolVersionAtLeast(
  version: string | undefined,
  minimum: string
): boolean {
  const have = version === undefined ? undefined : readProtocolVersion(version);
  const need = readProtocolVersion(minimum);
  if (!have || !need) return false;
  for (let index = 0; index < need.length; index += 1) {
    const part = have[index] ?? 0;
    const required = need[index] ?? 0;
    if (part !== required) return part > required;
  }
  return true;
}

const JsonRpcMessageTypeSchema = z.nativeEnum(JsonRpcMessageType);

export const DroidInteractionModeSchema = z.nativeEnum(DroidInteractionMode);

export const BugReportSourceSchema = z.object({
  surface: z.enum(['desktop', 'web', 'cli']),
  runtime: z
    .enum(['local', 'byom', 'droid-computer', 'cloud-workspace'])
    .optional(),
  version: z.string().max(100).optional(),
  cliVersion: z.string().max(100).optional(),
  platform: z.string().max(32).optional(),
  arch: z.string().max(32).optional(),
  osVersion: z.string().max(100).optional(),
});

export const ToolExecutionModeSchema = z.nativeEnum(ToolExecutionMode);

export const SdkClientMetadataSchema = z.object({
  language: z.enum(['typescript', 'python']),
  version: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9.+-]+$/),
  /**
   * The lowest protocol version a worker must report to serve this caller's
   * requests. Unbounded: a value this reader rejected would fail the whole
   * attribution and leave the caller without a floor.
   */
  minimumProtocolVersion: z.string().optional(),
});

type SdkClientMetadata = z.infer<typeof SdkClientMetadataSchema>;

export function formatSdkClientMetadata(metadata: SdkClientMetadata): string {
  return `${metadata.language}/${metadata.version}`;
}

export function parseSdkClientMetadata(
  value: string
): SdkClientMetadata | undefined {
  const separatorIndex = value.indexOf('/');
  if (separatorIndex <= 0) {
    return undefined;
  }
  const parsed = SdkClientMetadataSchema.safeParse({
    language: value.slice(0, separatorIndex),
    version: value.slice(separatorIndex + 1),
  });
  return parsed.success ? parsed.data : undefined;
}

export const ExecOutputFormatSchema = z.nativeEnum(ExecOutputFormat);
export const ExecInputFormatSchema = z.nativeEnum(ExecInputFormat);

/** Current request initiation, deliberately independent of session birth origin. */
export const RequestSurfaceSchema = z.union([
  z.nativeEnum(SessionOrigin),
  z.literal(DIRECT_DAEMON_REQUEST_SURFACE),
  // Read the pre-canonical spelling, but never write it back as new attribution.
  z
    .literal('daemon.direct')
    .transform(
      (): typeof DIRECT_DAEMON_REQUEST_SURFACE => DIRECT_DAEMON_REQUEST_SURFACE
    ),
]);

const clientRequestAttributionOptions = [
  z.object({
    client: z.literal(ClientType.SDK),
    sdk: SdkClientMetadataSchema,
    requestSurface: RequestSurfaceSchema.optional().catch(undefined),
    execOutputFormat: ExecOutputFormatSchema.optional().catch(undefined),
    execInputFormat: ExecInputFormatSchema.optional().catch(undefined),
  }),
  z.object({
    client: z.enum([
      ClientType.WebDesktop,
      ClientType.WebApp,
      ClientType.WebWorkspace,
      ClientType.Daemon,
      ClientType.CLI,
      ClientType.Backend,
    ]),
    requestSurface: RequestSurfaceSchema.optional().catch(undefined),
    execOutputFormat: ExecOutputFormatSchema.optional().catch(undefined),
    execInputFormat: ExecInputFormatSchema.optional().catch(undefined),
  }),
  // Its own option so the enum above stays unchanged for the wire-schema check.
  // Older readers that reject `ios` drop it via `.optional().catch(undefined)`.
  z.object({
    client: z.literal(ClientType.Ios),
    requestSurface: RequestSurfaceSchema.optional().catch(undefined),
    execOutputFormat: ExecOutputFormatSchema.optional().catch(undefined),
    execInputFormat: ExecInputFormatSchema.optional().catch(undefined),
  }),
] satisfies [
  z.ZodDiscriminatedUnionOption<'client'>,
  ...z.ZodDiscriminatedUnionOption<'client'>[],
];

// Name the complete validator so declaration emit does not expand it in every RPC.
// Derive its options from the runtime schema to retain exact input/output and .options.
export interface ClientRequestAttributionValidator extends z.ZodDiscriminatedUnion<
  'client',
  typeof clientRequestAttributionOptions
> {
  readonly options: typeof clientRequestAttributionOptions;
}

export const ClientRequestAttributionSchema: ClientRequestAttributionValidator =
  z.discriminatedUnion('client', clientRequestAttributionOptions);

/** The protocol version a worker must report to serve `caller`, when it names one. */
export function minimumProtocolVersionOf(
  caller: z.infer<ClientRequestAttributionValidator> | undefined
): string | undefined {
  return caller?.client === ClientType.SDK
    ? caller.sdk.minimumProtocolVersion
    : undefined;
}

/**
 * `caller` naming no minimum protocol version, and otherwise as it is: who a
 * request is from when no worker is too old to serve it.
 */
export function withoutMinimumProtocolVersion(
  caller: z.infer<ClientRequestAttributionValidator> | undefined
): z.infer<ClientRequestAttributionValidator> | undefined {
  if (caller?.client !== ClientType.SDK) return caller;
  const { minimumProtocolVersion: _minimum, ...sdk } = caller.sdk;
  return { ...caller, sdk };
}

/**
 * Trace context metadata for distributed tracing propagation.
 * Follows W3C Trace Context standard for cross-service trace correlation.
 * @see https://www.w3.org/TR/trace-context/
 */
export const TraceContextMetaSchema = z.object({
  /** W3C traceparent header value (e.g., "00-0af7651916cd43dd8448eb211c80319c-00f067aa0ba902b7-01") */
  traceparent: z.string().optional(),
  /** W3C tracestate header value for vendor-specific trace data */
  tracestate: z.string().optional(),
  /**
   * The caller of this unit of work. Omitted is unknown; a value this reader
   * cannot parse (a newer peer's vocabulary) reads as omitted and never fails
   * the envelope.
   */
  requestAttribution:
    ClientRequestAttributionSchema.optional().catch(undefined),
});

const JsonRpcEnvelopeFields = {
  jsonrpc: z.literal(JSONRPC_VERSION),
  // Legacy metadata only. Do not repurpose for compatibility checks.
  factoryApiVersion: z
    .literal(LEGACY_FACTORY_API_VERSION)
    .describe('DEPRECATED - use factoryProtocolVersion for versioning instead'),
  /** Optional runtime compatibility signal; tolerate absence while old peers roll forward. */
  factoryProtocolVersion: z.string().optional(),
};

export const JsonRpcEnvelopeSchema = z.object({
  ...JsonRpcEnvelopeFields,
  /** Optional metadata for trace context propagation (MCP-style). */
  _meta: TraceContextMetaSchema.optional(),
});

const JsonRpcResponseEnvelopeSchema = z.object({
  ...JsonRpcEnvelopeFields,
  /** Response metadata is tolerant of fields introduced by newer peers. */
  _meta: TraceContextMetaSchema.optional().catch(undefined),
});

export const JsonRpcProtocolVersionMismatchErrorDataSchema = z.object({
  localFactoryProtocolVersion: z.string(),
  peerFactoryProtocolVersion: z.string(),
  messageType: JsonRpcMessageTypeSchema.optional(),
  method: z.string().optional(),
  requestId: z.string().nullable().optional(),
});

/**
 * `error.data` on the `INVALID_REQUEST` that refuses a caller whose worker
 * reports a protocol below the caller's minimum, or none.
 */
export const PeerProtocolTooOldErrorDataSchema = wireRole(
  z.object({
    minimumFactoryProtocolVersion: z.string(),
    peerFactoryProtocolVersion: z.string().optional(),
    /** The executable the worker was spawned from, as that spawn resolved it. */
    droidPath: z.string().optional(),
  }),
  'read'
);

/** `error.data` on a failed `daemon.authenticate` response. */
export const DaemonAuthenticateErrorDataSchema = z.object({
  protocolVersionMismatch:
    JsonRpcProtocolVersionMismatchErrorDataSchema.optional(),
  /** Absent when the rejection is a plain credential failure. */
  reason: z
    .nativeEnum(DaemonAuthenticateFailureReason)
    .optional()
    .catch(undefined),
});

/** `error.data` on an `INTERNAL_ERROR` response whose cause was classified. */
export const InternalErrorDataSchema = z.object({
  reason: z.nativeEnum(JsonRpcInternalErrorReason),
});

/**
 * `error.data` on the `AUTHENTICATION_ERROR` of a droid process that refused
 * its startup credential. A reason this reader does not know reads as none.
 */
export const CredentialRefusalErrorDataSchema = wireRole(
  z.object({
    reason: z.nativeEnum(CredentialRefusalReason).optional().catch(undefined),
  }),
  'read'
);

export const JsonRpcErrorSchema = z.object({
  code: z.nativeEnum(JsonRpcErrorCode),
  message: z.string(),
  data: z.unknown().optional(),
});

export const BaseRequestSchema = z.object({
  type: z.literal('request'),
  id: z.string(),
  method: z.string(),
  params: z.unknown().optional(),
});

const BaseResponseGenericSchema = z.object({
  type: z.literal('response'),
  id: z.string().nullable(),
  result: z.unknown().optional(),
  error: JsonRpcErrorSchema.optional().catch(undefined),
});

// id and result are required; a response carrying an error is a failure even if it also has a result
export const BaseResponseSuccessSchema = BaseResponseGenericSchema.extend({
  id: z.string(),
  result: z.unknown(),
  error: z.never().optional(),
});
// error is required
export const BaseResponseFailureSchema = BaseResponseGenericSchema.extend({
  error: JsonRpcErrorSchema,
});

export const BaseNotificationSchema = z.object({
  type: z.literal('notification'),
  method: z.string(),
  params: z.unknown().optional(),
});

export const JsonRpcBaseRequestSchema = JsonRpcEnvelopeSchema.extend(
  BaseRequestSchema.shape
);
export const JsonRpcBaseResponseSuccessSchema =
  JsonRpcResponseEnvelopeSchema.extend(BaseResponseSuccessSchema.shape);
export const JsonRpcBaseResponseFailureSchema =
  JsonRpcResponseEnvelopeSchema.extend(BaseResponseFailureSchema.shape);
/**
 * Envelope-backed response with optional result and error. Boundary codecs can
 * extend or omit its error field for numeric application codes or normalization;
 * use the success/failure schemas when a complete response is required.
 */
export const JsonRpcBaseResponseGenericSchema =
  JsonRpcResponseEnvelopeSchema.extend(BaseResponseGenericSchema.shape);

export const JsonRpcBaseResponseSchema = z.union([
  JsonRpcBaseResponseFailureSchema,
  JsonRpcBaseResponseSuccessSchema,
]);

export const JsonRpcBaseNotificationSchema =
  JsonRpcResponseEnvelopeSchema.extend(BaseNotificationSchema.shape);

/**
 * Generic acknowledgement payload for command-style RPCs.
 */
export const CommandAckSchema = z.object({
  accepted: z.literal(true),
});

// Discriminated union for initial message type routing
// After parsing, use JsonRpcBaseResponseSchema for strict success/failure typing
export const JsonRpcMessageSchema = z.discriminatedUnion('type', [
  JsonRpcBaseRequestSchema,
  JsonRpcBaseResponseGenericSchema,
  JsonRpcBaseNotificationSchema,
]);

const postgresTextEncoder = new TextEncoder();

/**
 * PostgreSQL `text` and `jsonb` reject U+0000 and unpaired UTF-16 surrogates, so
 * every write path that can reach either column must reject them first.
 *
 * Request and write paths only. Never use this on a response or a persisted
 * read schema, where a record written before the rule must still parse.
 *
 * This is the only copy of the predicate. Callers that add their own policy
 * delegate with `.refine(isPostgresText, { message })` rather than re-declaring
 * it. Do not compose with `.pipe(PostgresTextSchema)`: piping two string
 * schemas emits `allOf` in the generated OpenAPI spec.
 *
 * The UTF-8 round trip stands in for `String.prototype.isWellFormed`, which
 * this package cannot use while it supports Node 18: an unpaired surrogate
 * encodes as U+FFFD and so does not survive it. `ignoreBOM` keeps a leading
 * U+FEFF from being stripped and rejected.
 */
export function isPostgresText(value: string): boolean {
  return (
    !value.includes('\0') &&
    new TextDecoder('utf-8', { ignoreBOM: true }).decode(
      postgresTextEncoder.encode(value)
    ) === value
  );
}

/** A string that satisfies {@link isPostgresText}. */
export const PostgresTextSchema = z.string().refine(isPostgresText, {
  message: 'String cannot be stored by PostgreSQL',
});

/** Resolve canonical selectors and retained aliases without changing unrelated fields. */
export function normalizeSandboxEnvironmentTarget<
  T extends SandboxEnvironmentTargetAliases,
>(input: T) {
  const {
    environmentId,
    environmentName,
    executionTemplateId,
    executionTemplateName,
    ...rest
  } = input;
  const issues: z.ZodIssue[] = [];
  const resolve = (
    canonical: string | undefined,
    legacy: string | undefined,
    field: 'environmentId' | 'environmentName'
  ): string | undefined => {
    if (
      canonical !== undefined &&
      legacy !== undefined &&
      canonical.trim() !== legacy.trim()
    ) {
      issues.push({
        code: z.ZodIssueCode.custom,
        path: [field],
        message: `${field} conflicts with ${field === 'environmentId' ? 'executionTemplateId' : 'executionTemplateName'}.`,
      });
    }
    return (canonical ?? legacy)?.trim();
  };
  const id = resolve(environmentId, executionTemplateId, 'environmentId');
  const name = resolve(
    environmentName,
    executionTemplateName,
    'environmentName'
  );
  if (issues.length > 0) throw new z.ZodError(issues);
  return {
    ...rest,
    ...(id !== undefined ? { environmentId: id } : {}),
    ...(name !== undefined ? { environmentName: name } : {}),
  };
}

/**
 * LEGACY_TEMPLATE_WIRE(SBX-1533): encode canonical selectors before serialization
 * to older peers that strip new fields; retain until the module's gates are met.
 */
export function encodeLegacySandboxEnvironmentTarget<
  T extends SandboxEnvironmentTargetAliases,
>(input: T) {
  const { environmentId, environmentName, ...rest } =
    normalizeSandboxEnvironmentTarget(input);
  return {
    ...rest,
    ...(environmentId !== undefined
      ? { executionTemplateId: environmentId }
      : {}),
    ...(environmentName !== undefined
      ? { executionTemplateName: environmentName }
      : {}),
  };
}

/** Validate aliases and expose canonical selectors to request policy checks. */
export function validateSandboxEnvironmentTargetAliases<
  T extends SandboxEnvironmentTargetAliases,
>(
  input: T,
  context: z.RefinementCtx
): ReturnType<typeof normalizeSandboxEnvironmentTarget<T>> | undefined {
  try {
    return normalizeSandboxEnvironmentTarget(input);
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    for (const issue of error.issues) context.addIssue(issue);
  }
}
