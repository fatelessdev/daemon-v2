import { z } from 'zod';

import { ModelProvider, ReasoningEffort, SHIELD_MODEL_ID_VALUES } from '../llm';
import { McpOAuthTokenEndpointAuthMethod } from '../mcp-oauth/enums';
import {
  ByokProviderType,
  CustomModelAuthMode,
  CustomModelAzureAuthMethod,
  CustomModelBedrockAuthMethod,
  CustomModelCredentialSource,
  SandboxMode,
} from './enums';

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
  [CustomModelCredentialSource.GitHubCopilotPlan]: [
    ModelProvider.OPENAI,
    ModelProvider.GENERIC_CHAT_COMPLETION_API,
  ],
  [CustomModelCredentialSource.VercelAiGatewayAccount]: [
    ModelProvider.GENERIC_CHAT_COMPLETION_API,
  ],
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
    /** Use localhost for local loopback sign-ins only, not relayed or remote sessions. */
    useLocalhostCallback: z.boolean().optional(),
    tokenEndpointAuthMethod: z
      .nativeEnum(McpOAuthTokenEndpointAuthMethod)
      .optional(),
    // The MCP SDK forces prompt=consent whenever offline_access is requested,
    // which Entra ID tenants with user consent disabled reject for non-admins
    // (AADSTS90095) even when admin consent already covers the scopes.
    skipOfflineAccessConsentPrompt: z.boolean().optional(),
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

// Service suffixes only: a credential sent to any `*.azure.com` host could
// reach a gateway (API Management, App Service) that someone else owns.
const AZURE_AI_HOST_PATTERN =
  /^[a-z0-9][a-z0-9-]*\.(?:services\.ai|openai|cognitiveservices)\.azure\.com$/;

/** Tenant IDs and domains only: the value becomes an Azure CLI argument. */
export const AZURE_TENANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;

/** True when `url` is an HTTPS Azure AI Foundry or Azure OpenAI endpoint. */
export function isAzureAiEndpointUrl(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  return protocol === 'https:' && AZURE_AI_HOST_PATTERN.test(hostname);
}

const CustomModelAzureSchema = z.object({
  /** Foundry resource name, served at `https://<resource>.services.ai.azure.com`. */
  resource: z
    .string()
    .regex(
      /^[a-z0-9][a-z0-9-]{1,62}$/,
      'Enter the Azure resource name, not a URL.'
    )
    .optional(),
  endpoint: z
    .union([
      z
        .string()
        .refine(
          isAzureAiEndpointUrl,
          'Use an https://<resource>.services.ai.azure.com, .openai.azure.com, or .cognitiveservices.azure.com endpoint.'
        ),
      z.string().regex(/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/),
    ])
    .optional(),
  // A method added by a newer client reads as the default (API key) here.
  authMethod: z
    .nativeEnum(CustomModelAzureAuthMethod)
    .optional()
    .catch(undefined),
  tenantId: z
    .string()
    .regex(AZURE_TENANT_ID_PATTERN, 'Enter a tenant ID or domain.')
    .optional(),
});

/** Persisted-read shape: destinations are enforced when the model resolves. */
const ManagedCustomModelAzureSchema = z.object({
  resource: z.string().optional(),
  endpoint: z.string().optional(),
  authMethod: CustomModelAzureSchema.shape.authMethod,
  tenantId: z.string().optional(),
});

export const AZURE_CUSTOM_MODEL_PROVIDERS: readonly ModelProvider[] = [
  ModelProvider.ANTHROPIC,
  ModelProvider.OPENAI,
  ModelProvider.GENERIC_CHAT_COMPLETION_API,
];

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
    'Factory-managed credential, connected to your Factory account, that this model authenticates with instead of an API key. "chatgpt-plan" uses the ChatGPT plan, "openrouter-account" the OpenRouter account, "github-copilot-plan" the GitHub Copilot plan, and "vercel-ai-gateway-account" the Vercel AI Gateway account.'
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
  // The runtime derives baseUrl (and, for Entra ID, the credential) from this
  // block, so any authored baseUrl is ignored.
  azure: CustomModelAzureSchema.optional(),
});

