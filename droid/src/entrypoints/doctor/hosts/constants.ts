import {
  AZURE_PUBLIC_ENTRA_ORIGIN,
  REGISTRY_SERVERS,
} from '@factory/common/settings';
import {
  FactoryRegion,
  PROD_FACTORY_API_BASE_URL,
  PROD_FACTORY_APP_BASE_URL,
  PROD_FACTORY_PREM_BASE_URL,
  PROD_FACTORY_PREM_EU_BASE_URL,
  PROD_FACTORY_RELAY_BASE_URL,
} from '@factory/common/shared';
import { AWS_STS_ORIGIN } from '@factory/droid-core/llms/client/constants';
import {
  ApiProvider,
  ModelProvider,
} from '@factory/droid-sdk-core/protocol/llm';
import { CustomModelCredentialSource } from '@factory/droid-sdk-core/protocol/settings';
import { getWorkOSApiBaseUrl } from '@factory/runtime/auth';
import { resolveFactoryOtlpEndpoint } from '@factory/utils/environment';
import { formatList } from '@factory/utils/format';
import {
  CREDENTIAL_SOURCE_BASE_URLS,
  PROVIDER_PUBLIC_BASE_URLS,
} from '@factory/utils/llm';

import type { DroidHost } from '@/entrypoints/doctor/hosts/types';

/**
 * The hostname labels a row's origin holds for the part the user's settings
 * supply, where the code supplies the rest of the host. Doctor reports such
 * a row without requesting it.
 */
export const ORIGIN_PLACEHOLDERS = {
  /**
   * The AWS region for inference, SSO, sign-in or role credentials.
   * `aws-instance-metadata` and `aws-container-credentials` use no region.
   */
  region: '{region}',
  /** The Azure resource a model's `azure.resource` names. */
  resource: '{resource}',
} as const;

const FACTORY_API_SENDS =
  'Sign-in checks, feature flags, organization policy, billing limits, session sync, connector and web tool calls, and model requests routed through Factory. Model requests, tool calls and session sync carry prompts, code and file content.';
const FACTORY_PREM_SENDS =
  'Session sync, organization policy, user preferences, synced skills and plugins, shared workstream documents, customer-key usage reports and, for organizations placed on this host, model requests routed through Factory. Session sync, shared documents and model requests carry prompts, code and file content.';
const FACTORY_TELEMETRY_CONSENT =
  "Follows Factory telemetry consent. A value the organization sets wins in either direction; without one, `telemetry.enabled=false` in settings denies consent. Until the organization's policy is resolved, consent is unknown rather than denied, whatever the user setting says. A later exit can retry an unexpired batch for the same organization. Unknown consent does not itself block replay; denied consent or customer Prem blocks Factory replay.";
const FACTORY_RELAY_SENDS =
  'A long-lived WebSocket for Remote Control and Droid Computers: an authentication frame, then commands and replies that can carry session, terminal and file data. The daemon connects when Remote Control is on, and the CLI connects when a user operates a remote Computer, as `droid computer ssh` does.';
const FACTORY_RELAY_OFF =
  'The daemon does not connect unless it starts with `--remote-control` or Remote Control is turned on later. The CLI does not connect unless a user runs a command against a remote Computer.';
const FACTORY_DOCS_OFF =
  '`"hideChangelog": true` at the root of `settings.json`, the default, stops the release notes request; excluding the FetchUrl tool stops the rest.';
const PYPI_OFF =
  "Droid's features contact it only for such an MCP server. `UV_DEFAULT_INDEX` in the environment uv runs in sends the requests to that index instead.";

/** The registry presets whose server Droid starts with `command`, named. */
const presetsStartedWith = (command: string): string => {
  const names = REGISTRY_SERVERS.flatMap((server) =>
    'command' in server && server.command === command ? [server.name] : []
  );
  return `the ${formatList(names, 'en')} preset${names.length === 1 ? '' : 's'}`;
};

