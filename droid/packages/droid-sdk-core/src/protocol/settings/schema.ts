import { z } from 'zod';

import {
  ByokProviderType,
  CustomModelAuthMode,
  CustomModelBedrockAuthMethod,
  CustomModelCredentialSource,
  SandboxMode,
} from './enums';
import {
  ModelID,
  ModelProvider,
  ReasoningEffort,
  ROUTER_MODEL_IDS,
  SHIELD_MODEL_ID_VALUES,
} from '../llm';
import { McpOAuthTokenEndpointAuthMethod } from '../mcp-oauth/enums';

import type { BuiltInModelID } from '../llm';

const ReasoningEffortSchema = z.nativeEnum(ReasoningEffort);
/**
 * Validates custom-model credential transport overrides at settings boundaries.
 */
export const CustomModelAuthModeSchema = z.nativeEnum(CustomModelAuthMode);
export const CustomModelCredentialSourceSchema = z.nativeEnum(
  CustomModelCredentialSource
);

/**
 * The wire protocols each Factory-managed credential is accepted on. The
 * allowed base URL is checked by the runtime settings layer, which owns the
 * provider URL table.
 */
export const CUSTOM_MODEL_CREDENTIAL_SOURCE_PROVIDERS: Readonly<
  Record<CustomModelCredentialSource, readonly ModelProvider[]>
> = {
  [CustomModelCredentialSource.ChatGptPlan]: [ModelProvider.OPENAI],
  [CustomModelCredentialSource.OpenRouterAccount]: [
    ModelProvider.GENERIC_CHAT_COMPLETION_API,
  ],
  [CustomModelCredentialSource.ClaudePlan]: [ModelProvider.ANTHROPIC],
};

export const CustomModelBedrockAuthMethodSchema = z.nativeEnum(
  CustomModelBedrockAuthMethod
);
// `ImageModelId` and `TranscriptionModelId` values (owned by
// `@factory/common`, which depends on this package). These ids left `ModelID`,
// but stored settings may still name one where a chat model is expected and
// must keep parsing.
const LEGACY_NON_CHAT_MODEL_IDS: readonly string[] = [
  'gpt-image-2',
  'gpt-image-2.5-sunburst',
  'gpt-image-2.5-flare',
  'gemini-3-pro-image-preview',
  'gpt-transcribe',
  'gpt-4o-mini-transcribe',
];

// =============================================================================
// MCP OAuth Schema
// =============================================================================

const MCP_OAUTH_CLIENT_METADATA_DOT_SEGMENT_RE =
  /(?:^|\/)(?:\.\.|\.(?:%2e)?|%2e(?:\.|%2e)?)(?:\/|$|[?#])/i;

function isValidMcpOAuthClientMetadataUrl(url: string): boolean {
  if (MCP_OAUTH_CLIENT_METADATA_DOT_SEGMENT_RE.test(url)) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  return (
    parsed.protocol === 'https:' &&
    parsed.pathname !== '/' &&
    !parsed.username &&
    !parsed.password &&
    !parsed.search &&
    !parsed.hash
  );
}

export const McpOAuthOptionsSchema = z
  .object({
    scopes: z.array(z.string().trim().min(1)).optional(),
    resource: z.union([z.string().url(), z.literal(false)]).optional(),
    authorizationServerIssuer: z.string().url().optional(),
    clientMetadataUrl: z
      .string()
      .url()
      .refine(isValidMcpOAuthClientMetadataUrl, {
        message:
          'clientMetadataUrl must be an HTTPS URL with a non-root pathname, no credentials, query, fragment, or dot segments',
      })
      .optional(),
    clientId: z.string().trim().min(1).optional(),
    clientSecret: z
      .string()
      .min(1)
      .refine((secret) => secret.trim().length > 0, {
        message: 'clientSecret cannot be blank',
      })
      .optional(),
    callbackPort: z.number().int().min(1).max(65535).optional(),
    tokenEndpointAuthMethod: z
      .nativeEnum(McpOAuthTokenEndpointAuthMethod)
      .optional(),
  })
  .superRefine((oauth, context) => {
    if (oauth.clientMetadataUrl && (oauth.clientId || oauth.clientSecret)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'clientMetadataUrl cannot be combined with configured OAuth client credentials',
        path: ['clientMetadataUrl'],
      });
    }
    if (
      oauth.clientMetadataUrl &&
      oauth.tokenEndpointAuthMethod &&
      oauth.tokenEndpointAuthMethod !== McpOAuthTokenEndpointAuthMethod.None
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'clientMetadataUrl requires public OAuth token endpoint authentication',
        path: ['clientMetadataUrl'],
      });
    }
    if (
      (oauth.clientId || oauth.clientSecret) &&
      !oauth.authorizationServerIssuer
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'authorizationServerIssuer is required with configured OAuth client credentials',
        path: ['authorizationServerIssuer'],
      });
    }
  });