function refineAzureCustomModel(
  model: Pick<z.infer<typeof CustomModelFieldsSchema>, 'apiKey' | 'bedrock'> & {
    provider: ModelProvider;
  },
  azure: z.infer<typeof CustomModelAzureSchema>,
  ctx: z.RefinementCtx
): void {
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  if ((azure.resource === undefined) === (azure.endpoint === undefined)) {
    issue(['azure'], 'Set exactly one of azure.resource or azure.endpoint');
  }
  if (!AZURE_CUSTOM_MODEL_PROVIDERS.includes(model.provider)) {
    issue(
      ['provider'],
      'azure custom models require provider "anthropic", "openai", or "generic-chat-completion-api"'
    );
  }
  if (model.bedrock) {
    issue(['azure'], 'azure and bedrock cannot be combined');
  }
  const entraId = azure.authMethod === CustomModelAzureAuthMethod.EntraId;
  if (entraId && model.apiKey !== undefined) {
    issue(['apiKey'], 'Remove apiKey: Entra ID authentication replaces it');
  }
  if (!entraId && azure.tenantId !== undefined) {
    issue(
      ['azure', 'tenantId'],
      'tenantId applies only to authMethod "entra-id"'
    );
  }
}

function refineCustomModelConfiguration(
  model: Omit<z.infer<typeof CustomModelFieldsSchema>, 'provider'> & {
    provider: ModelProvider;
  },
  ctx: z.RefinementCtx,
  authored = true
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
    if (
      !providers.includes(model.provider) ||
      model.bedrock !== undefined ||
      model.azure !== undefined
    ) {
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
  if (model.azure) {
    if (authored) refineAzureCustomModel(model, model.azure, ctx);
    return;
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
 * Builds the custom-model authoring (`configuration`) and persisted
 * (`managed`) contracts around `builtInModelId`, the check a `baseModelId`
 * must pass. The check is a parameter because the ModelID enum values must
 * not reach the public SDK bundle; `@factory/common/settings` supplies it.
 */
export function createCustomModelSchemas<T extends z.ZodType<string>>(
  builtInModelId: T
) {
  const CustomModelConfigurationSchema = CustomModelFieldsSchema.extend({
    // Image models, transcription models, and Shield classifiers left
    // `ModelID` and lend a custom chat model no capabilities, so a stored
    // `baseModelId` naming one is dropped instead of failing the whole
    // settings document.
    baseModelId: z.preprocess(
      (value) =>
        typeof value === 'string' &&
        (LEGACY_NON_CHAT_MODEL_IDS.includes(value) ||
          SHIELD_MODEL_ID_VALUES.some((modelId) => modelId === value))
          ? undefined
          : value,
      builtInModelId.optional()
    ),
    // Router eligibility also requires a matching baseModelId and org policy.
    useInRouter: z
      .boolean()
      .optional()
      .describe(
        'Opt this model into Auto Model routing when baseModelId matches a built-in model and organization policy permits BYOK routing.'
      ),
  })
    .strict()
    .superRefine(refineCustomModelConfiguration);
  /**
   * Persisted/wire compatibility, derived from the canonical fields so new
   * supported fields survive downstream settings validation too. Only these
   * historical constraints are relaxed; the editor never uses this schema.
   */
  const managed = CustomModelConfigurationSchema.innerType()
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
      azure: ManagedCustomModelAzureSchema.optional(),
      // An unknown credential source must not grant one: the row reads as a
      // plain model with no Factory-managed credential.
      credentialSource:
        CustomModelCredentialSourceSchema.optional().catch(undefined),
    })
    .strip()
    .superRefine((model, ctx) =>
      refineCustomModelConfiguration(model, ctx, false)
    );
  return { configuration: CustomModelConfigurationSchema, managed };
}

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

function createProviderSchema({
  strict,
  stripUnknownKeys = !strict,
}: {
  strict: boolean;
  stripUnknownKeys?: boolean;
}) {
  const object = stripUnknownKeys ? z.object : z.strictObject;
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
      bedrock: stripUnknownKeys
        ? CustomModelBedrockSchema
        : CustomModelBedrockSchema.strict(),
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
    object({
      ...ProviderCommonShape,
      type: z.literal(ByokProviderType.GitHubCopilot),
    }),
    // Cross-field Azure rules apply to the custom model rows it derives;
    // persisted reads leave destination checks to resolution.
    object({
      ...ProviderCommonShape,
      type: z.literal(ByokProviderType.Azure),
      azure: strict
        ? object(CustomModelAzureSchema.shape)
        : ManagedCustomModelAzureSchema,
      apiKey: z.string().optional(),
      apiKeyHelper: z.string().optional(),
      apiKeyHelperTtlMs: z.number().optional(),
      extraHeaders: z.record(z.string()).optional(),
    }),
    object({
      ...ProviderCommonShape,
      type: z.literal(ByokProviderType.VercelAiGatewayAccount),
    }),
  ]);
}
export const ProviderSchema = createProviderSchema({ strict: false });
export const ModelProviderAuthoringSchema = createProviderSchema({
  strict: true,
});
/** Server write requests: canonical values, unknown keys stripped for version skew. */
export const ModelProviderWriteSchema = createProviderSchema({
  strict: true,
  stripUnknownKeys: true,
});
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