const BROWSER_SIGN_IN_OFF =
  'Authenticate with `FACTORY_API_KEY` instead of signing in through the browser.';
const BASE_URL_OFF =
  'A `baseUrl` on the entry sends its requests there instead.';
const GITHUB_OFF =
  "Droid's features contact it only for a marketplace or plugin with such a source and for `droid wiki-upload --upload-to github`. Disabling a marketplace's auto-update in `/plugins` stops its automatic refresh; adding, updating and installing still fetch. An organization's `wikiCloudSync: false` stops the wiki push; Droid also skips the push when it has no credentials to read that setting, and pushes when the read fails.";
const CONNECTED_ACCOUNT_SENDS =
  "They are sent with that account's token and carry prompts, code and file content. Settings accept no other base URL for a model on that account.";
const SSO_REGION =
  "Use `sso_region` from the profile's SSO settings (the `[sso-session]` section if the profile names one), not the model's inference region.";

/**
 * Every fixed production host that Droid's own code dials, plus the hosts a
 * browser opens during Droid's sign-in and connector flows, keyed by service.
 * `droid-hosts.json` publishes it and `droid doctor` probes it.
 *
 * A destination is a row when the code fixes it, by naming it or, as the
 * daemon does for file transfers, by refusing every other, even where only an
 * opt-in feature reaches it. It is also a row when Droid, or a tool Droid
 * runs, picks it because settings name none: the provider of a
 * `modelProviders` entry without a `baseUrl`, npm's default registry, the PyPI
 * index and file hosts uv uses, the GitHub API that `gh` asks about a
 * `github.com` checkout, the AWS SDK's SSO, sign-in and regional STS hosts,
 * its `aws-instance-metadata` and `aws-container-credentials` addresses,
 * and the Azure CLI's public Entra authority. The relay is the one row whose address
 * the server supplies. The MCP presets a user adds from
 * the registry are listed by `REGISTRY_SERVERS`, not here. Other destinations
 * the server or the operator supplies are not rows: signed storage URLs for
 * wiki media, datasets, Slack uploads and update files, and the model base
 * URLs, MCP servers, source control and telemetry receivers that settings
 * name. Nor are the destinations the whole-process sandbox's network check
 * dials to confirm that the sandbox blocks them.
 *
 * A row imports its origin from the code that dials it where that code
 * exports one. Otherwise the origin is written here, with the file that
 * dials it named beside the row, and `constants.test.ts` ties it to the
 * runtime value where one is reachable. No row reads the environment, so
 * the published list is the same on every machine.
 *
 * `sends` and `off` describe the traffic of Droid's features, not of
 * `droid doctor`, which probes every row it can whatever `off` says.
 */