export const McpOAuthConfigSchema = z.union([
  z.literal(false),
  McpOAuthOptionsSchema,
]);

const BuiltInModelIDSchema = z.custom<BuiltInModelID>(
  (value) =>
    typeof value === 'string' &&
    Object.values(ModelID).some((modelId) => modelId === value) &&
    !ROUTER_MODEL_IDS.some((routerId) => routerId === value),
  {
    message: 'Must be a supported built-in model ID.',
  }
);

// Image models, transcription models, and Shield classifiers left `ModelID`
// and lend a custom chat model no capabilities, so a stored `baseModelId`
// naming one is dropped instead of failing the whole settings document.
const CustomModelBaseModelIdSchema = z.preprocess(
  (value) =>
    typeof value === 'string' &&
    (LEGACY_NON_CHAT_MODEL_IDS.includes(value) ||
      SHIELD_MODEL_ID_VALUES.some((modelId) => modelId === value))
      ? undefined
      : value,
  BuiltInModelIDSchema.optional()
);

// =============================================================================
// Custom Model Schema (for managed/org-provisioned models)
// =============================================================================

// `${VAR}` references that the settings parser expands per-workspace;
// centrally-distributed `bedrockBaseUrl` values only become valid URLs after
// expansion. Private copy of `ENV_VAR_REFERENCE_REGEX_SOURCE` from
// `@factory/common/settings`, which cannot be imported here because `common`
// depends on this package.
const ENV_VAR_REFERENCE_PATTERN = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/;

/**
 * Bedrock per-request metadata limits, applied identically to the
 * `X-Amzn-Bedrock-Request-Metadata` header (InvokeModel) and the
 * `requestMetadata` body field (Converse). Exceeding them fails the request
 * with an opaque 400 on every call, so `getBedrockRequestMetadataViolation`
 * reports them before the call is made.
 *
 * These are deliberately NOT enforced by the schema below. A violation can be
 * introduced by the environment rather than the config (`{ team: '${TEAM}' }`
 * is fine until a machine sets TEAM to `Platform (Eng)`), and a schema
 * failure discards the user's entire settings file. The Bedrock client
 * asserts them per-model instead, where the blast radius is one model.
 * https://docs.aws.amazon.com/bedrock/latest/userguide/cost-mgmt-request-metadata.html
 */
const BEDROCK_REQUEST_METADATA_MAX_ENTRIES = 16;
const BEDROCK_REQUEST_METADATA_MAX_LENGTH = 256;
// AWS documents the charset as `[a-zA-Z0-9\s:_@$#=/+,-.]`, but validates it
// with a Java regex where `\s` is ASCII-only. JavaScript's `\s` also matches
// U+00A0, U+2028/29, U+3000 and U+FEFF, none of which `JSON.stringify`
// escapes, so borrowing it verbatim would admit values that throw when the
// header is built and that AWS itself would reject. Spell out ASCII
// whitespace instead.
const BEDROCK_REQUEST_METADATA_PATTERN = /^[a-zA-Z0-9 \t\n\v\f\r:_@$#=/+,.-]*$/;

/**
 * `{` and `}` are outside Bedrock's charset, so an unexpanded `${VAR}` cannot
 * satisfy the pattern on its own. A reference that survives expansion means
 * the variable is unset; that is reported per-request by
 * `assertBedrockRequestMetadataUsable`, which names the missing variable,
 * rather than at load time, where it would discard the whole settings file.
 * Matches how the sibling `awsRegion` / `awsProfile` / `bedrockBaseUrl`
 * fields behave.
 */
function isBedrockRequestMetadataToken(value: string): boolean {
  return (
    BEDROCK_REQUEST_METADATA_PATTERN.test(value) ||
    ENV_VAR_REFERENCE_PATTERN.test(value)
  );
}

const BEDROCK_REQUEST_METADATA_CHARSET_MESSAGE =
  'must contain only alphanumerics, whitespace, and : _ @ $ # = / + , . - or an environment variable reference';

// Shape only; see the limits comment above for why the AWS constraints are
// asserted per-model at request time rather than rejected here. Exported so
// settings normalization checks the shape against this one definition instead
// of hand-rolling the same two type guards.
export const CustomModelBedrockRequestMetadataSchema = z.record(
  z.string(),
  z.string()
);

/**
 * Returns a human-readable reason the expanded metadata violates Bedrock's
 * constraints, or `undefined` when it is valid. Reasons name offending keys
 * but never values, which may carry user identifiers.
 *
 * Strings still holding a `${VAR}` reference are passed over: the variable is
 * unset, which `assertBedrockRequestMetadataUsable` reports per-request with
 * the variable's name. Failing here instead would take the entire settings
 * file down over one missing variable.
 */
export function getBedrockRequestMetadataViolation(
  metadata: Record<string, string>
): string | undefined {
  const entries = Object.entries(metadata);
  if (entries.length > BEDROCK_REQUEST_METADATA_MAX_ENTRIES) {
    return `has ${entries.length} entries, exceeding the Bedrock limit of ${BEDROCK_REQUEST_METADATA_MAX_ENTRIES}`;
  }
  for (const [key, value] of entries) {
    if (key.length === 0 || key.length > BEDROCK_REQUEST_METADATA_MAX_LENGTH) {
      return `key "${key}" must be 1-${BEDROCK_REQUEST_METADATA_MAX_LENGTH} characters`;
    }
    if (!isBedrockRequestMetadataToken(key)) {
      return `key "${key}" ${BEDROCK_REQUEST_METADATA_CHARSET_MESSAGE}`;
    }
    if (value.length > BEDROCK_REQUEST_METADATA_MAX_LENGTH) {
      return `value for key "${key}" exceeds ${BEDROCK_REQUEST_METADATA_MAX_LENGTH} characters`;
    }
    if (!isBedrockRequestMetadataToken(value)) {
      return `value for key "${key}" ${BEDROCK_REQUEST_METADATA_CHARSET_MESSAGE}`;
    }
  }
  return undefined;
}

const CustomModelBedrockSchema = z.object({
  authMethod: CustomModelBedrockAuthMethodSchema.optional(),
  awsProfile: z.string().optional(),
  awsRegion: z.string().min(1).optional(),
  bedrockBaseUrl: z
    .union([z.string().url(), z.string().regex(ENV_VAR_REFERENCE_PATTERN)])
    .optional(),
  awsAuthRefresh: z.string().optional(),
  awsCredentialExport: z.string().optional(),
  requestMetadata: CustomModelBedrockRequestMetadataSchema.optional(),
});

/** Provider formats implemented by the custom-model runtime, not the catalog. */
export const CustomModelProviderSchema = z.enum([
  ModelProvider.ANTHROPIC,
  ModelProvider.OPENAI,
  ModelProvider.GENERIC_CHAT_COMPLETION_API,
  ModelProvider.BEDROCK_CONVERSE,
]);

/** Identifies scaffold API-key sentinels that must be replaced before authoring a model. */
export function isPlaceholderCustomModelApiKey(
  apiKey: string | undefined
): boolean {
  return apiKey === 'YOUR_OPENAI_API_KEY' || apiKey === 'YOUR_API_KEY';
}

const CustomModelFieldsSchema = z.object({
  model: z.string().trim().min(1, 'Enter a model ID.'),
  id: z.string().optional(),
  index: z.number().optional(),
  baseUrl: z
    .string()
    .trim()
    .url('Enter a valid HTTP or HTTPS base URL.')
    .refine(
      (value) => /^https?:\/\//i.test(value),
      'Use an HTTP or HTTPS base URL.'
    )
    .optional(),
  apiKey: z
    .string()
    .min(1, 'Omit apiKey for a keyless endpoint.')
    .refine(
      (value) => !isPlaceholderCustomModelApiKey(value),
      'Replace the placeholder API key or omit it for a keyless endpoint.'
    )
    .optional(),
  // Shell command that prints the provider/gateway token to stdout, run to
  // mint short-lived credentials at request time. Takes precedence over the
  // static `apiKey`. Only honored from personal settings and trusted
  // organization settings, never from project/folder settings or user plugins.
  apiKeyHelper: z.string().trim().min(1, 'Enter a helper command.').optional(),
  apiKeyHelperTtlMs: z.number().int().positive().optional(),
  // Factory-managed credential (a model provider account the user connected)
  // leased from the Factory backend at request time. Replaces `apiKey` /
  // `apiKeyHelper`. Only honored from personal settings, never from
  // project/folder settings or organization models. The allowed base URL is
  // checked by the runtime settings layer, which owns the provider URL table.
  credentialSource: CustomModelCredentialSourceSchema.describe(
    'Factory-managed credential this model authenticates with instead of an API key. "chatgpt-plan" uses the ChatGPT plan, and "openrouter-account" the OpenRouter account, you connected to your Factory account.'
  ).optional(),
  authMode: CustomModelAuthModeSchema.describe(
    'Authentication mode for the configured credential. "bearer" uses the Anthropic SDK authToken path; omitted or "provider-default" preserves native provider authentication.'
  ).optional(),
  provider: CustomModelProviderSchema,
  displayName: z.string().optional(),
  maxContextLimit: z.number().int().positive().optional(),
  enableThinking: z.boolean().optional(),
  thinkingMaxTokens: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  extraHeaders: z
    .record(z.string())
    .refine((headers) => {
      const names = Object.keys(headers);
      return names.every((name, index) =>
        names.every(
          (other, otherIndex) =>
            otherIndex <= index || other.toLowerCase() !== name.toLowerCase()
        )
      );
    }, 'Header names must be unique regardless of case.')
    .optional(),
  extraArgs: z.record(z.unknown()).optional(),
  noImageSupport: z.boolean().optional(),
  bedrock: CustomModelBedrockSchema.strict().optional(),
  baseModelId: CustomModelBaseModelIdSchema,
  // Router eligibility also requires a matching baseModelId and org policy.
  useInRouter: z
    .boolean()
    .optional()
    .describe(
      'Opt this model into Auto Model routing when baseModelId matches a built-in model and organization policy permits BYOK routing.'
    ),
});

function refineCustomModelConfiguration(
  model: Omit<z.infer<typeof CustomModelFieldsSchema>, 'provider'> & {
    provider: ModelProvider;
  },
  ctx: z.RefinementCtx
): void {
  if (model.credentialSource !== undefined) {
    if (model.apiKey !== undefined || model.apiKeyHelper !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['credentialSource'],
        message:
          'credentialSource cannot be combined with apiKey or apiKeyHelper',
      });
    }
    const providers =
      CUSTOM_MODEL_CREDENTIAL_SOURCE_PROVIDERS[model.credentialSource];
    if (!providers.includes(model.provider) || model.bedrock !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['credentialSource'],
        message: `credentialSource "${model.credentialSource}" requires an HTTP provider ${providers.map((provider) => `"${provider}"`).join(' or ')} model`,
      });
    }
  }
  if (
    model.authMode === CustomModelAuthMode.Bearer &&
    (model.provider !== ModelProvider.ANTHROPIC || model.bedrock !== undefined)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['authMode'],
      message:
        'bearer authentication requires an HTTP provider "anthropic" model',
    });
  }
  if (model.provider === ModelProvider.BEDROCK_CONVERSE && !model.bedrock) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['bedrock'],
      message:
        'bedrock-converse custom models require a bedrock configuration block',
    });
    return;
  }
  if (model.bedrock) {
    if (
      model.provider !== ModelProvider.ANTHROPIC &&
      model.provider !== ModelProvider.BEDROCK_CONVERSE &&
      model.provider !== ModelProvider.OPENAI
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['provider'],
        message:
          'bedrock custom models require provider "anthropic", "bedrock-converse", or "openai"',
      });
    }
    if (
      model.bedrock.authMethod ===
        CustomModelBedrockAuthMethod.CredentialsCommand &&
      !model.bedrock.awsCredentialExport?.trim()
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['bedrock', 'awsCredentialExport'],
        message:
          'A credentials command is required when Bedrock authMethod is "credentials-command"',
      });
    }
    return;
  }
  if (!model.baseUrl) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['baseUrl'],
      message: 'baseUrl is required unless bedrock is configured',
    });
  }
}