export const DROID_HOSTS = {
  // No region: every organization's first sign-in reaches this host, before
  // the response names the organization's region.
  'factory-api': {
    origin: PROD_FACTORY_API_BASE_URL,
    required: true,
    sends: FACTORY_API_SENDS,
    off: null,
  },
  // apps/cli/.env.production, FACTORY_API_BASE_URL_EU.
  'factory-api-eu': {
    origin: 'https://api.eu.factory.ai',
    region: FactoryRegion.Eu,
    required: true,
    sends: FACTORY_API_SENDS,
    off: null,
  },
  'factory-prem': {
    origin: PROD_FACTORY_PREM_BASE_URL,
    region: FactoryRegion.Global,
    required: true,
    sends: FACTORY_PREM_SENDS,
    off: null,
  },
  'factory-prem-eu': {
    origin: PROD_FACTORY_PREM_EU_BASE_URL,
    region: FactoryRegion.Eu,
    required: true,
    sends: FACTORY_PREM_SENDS,
    off: null,
  },
  'factory-app': {
    origin: PROD_FACTORY_APP_BASE_URL,
    required: false,
    sends:
      "The Factory web app, opened in the browser for sign-in, device authorization and session links; it also serves the Droid install script. Droid's features send it nothing.",
    off: null,
  },
  // The EU web app's callback in packages/common/src/mcp-oauth/constants.ts.
  'factory-app-eu': {
    origin: 'https://app.eu.factory.ai',
    required: false,
    sends:
      "The Factory web app for EU organizations, opened in the browser. Droid's features send it nothing.",
    off: null,
  },
  // Only the browser opens it, on the web app's sign-in redirect.
  'factory-auth': {
    origin: 'https://auth.factory.ai',
    required: false,
    sends:
      "Factory's sign-in page, opened in the browser when a user signs in with email or SSO. Droid's features send it nothing.",
    off: BROWSER_SIGN_IN_OFF,
  },
  // isConnectorServiceUrl in packages/utils/src/connectors/index.ts.
  'factory-connectors': {
    origin: 'https://connectors.factory.ai',
    required: false,
    sends:
      'The Connectors sign-in flow, opened in the browser when a user connects a third-party app. Droid sends connector tool calls to the Factory API, not to this host.',
    off: null,
  },
  // isConnectorServiceUrl in packages/utils/src/connectors/index.ts.
  'factory-connectors-api': {
    origin: 'https://connectors-api.factory.ai',
    required: false,
    sends:
      "The API behind the Connectors sign-in page, called by the browser. Droid's features send it nothing.",
    off: null,
  },
  // createEnvironment's publicDownloadsBaseUrl default.
  'factory-downloads': {
    origin: 'https://downloads.factory.ai',
    required: false,
    sends:
      'Droid update checks and release file downloads. Requests name the platform, architecture and version, and carry no prompts, code or files.',
    off: "`FACTORY_DROID_AUTO_UPDATE_ENABLED=false` stops the automatic update check, `droid update` and the daemon's idle update.",
  },
  // createEnvironment's production telemetryIngestBaseUrl default.
  'factory-telemetry': {
    origin: 'https://telemetry.factory.ai',
    required: false,
    sends:
      'Factory logs, product events and timing traces: diagnostic attributes and identifiers such as the working directory, session, organization and model. Transcript text and tool content are left out by design.',
    off: FACTORY_TELEMETRY_CONSENT,
  },
  'factory-collector': {
    origin: resolveFactoryOtlpEndpoint({ isProduction: true }),
    required: false,
    sends:
      "Factory operational and product metrics: metric names, counts and timings tagged with the platform, environment, session, model and organization. Metrics kept per user also carry the user's ID and email address. No prompts, code or files.",
    off: `${FACTORY_TELEMETRY_CONSENT} \`OTEL_CUSTOMER_ENABLED=false\` stops new metrics only while the organization has set no value, and does not stop a queued batch. No single setting stops all traffic to this host.`,
  },
  'factory-relay': {
    origin: PROD_FACTORY_RELAY_BASE_URL,
    required: false,
    sends: FACTORY_RELAY_SENDS,
    off: FACTORY_RELAY_OFF,
  },
  // The backend names it to EU organizations; RELAY_URLS in
  // packages/common/src/security/index.ts allows it.
  'factory-relay-eu': {
    origin: 'wss://relay.eu.factory.ai',
    required: false,
    sends: FACTORY_RELAY_SENDS,
    off: FACTORY_RELAY_OFF,
  },
  // FACTORY_DOCS_ORIGINS in packages/droid-core/src/tools/definitions/web.
  'factory-docs': {
    origin: 'https://docs.factory.ai',
    required: false,
    sends:
      'An unauthenticated request for the release notes when the terminal app starts, and FetchUrl requests for Factory docs pages on a customer deployment.',
    off: FACTORY_DOCS_OFF,
  },
  // FACTORY_DOCS_ORIGINS in packages/droid-core/src/tools/definitions/web.
  'factory-docs-com': {
    origin: 'https://docs.factory.com',
    required: false,
    sends:
      'The same Factory docs pages: FetchUrl requests them here directly, and a request to `docs.factory.ai` is redirected here.',
    off: FACTORY_DOCS_OFF,
  },
  // S3_FILE_TRANSFER_URLS in packages/common/src/security/index.ts, which
  // the daemon's transfer allowlist reads.
  'factory-file-transfer': {
    origin: 'https://assembly-file-uploads-prod.s3.us-west-1.amazonaws.com',
    required: false,
    sends:
      'The bytes of a file that a user pushes to or pulls from a daemon, through a signed URL. Sent only on an explicit transfer.',
    off: null,
  },
  // The path-style authority the daemon accepts for the same buckets.
  'factory-file-transfer-path-style': {
    origin: 'https://s3.us-west-1.amazonaws.com',
    required: false,
    sends:
      "The same file transfers, when the signed URL names the bucket in its path instead of its hostname. Other accounts' S3 buckets in the region are served from this hostname too, so allowing it lets traffic reach them; a proxy that inspects paths can limit it to `/assembly-file-uploads-prod/`.",
    off: null,
  },
  workos: {
    origin: new URL(getWorkOSApiBaseUrl()).origin,
    required: false,
    sends:
      "Sign-in and token refresh need this host; API-key runs do not. Requests carry the app client ID with a device code, browser code or refresh token. A daemon that checks a signed-in user's token also fetches the WorkOS signing keys from `/sso/jwks/` followed by the app client ID, a request that does not carry the token. No prompts or files.",
    off: 'A valid `FACTORY_API_KEY` avoids token refresh.',
  },
  // WorkOS's hosted sign-in page, which only the browser opens.
  'workos-auth': {
    origin: 'https://auth.workos.com',
    required: false,
    sends:
      "WorkOS's sign-in page, opened in the browser during account sign-in. Droid's features send it nothing.",
    off: BROWSER_SIGN_IN_OFF,
  },
  'anthropic-api': {
    origin: new URL(
      PROVIDER_PUBLIC_BASE_URLS[ApiProvider.ANTHROPIC][ModelProvider.ANTHROPIC]
    ).origin,
    required: false,
    sends:
      "Model requests from a `modelProviders` entry of type `anthropic` that names no `baseUrl`, sent with the customer's own key. They carry prompts, code and file content.",
    off: `Droid's features contact it only while a model from such an entry is in use. ${BASE_URL_OFF}`,
  },
  'openai-api': {
    origin: new URL(
      PROVIDER_PUBLIC_BASE_URLS[ApiProvider.OPENAI][ModelProvider.OPENAI]
    ).origin,
    required: false,
    sends:
      "Requests sent with the customer's own OpenAI key: model, image and embedding requests from a `modelProviders` entry of type `openai` that names no `baseUrl`, and session search embeddings when a user chooses their own key. Model requests from a connected ChatGPT plan, sent with that plan's token. They carry prompts, code, file content and session text.",
    off: `Droid's features contact it only while a model from such an entry or a connected ChatGPT plan is in use, or after a user chooses their own OpenAI key for session search embeddings, which the organization must allow. ${BASE_URL_OFF}`,
  },
  openrouter: {
    origin: new URL(
      CREDENTIAL_SOURCE_BASE_URLS[CustomModelCredentialSource.OpenRouterAccount]
    ).origin,
    required: false,
    sends:
      "Model requests from a `modelProviders` entry of type `openrouter` that names no `baseUrl`, sent with the customer's own key, and from a connected OpenRouter account, sent with that account's token. They carry prompts, code and file content.",
    off: `Droid's features contact it only while a model from such an entry or a connected OpenRouter account is in use. ${BASE_URL_OFF}`,
  },
  'github-copilot': {
    origin: new URL(
      CREDENTIAL_SOURCE_BASE_URLS[CustomModelCredentialSource.GitHubCopilotPlan]
    ).origin,
    required: false,
    sends: `Model requests on a connected GitHub Copilot plan. ${CONNECTED_ACCOUNT_SENDS}`,
    off: "Droid's features contact it only while a model from a connected GitHub Copilot plan is in use.",
  },
  'vercel-ai-gateway': {
    origin: new URL(
      CREDENTIAL_SOURCE_BASE_URLS[
        CustomModelCredentialSource.VercelAiGatewayAccount
      ]
    ).origin,
    required: false,
    sends: `Model requests on a connected Vercel AI Gateway account. ${CONNECTED_ACCOUNT_SENDS}`,
    off: "Droid's features contact it only while a model from a connected Vercel AI Gateway account is in use.",
  },
  // getGitUrlFromSource builds a `github` source's HTTPS URL on this
  // origin inline, so constants.test.ts ties the row to it.
  github: {
    origin: 'https://github.com',
    required: false,
    sends:
      'Git over HTTPS, with the credentials Git holds for the host. A fetch of a plugin marketplace or plugin repository, when a user adds, updates or installs from one, and when a session starts: it adds the marketplaces settings name and refreshes the eligible configured marketplaces whose auto-update is on once their last update is six hours old. A `github` source, which is what a marketplace added as `owner/repo` or as a plain `github.com` repository URL becomes, is fetched from `https://github.com/owner/repo.git`. A `url` or `git-subdir` source is passed to Git as written. A fetch carries no prompts, code or files. For `droid wiki-upload --upload-to github`, `--repo-url` selects the target wiki and its transport; an HTTPS or HTTP `github.com` URL uses HTTPS. Droid checks for and clones that wiki, replaces its contents with the Markdown pages and supported images (PNG, JPEG, GIF and WebP) from `--wiki-dir`, and force-pushes the result.',
    off: GITHUB_OFF,
  },
  // Git's SSH transport for the same sources, after HTTPS fails; the
  // `git@github.com:` address comes from getGitUrlFromSource too.
  'github-ssh': {
    origin: 'ssh://github.com',
    required: false,
    sends:
      "The same Git traffic over SSH, which authenticates with the user's SSH setup. A `github` source uses SSH only after its HTTPS fetch fails. A `url` or `git-subdir` source keeps the transport its URL names: one written as an SSH address, such as `git@github.com:owner/repo.git`, is fetched only over SSH, even when HTTPS works, and one written as an HTTPS or HTTP URL never uses SSH. The wiki check, clone and push use SSH when `--repo-url` is a `git@github.com:` address.",
    off: GITHUB_OFF,
  },
  // `gh pr view`, which the terminal app's pull request indicator runs.
  'github-api': {
    origin: 'https://api.github.com',
    required: false,
    sends:
      "Pull request lookups by the terminal app's pull request indicator, which runs `gh pr view` when a session starts, after Droid's Git operations and once a minute, if the GitHub CLI is installed. For a checkout whose remote is on `github.com`, `gh` asks this host, with the credentials it holds, for the pull request of the current branch; a GitHub Enterprise remote is asked at its own host. A lookup names the repository and the branch, and carries no prompts, code or files.",
    off: 'Airgap Mode stops the pull request lookup. Without the GitHub CLI installed, the indicator sends nothing to this host.',
  },
  // npm's own default, used by `npm install` for an `npm` plugin source.
  'npm-registry': {
    origin: 'https://registry.npmjs.org',
    required: false,
    sends: `npm's package metadata and download requests when Droid installs or updates a plugin whose source is an \`npm\` package that names no \`registry\`, and when Droid starts an MCP server whose command is \`npx\`, as ${presetsStartedWith('npx')} do with \`npx -y\`: npx fetches the server's package from the registry. Requests name the package and version, and carry no prompts, code or files.`,
    off: "Set `npm_config_registry` in the environment npm runs in to use another registry for package installs. A `registry` on a plugin source redirects that plugin's install.",
  },
  // uv's own default index, used by `uvx` for an MCP server it starts.
  pypi: {
    origin: 'https://pypi.org',
    required: false,
    sends: `uv's package index requests when Droid starts an MCP server whose command is \`uvx\`, as ${presetsStartedWith('uvx')} does: uvx looks up the server's package and its dependencies here. Requests name the packages and versions, and carry no prompts, code or files.`,
    off: PYPI_OFF,
  },
  // Where the PyPI index points uv for the files it downloads.
  'pypi-files': {
    origin: 'https://files.pythonhosted.org',
    required: false,
    sends:
      'The package files uvx downloads when Droid starts an MCP server whose command is `uvx`, from the links the PyPI index returns. Requests name the files, and carry no prompts, code or files.',
    off: PYPI_OFF,
  },
  'aws-sts': {
    origin: AWS_STS_ORIGIN,
    required: false,
    sends:
      'Droid sends a signed `GetCallerIdentity` request here to check resolved Bedrock credentials before deciding whether to run a configured credential command and when it finds credentials again after an AWS credential failure. With standard AWS endpoints, the AWS SDK also uses this host for signed `AssumeRole` and unsigned `AssumeRoleWithWebIdentity` requests when the STS region is `aws-global`. Signed requests carry the access-key ID, signature and a session token if the signing credentials are temporary. `AssumeRole` also sends the role ARN, session name, duration and any configured external ID. `AssumeRoleWithWebIdentity` sends the role ARN, session name and OIDC token. No AWS secret access keys, prompts, code or files.',
    off: 'Use credentials that do not need global STS and leave `awsAuthRefresh` and `awsCredentialExport` unset. Droid still checks recovered credentials here after an AWS credential failure.',
  },
  // services/awsCredentials/runtime.ts and packages/droid-core/src/llms/client/bedrock/shared.ts
  // both use fromNodeProviderChain, which resolves role and SSO profiles.
  'aws-sts-regional': {
    origin: `https://sts.${ORIGIN_PLACEHOLDERS.region}.amazonaws.com`,
    required: false,
    sends:
      "When a Bedrock model's AWS credentials come from assuming a role, the AWS SDK sends the role request here: a signed `AssumeRole` for a profile with `role_arn`, or an unsigned `AssumeRoleWithWebIdentity` for a web identity token from the profile or from `AWS_ROLE_ARN` and `AWS_WEB_IDENTITY_TOKEN_FILE`. For standard AWS STS endpoints, allow `us-east-1` and each region named by `AWS_REGION` or by a `region` in your AWS config or credentials files; the SDK picks one of these. `aws-global` sends both requests to `sts.amazonaws.com` instead. The inference and SSO regions do not choose the STS region. A signed request carries the role ARN, session name, duration, any configured external ID, the source access-key ID and signature, and a session token if the source credentials are temporary. An unsigned request carries the role ARN, session name and OIDC token. No AWS secret access keys, prompts, code or files.",
    off: 'Use credentials that do not require the AWS SDK to assume a role for the Bedrock model.',
  },
  'aws-sso-portal': {
    origin: `https://portal.sso.${ORIGIN_PLACEHOLDERS.region}.amazonaws.com`,
    required: false,
    sends: `When a Bedrock model uses AWS SSO, the AWS SDK sends an SSO access token, account ID and role name here for temporary AWS credentials. ${SSO_REGION} No prompts, code or files.`,
    off: 'Use credentials that do not depend on AWS SSO for the Bedrock model.',
  },
  'aws-sso-oidc': {
    origin: `https://oidc.${ORIGIN_PLACEHOLDERS.region}.amazonaws.com`,
    required: false,
    sends: `When a Bedrock model uses a refreshable AWS SSO session, the AWS SDK sends the client ID, client secret and refresh token here to renew the SSO access token. ${SSO_REGION} No prompts, code or files.`,
    off: 'A Bedrock model that does not use a refreshable AWS SSO session does not make this token refresh request.',
  },
  // Both fromNodeProviderChain callers reach @aws-sdk/credential-provider-login
  // through @aws-sdk/credential-provider-ini for a login_session profile.
  'aws-signin': {
    origin: `https://${ORIGIN_PLACEHOLDERS.region}.signin.aws.amazon.com`,
    required: false,
    sends:
      "When a Bedrock model uses an AWS profile signed in with `aws login`, the AWS SDK refreshes that sign-in here with an unsigned `POST /v1/token`. It sends the cached client ID and refresh token, and a proof-of-possession token that names the request's method and URL and includes a public key; the matching private key is not sent. The region is the profile's `region`; otherwise `AWS_REGION`; otherwise a `region` from your AWS config or credentials files. It sends no AWS access-key ID, secret access key, session token, prompts, code or files.",
    off: 'Use credentials that do not come from `aws login` for the Bedrock model.',
  },
  // Both fromNodeProviderChain callers reach @smithy/credential-provider-imds
  // through the @aws-sdk/credential-provider-node remote provider.
  'aws-instance-metadata': {
    origin: 'http://169.254.169.254',
    required: false,
    sends:
      "When no earlier source in the AWS SDK's default chain supplies a Bedrock model's AWS credentials, the SDK can ask this address for an instance role's temporary credentials. It also does when the AWS profile sets `credential_source` to `Ec2InstanceMetadata`, or to `EcsContainer` with no container credentials URI set. It requests an IMDSv2 token, then sends that token with two lookups: the role name, then the role's credentials. If the token request fails, it can make the two lookups without a token. The requests have no body and carry no AWS access-key ID, secret access key or session token.",
    off: "Use credentials that an earlier source in the AWS SDK's default chain supplies, without an AWS profile that sets `credential_source`.",
  },
  // The same remote provider tries @aws-sdk/credential-provider-http, then
  // @smithy/credential-provider-imds; both own this relative-URI host.
  'aws-container-credentials': {
    origin: 'http://169.254.170.2',
    required: false,
    sends:
      "When `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` is set, and either no earlier source in the AWS SDK's default chain supplies a Bedrock model's AWS credentials or the AWS profile sets `credential_source = EcsContainer`, the SDK sends a GET for that path to this address. It sends an `Authorization` header when `AWS_CONTAINER_AUTHORIZATION_TOKEN` or `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE` supplies a token. The request has no body and carries no AWS access-key ID, secret access key or session token. With `AWS_CONTAINER_CREDENTIALS_FULL_URI` instead, that variable names the host.",
    off: 'Leave `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` unset.',
  },
  // buildBedrockCustomModelBaseUrl in packages/utils/src/models/customModels.ts.
  'aws-bedrock-runtime': {
    origin: `https://bedrock-runtime.${ORIGIN_PLACEHOLDERS.region}.amazonaws.com`,
    required: false,
    sends:
      'Model requests to AWS Bedrock Runtime, carrying prompts, code and file content. Replace the region in the hostname with the AWS region selected by the model, environment or AWS profile.',
    off: 'Droid sends inference here only for a Bedrock model without an endpoint override. Set `bedrockBaseUrl` to use another endpoint.',
  },
  // getAzureCustomModelEndpoint in packages/utils/src/models/customModels.ts.
  'azure-ai-foundry': {
    origin: `https://${ORIGIN_PLACEHOLDERS.resource}.services.ai.azure.com`,
    required: false,
    sends:
      "Model requests to Azure AI Foundry, carrying prompts, code and file content. Replace the resource in the hostname with the resource the model's `azure.resource` names.",
    off: 'Droid sends inference here only for an Azure model configured with a `resource`. One configured with an `endpoint` sends to that URL instead.',
  },
  // packages/utils/src/models/customModels.ts runs `az account get-access-token`.
  'azure-entra-id': {
    origin: AZURE_PUBLIC_ENTRA_ORIGIN,
    required: false,
    sends:
      "For an Azure model with `authMethod: entra-id`, Droid runs `az account get-access-token` for the scope `https://ai.azure.com/.default`, and in the Azure public cloud the Azure CLI gets that token from this host, its default Entra authority. When it requests a new token here, it sends the client ID and scope with a user's refresh token, or with a service principal's client secret, certificate-signed assertion or federated assertion. Managed identities request tokens from the hosting environment's identity endpoint instead. No prompts, code or files.",
    off: 'Configure the Azure model to use an API key instead of Entra ID.',
  },
} as const satisfies Record<string, DroidHost>;