/**
 * Public configuration consumed by both authoring and runtime parsing.
 * Internal harness settings extend this contract outside the SDK.
 * Runtime must preserve this output, applying only runtime defaults and
 * environment resolution. Historical tolerance belongs in its compatibility
 * adapter, not in this contract.
 * Reject unknown fields rather than silently dropping a pasted override.
 * Environment references remain unresolved until the model is used.
 */
export const CustomModelConfigurationSchema =
  CustomModelFieldsSchema.strict().superRefine(refineCustomModelConfiguration);

export type CustomModelConfiguration = z.infer<
  typeof CustomModelConfigurationSchema
>;

/**
 * Persisted/wire compatibility, derived from the canonical fields so new
 * supported fields survive downstream settings validation too. Only these
 * historical constraints are relaxed; the editor never uses this schema.
 */
export const ManagedCustomModelSchema =
  CustomModelConfigurationSchema.innerType()
    .extend({
      model: z.string(),
      provider: z.nativeEnum(ModelProvider),
      baseUrl: z.string().optional(),
      apiKey: z.string().optional(),
      apiKeyHelper: z.string().optional(),
      maxContextLimit: z.number().optional(),
      maxOutputTokens: z.number().optional(),
      thinkingMaxTokens: z.number().optional(),
      extraHeaders: z.record(z.string()).optional(),
      bedrock: CustomModelBedrockSchema.optional(),
      // An unknown credential source must not grant one: the row reads as a
      // plain model with no Factory-managed credential.
      credentialSource:
        CustomModelCredentialSourceSchema.optional().catch(undefined),
    })
    .strip()
    .superRefine(refineCustomModelConfiguration);

export const CustomModelsSchema = z.array(ManagedCustomModelSchema);

/** Secrets omitted from an editable projection, retained only by explicit intent. */
export const CustomModelSecretPathSchema = z.union([
  z.tuple([z.literal('apiKey')]),
  z.tuple([z.literal('apiKeyHelper')]),
  z.tuple([z.literal('extraHeaders')]),
  z.tuple([z.literal('extraHeaders'), z.string()]),
  z.tuple([z.literal('bedrock'), z.literal('awsAuthRefresh')]),
  z.tuple([z.literal('bedrock'), z.literal('awsCredentialExport')]),
]);
export type CustomModelSecretPath = z.infer<typeof CustomModelSecretPathSchema>;

function createProviderSchema(strict: boolean) {
  const object = strict ? z.strictObject : z.object;
  const wire = z
    .enum([ModelProvider.ANTHROPIC, ModelProvider.BEDROCK_CONVERSE])
    .optional();
  const ProviderCommonShape = {
    id: z.string(),
    displayName: z.string().optional(),
    models: object({
      include: z.array(z.string()).optional(),
      exclude: z.array(z.string()).optional(),
    }).optional(),
    modelOverrides: z
      .record(object({ model: z.string().optional() }))
      .optional(),
  };
  const HttpProviderSchema = object({
    ...ProviderCommonShape,
    baseUrl: z.string().optional(),
    apiKey: z.string().optional(),
    apiKeyHelper: z.string().optional(),
    apiKeyHelperTtlMs: z.number().optional(),
    authMode: strict
      ? CustomModelAuthModeSchema.optional()
      : CustomModelAuthModeSchema.optional().catch(undefined),
    extraHeaders: z.record(z.string()).optional(),
  });
  return z.discriminatedUnion('type', [
    HttpProviderSchema.extend({ type: z.literal(ByokProviderType.Anthropic) }),
    HttpProviderSchema.extend({ type: z.literal(ByokProviderType.OpenAI) }),
    HttpProviderSchema.extend({ type: z.literal(ByokProviderType.OpenRouter) }),
    object({
      ...ProviderCommonShape,
      type: z.literal(ByokProviderType.Bedrock),
      bedrock: strict
        ? CustomModelBedrockSchema.strict()
        : CustomModelBedrockSchema,
      wire: strict ? wire : wire.catch(undefined),
    }),
    object({
      ...ProviderCommonShape,
      type: z.literal(ByokProviderType.ChatGpt),
    }),
    object({
      ...ProviderCommonShape,
      type: z.literal(ByokProviderType.OpenRouterAccount),
    }),
  ]);
}
export const ProviderSchema = createProviderSchema(false);
export const ModelProviderAuthoringSchema = createProviderSchema(true);
export type ModelProviderConfiguration = z.infer<typeof ProviderSchema>;

// =============================================================================
// Sandbox Settings Schema
// =============================================================================

export const SandboxModeSchema = z.nativeEnum(SandboxMode);

// =============================================================================
// Mission Model Settings Schema
// =============================================================================

export const MissionModelSettingsSchema = z.object({
  workerModel: z.string().optional(),
  workerReasoningEffort: ReasoningEffortSchema.optional(),
  validationWorkerModel: z.string().optional(),
  validationWorkerReasoningEffort: ReasoningEffortSchema.optional(),
  skipScrutiny: z.boolean().optional(),
  skipUserTesting: z.boolean().optional(),
});

export type MissionModelSettings = z.infer<typeof MissionModelSettingsSchema>;
