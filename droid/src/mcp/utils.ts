import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';

import {
  BlobResourceContents,
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  TextResourceContents,
} from '@modelcontextprotocol/client';

import { sanitizeToolNameForProvider } from '@factory/droid-core/llms/client/tool-call-ids';
import {
  allocateDistinctToolNames,
  allocateScriptPathSegments,
} from '@factory/droid-core/tools/utils';
import {
  CLAUDE_CODE_MCP_TOOL_NAME_PREFIX,
  CLAUDE_CODE_MCP_TOOL_NAME_SEPARATOR,
  MCP_TOOL_NAME_SEPARATOR,
  parseClaudeCodeMcpToolName,
} from '@factory/droid-sdk-core/protocol/tools';
import { logException, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import packageJson from '../../package.json';
import {
  MCP_INPUT_REQUIRED_MAX_ROUNDS,
  MCP_SELECTOR_PREFIX,
} from '@/mcp/constants';
import {
  ClosedStdioTransportPhase,
  McpInputKind,
  type McpToolListRejection,
} from '@/mcp/enums';
import { McpInvalidToolListError } from '@/mcp/errors';
import type { McpTool } from '@/mcp/schema';
import type {
  ILogger,
  McpDeadlineRequestOptions,
  McpSelector,
  McpServerRegistration,
  McpServerRegistrationPlan,
  McpToolListing,
  McpToolNames,
  ServerToolCatalog,
} from '@/mcp/types';

import type {
  FactoryTool,
  InputJSONSchema,
} from '@factory/droid-core/tools/types';
import type { LogMetadata } from '@factory/logging';
import type { FetchLike, Implementation } from '@modelcontextprotocol/client';

/** The existing invocation assertion, scoped across SDK and OAuth async work. */
export const mcpToolDispatchGuard = new AsyncLocalStorage<
  (() => void) | undefined
>();

/** Recheck immediately before native fetch, including credential and redirect retries. */
export function fetchWithMcpToolDispatchGuard(
  input: Parameters<FetchLike>[0],
  init?: Parameters<FetchLike>[1]
): Promise<Response> {
  init?.signal?.throwIfAborted();
  mcpToolDispatchGuard.getStore()?.();
  return globalThis.fetch(input, init);
}

/** How this process identifies itself to every MCP server it connects to. */
export function getMcpClientInfo(): Implementation {
  return {
    name: 'factory-cli',
    title: 'Factory CLI',
    version: packageJson.version,
    websiteUrl: 'https://factory.ai/',
  };
}

/** Logging shim between our Factory logging utilities and the MCP logging interface. */
export function createMcpLogger(
  name: string,
  context: LogMetadata = {}
): ILogger {
  const messageWithName = (message: string) => `[${name}] ${message}`;
  return {
    debug: () => {}, // TODO: We don't have a debug logging implementation and info would be noisy
    info: (message, metadata) => {
      logInfo(messageWithName(message), { ...context, ...metadata });
    },
    warn: (message, metadata) => {
      logWarn(messageWithName(message), { ...context, ...metadata });
    },
    error: (message, metadata) => {
      if (metadata && 'error' in metadata) {
        logException(metadata.error, messageWithName(message), {
          ...context,
          ...metadata,
        });
      } else {
        // TODO: update ILogger.error to better match logException
        logException(
          new MetaError('Placeholder error'),
          messageWithName(message),
          {
            ...context,
            ...metadata,
          }
        );
      }
    },
    child: (metadata) => createMcpLogger(name, { ...context, ...metadata }),
  };
}

export function isTextResourceContents(
  content: TextResourceContents | BlobResourceContents
): content is TextResourceContents {
  return (content as TextResourceContents).text !== undefined;
}

/**
 * Format a tool name with server prefix using the standard separator
 * @param serverName The name of the server
 * @param toolName The name of the tool
 * @returns The formatted tool name with server prefix
 */
export function formatToolName(serverName: string, toolName: string): string {
  return sanitizeToolNameForProvider(
    `${serverName}${MCP_TOOL_NAME_SEPARATOR}${toolName}`
  );
}

/**
 * The selector that names the pair (`serverName`, `toolName`) and nothing
 * else: `mcp:<server>/<tool>`, each URI-encoded. The encoding escapes `/`,
 * so the string reads back to exactly one pair.
 */
export function formatMcpSelector(
  serverName: string,
  toolName: string
): string {
  return `${MCP_SELECTOR_PREFIX}${encodeURIComponent(serverName)}/${encodeURIComponent(toolName)}`;
}

/**
 * The selector that names `tool` and nothing else, whatever else is
 * registered: `mcp:<server>/<tool>` for an MCP server's tool, the registry
 * id for any other.
 */
export function exactSelector(
  tool: Pick<FactoryTool, 'id' | 'mcpIdentity'>
): string {
  return tool.mcpIdentity
    ? formatMcpSelector(tool.mcpIdentity.serverName, tool.mcpIdentity.toolName)
    : tool.id;
}

/** Whether `raw` is an `mcp:<server>[/<tool>]` selector; the prefix is syntax, so its case is free. */
export function isMcpSelector(raw: string): boolean {
  return raw.trim().toLowerCase().startsWith(MCP_SELECTOR_PREFIX);
}

/**
 * The selector `raw` spells ({@link formatMcpSelector}, or `mcp:<server>` for
 * a whole server), or undefined when it is malformed.
 */
export function parseMcpSelector(raw: string): McpSelector | undefined {
  const [encodedServerName, ...encodedToolNames] = raw
    .trim()
    .slice(MCP_SELECTOR_PREFIX.length)
    .split('/');
  const encodedToolName = encodedToolNames[0];
  if (
    !encodedServerName ||
    encodedToolNames.length > 1 ||
    encodedToolName === ''
  ) {
    return undefined;
  }

  try {
    // A lone surrogate survives decoding but no selector can format it.
    const serverName = decodeURIComponent(encodedServerName);
    if (!serverName.trim() || !serverName.isWellFormed()) {
      return undefined;
    }
    if (encodedToolName === undefined) {
      return { serverName };
    }
    const toolName = decodeURIComponent(encodedToolName);
    return toolName && toolName.isWellFormed()
      ? { serverName, toolName }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The server and tool names `raw` spells as `mcp:<server>/<tool>`, the server
 * name trimmed as `mcp:` selection reads it, or undefined when `raw` is not
 * such a selector. Which tools it names is {@link selectMcpTools}'s answer.
 */
export function parseMcpToolSelector(
  raw: string
): Required<McpSelector> | undefined {
  if (!isMcpSelector(raw)) return undefined;
  const selector = parseMcpSelector(raw);
  return selector?.toolName === undefined
    ? undefined
    : { serverName: selector.serverName.trim(), toolName: selector.toolName };
}

/** A server name as `mcp:` selection compares it when it folds case. */
export function foldServerName(serverName: string): string {
  return serverName.toLowerCase();
}

/**
 * Which of `servers` the selector server name `serverName` means: the one
 * spelled exactly so when there is one, else every one equal to it with case
 * folded ({@link selectMcpTools}).
 */
export function mcpServerMatcher(
  servers: ReadonlySet<string>,
  serverName: string
): (name: string) => boolean {
  const name = serverName.trim();
  return servers.has(name)
    ? (candidate) => candidate === name
    : (candidate) => foldServerName(candidate) === foldServerName(name);
}

/**
 * The MCP tools `selectors` name. A selector's tool name must equal the
 * tool's; its server name is matched exactly when any tool's server spells
 * it so, else case-folded. Two live servers can differ only by case
 * (`normalizeServerName` keeps case), and a selector written as one of them
 * means that one; a selector written in neither case still finds the server
 * a user typed from memory. `foldCase` matches every case variant instead,
 * so what a denial covers cannot shrink when a case variant joins.
 */
export function selectMcpTools(
  tools: readonly FactoryTool[],
  selectors: readonly McpSelector[],
  { foldCase = false }: { foldCase?: boolean } = {}
): FactoryTool[] {
  const servers = new Set(
    tools.flatMap((tool) => tool.mcpIdentity?.serverName ?? [])
  );
  const selected = new Set<FactoryTool>();
  for (const selector of selectors) {
    const sameServer = mcpServerMatcher(
      foldCase ? new Set() : servers,
      selector.serverName
    );
    for (const tool of tools) {
      const identity = tool.mcpIdentity;
      if (
        identity &&
        sameServer(identity.serverName) &&
        (selector.toolName === undefined ||
          identity.toolName === selector.toolName)
      ) {
        selected.add(tool);
      }
    }
  }
  return tools.filter((tool) => selected.has(tool));
}

/**
 * The MCP tools the `mcp:` selector `raw` names ({@link selectMcpTools}),
 * none when it is malformed.
 */
export function resolveMcpSelector(
  raw: string,
  tools: readonly FactoryTool[],
  options: { foldCase?: boolean } = {}
): FactoryTool[] {
  const selector = parseMcpSelector(raw);
  return selector ? selectMcpTools(tools, [selector], options) : [];
}

/**
 * Reduce a user-configured MCP URL to origin + pathname for telemetry.
 * `URL.origin` drops userinfo, and query/hash are dropped because they can
 * embed tokens. Returns undefined when the value does not parse as a URL so a
 * malformed config string is never logged raw.
 * Set includePath to false for reports: path segments can contain credentials.
 */
export function redactMcpUrlForTelemetry(
  url: string,
  { includePath = true }: { includePath?: boolean } = {}
): string | undefined {
  try {
    const parsed = new URL(url);
    return includePath ? `${parsed.origin}${parsed.pathname}` : parsed.origin;
  } catch {
    return undefined;
  }
}

const MCP_TOOL_AUTH_ERROR_PATTERNS = [
  /\buser token not found or expired\b/i,
  /\binvalid access token\b/i,
  /\binvalid_token\b/i,
  /\b(?:access\s+)?token (?:is |has |was )?(?:expired|invalid|revoked|not found)\b/i,
  /\bauthentication (?:is )?(?:required|failed|expired)\b/i,
  /\b(?:401\s+)?unauthorized\b/i,
];

/**
 * Identifies authentication failures embedded in otherwise successful MCP responses.
 *
 * Use only on error results or thrown request errors from remote MCP servers.
 */
export function isLikelyMcpToolCallAuthFailure(message: string): boolean {
  return MCP_TOOL_AUTH_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * Classifies a failed stdio tool call first by the client's transport state,
 * then by the SDK's pre-send sentinel message.
 *
 * With the transport `attached` the error came from the server, whatever its
 * message says (`null`). The SDK's `Protocol._onclose` detaches the transport
 * before rejecting in-flight requests, and a request issued after that throws
 * `Error('Not connected')` before anything is written. That message proves
 * the call never reached the server (`'not_sent'`) only when no leg of it was
 * issued while the transport was attached (`sentWhileAttached`): an
 * `input_required` call is several requests, and a later leg refused after
 * the transport closed follows one the server already received. Anything
 * else may have reached it (`'in_flight'`).
 */
export function classifyClosedStdioTransport(
  error: unknown,
  transport: { attached: boolean; sentWhileAttached: boolean }
): ClosedStdioTransportPhase | null {
  if (transport.attached) return null;
  if (
    !transport.sentWhileAttached &&
    error instanceof Error &&
    error.message === 'Not connected'
  ) {
    return ClosedStdioTransportPhase.NotSent;
  }
  return ClosedStdioTransportPhase.InFlight;
}

// Bounds the cause walk so a cyclic chain cannot loop forever.
const MAX_CAUSE_DEPTH = 8;

/**
 * Why a tools/list failure was an invalid response, or undefined for any
 * other failure. Follows the `cause` chain, so a caller's own wrapping does
 * not hide it.
 */
export function getMcpToolListRejection(
  error: unknown
): McpToolListRejection | undefined {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (current instanceof McpInvalidToolListError) {
      return current.rejection;
    }
    if (!(current instanceof Error)) {
      return undefined;
    }
    current = current.cause;
  }
  return undefined;
}

/**
 * Final path segment of a configured stdio command. Absolute command paths
 * embed usernames/home dirs, so telemetry gets the executable basename only,
 * matching the process-identity guidance in the @factory/logging metadata
 * registry.
 */
export function mcpCommandBasename(command: string): string {
  const segments = command.split(/[\\/]/);
  return segments[segments.length - 1] || command;
}

/**
 * Build a resolver from a server name to its Script segment
 * (`tools.mcp.<server>`), unique across `serverNames`.
 */
export function buildServerSegmentResolver(
  serverNames: Iterable<string>
): (serverName: string) => string {
  const segments = allocateScriptPathSegments(serverNames);
  return (serverName) => segments.get(serverName)!;
}

/**
 * Configured servers whose names make their tools harder to address, each
 * group and each member in input order. `scriptPath` groups the servers whose
 * names give one plain Script segment, the segment each takes alone
 * ({@link buildServerSegmentResolver}): `my-server` and `my_server` both give
 * `my_server`. Among any of them registered together, every one but `keeper`,
 * the server that spells the segment, takes a suffixed segment.
 * Dependencies through suffixed segments do not join these groups. `caseFold`
 * groups names folded together by `mcp:` server selection and by plain tool
 * ids for shared tool names (`QA` and `qa`). Provider ids need no group:
 * `normalizeServerName` limits a configured name to characters the provider
 * rule keeps, and {@link allocateServerToolNames}
 * keeps whole provider ids distinct.
 */
export function findCollidingServerNames(serverNames: readonly string[]): {
  scriptPath: Array<{
    segment: string;
    names: string[];
    keeper: string | undefined;
  }>;
  caseFold: string[][];
} {
  const segmentOf = buildServerSegmentResolver(serverNames);
  const groups = (key: (name: string) => string) =>
    [...Map.groupBy(serverNames, key)].filter(([, names]) => names.length > 1);
  return {
    scriptPath: groups((name) => buildServerSegmentResolver([name])(name)).map(
      ([segment, names]) => ({
        segment,
        names,
        keeper: names.find((name) => segmentOf(name) === segment),
      })
    ),
    caseFold: groups(foldServerName).map(([, names]) => names),
  };
}

/**
 * Provider ids for every tool of every server in `servers`, allocated across
 * the whole set rather than per server: `my.server` and `my_server` both
 * sanitize to `my_server`, so allocating one server at a time publishes
 * `my_server___x` twice and dispatch then runs whichever registered first.
 * Each id lands in the map under its server and its raw tool name.
 */
export function allocateServerToolNames(
  servers: readonly ServerToolCatalog[]
): ReadonlyMap<string, ReadonlyMap<string, string>> {
  // Keyed apart from the raw name: `qa` + `b___c` and `qa___b` + `c` are two
  // pairs with one raw name, and the allocator must see both.
  const pairOf = new Map<string, { serverName: string; toolName: string }>();
  for (const { serverName, toolNames } of servers) {
    for (const toolName of toolNames) {
      pairOf.set(`${serverName}\0${toolName}`, { serverName, toolName });
    }
  }
  const rawNameOf = (qualified: string) => {
    const { serverName, toolName } = pairOf.get(qualified)!;
    return `${serverName}${MCP_TOOL_NAME_SEPARATOR}${toolName}`;
  };

  const allocated = allocateDistinctToolNames(pairOf.keys(), {
    sanitize: (qualified) => sanitizeToolNameForProvider(rawNameOf(qualified)),
    // A raw name the providers already accept keeps its id, so the sibling
    // that had to be sanitized is the one that moves.
    keepsOwnName: (qualified, llmId) => llmId === rawNameOf(qualified),
    seedOf: rawNameOf,
  });

  const byServer = new Map<string, Map<string, string>>();
  for (const [qualified, llmId] of allocated) {
    const { serverName, toolName } = pairOf.get(qualified)!;
    const toolsOfServer = byServer.get(serverName) ?? new Map<string, string>();
    toolsOfServer.set(toolName, llmId);
    byServer.set(serverName, toolsOfServer);
  }
  return byServer;
}

/**
 * A pair's names once {@link allocateServerToolNames} gave it its provider
 * id: that id, and the Claude Code name `mcp__<server>__<tool>` that hook
 * matchers accept as an exact name, when that name can mean this pair alone.
 * Only a pair whose provider id is its own {@link formatToolName} has one:
 * two pairs with one Claude Code name have one such id, and the allocator
 * gives each id to one pair. The name must also read back its server
 * ({@link parseClaudeCodeMcpToolName}), so it has no `___`, which every MCP
 * llmId keeps (configured server names are at most 32 characters, and llmId
 * truncation keeps the first 55). Tools of a server named with `__` or
 * with `_` at either end, and tools whose sanitized name starts with `_` or
 * has `___`, are named by their llmId alone.
 */
function toolNamesFor(
  serverName: string,
  toolName: string,
  llmId: string
): McpToolNames {
  if (llmId !== formatToolName(serverName, toolName)) {
    return { llmId };
  }
  const claudeCodeName = sanitizeToolNameForProvider(
    `${CLAUDE_CODE_MCP_TOOL_NAME_PREFIX}${serverName}${CLAUDE_CODE_MCP_TOOL_NAME_SEPARATOR}${toolName}`,
    Number.POSITIVE_INFINITY
  );
  return parseClaudeCodeMcpToolName(claudeCodeName)?.serverName === serverName
    ? { llmId, claudeCodeName }
    : { llmId };
}

/**
 * The registry id a server/tool pair spells. It is the pair's id while no
 * other live pair spells the same one, and the identifier that selects every
 * pair spelling it (`--enabled-tools`, `--disabled-tools`, session settings).
 */
export function formatToolId(serverName: string, toolName: string): string {
  return `mcp_${serverName}_${toolName}`;
}

/**
 * Registry ids for every tool of every server in `servers`. A pair keeps the
 * id it spells ({@link formatToolId}) unless another live pair spells the
 * same one, case-folded as selection folds identifiers: the spelling is
 * ambiguous where a name holds `_` (`qa` + `a_b` and `qa_a` + `b` both spell
 * `mcp_qa_a_b`), and no pair has a better claim to it than the other, so
 * every pair sharing a spelling takes its {@link formatMcpSelector} as its
 * id and the bare spelling names them all. That id is a function of the
 * pair alone, so joining or leaving servers move only the pairs whose
 * spelling they share, and no name of any tool can equal it: `mcp:` is not
 * a spelling's `mcp_`, and `:` and `/` are outside every provider id.
 */
export function allocateServerToolIds(
  servers: readonly ServerToolCatalog[]
): ReadonlyMap<string, ReadonlyMap<string, string>> {
  const spellers = new Map<string, number>();
  for (const { serverName, toolNames } of servers) {
    for (const toolName of new Set(toolNames)) {
      const spelling = formatToolId(serverName, toolName).toLowerCase();
      spellers.set(spelling, (spellers.get(spelling) ?? 0) + 1);
    }
  }

  const byServer = new Map<string, Map<string, string>>();
  for (const { serverName, toolNames } of servers) {
    const toolsOfServer = byServer.get(serverName) ?? new Map<string, string>();
    for (const toolName of toolNames) {
      const spelling = formatToolId(serverName, toolName);
      toolsOfServer.set(
        toolName,
        spellers.get(spelling.toLowerCase()) === 1
          ? spelling
          : formatMcpSelector(serverName, toolName)
      );
    }
    byServer.set(serverName, toolsOfServer);
  }
  return byServer;
}

/**
 * An MCP tool's input schema as a Factory input schema. MCP lets a tool omit
 * `properties`, which the provider request requires.
 */
export function toInputJsonSchema({
  properties,
  ...inputSchema
}: McpTool['inputSchema']): InputJSONSchema {
  return { ...inputSchema, properties: properties ?? {} };
}

/**
 * One server's slice of {@link allocateServerToolNames}, as a lookup by raw
 * tool name. Keyed by name because the allocation iterates names in its own
 * order, so pairing it with a tool list by position would misalign them.
 */
function serverToolNameLookup(
  llmIds: ReadonlyMap<string, ReadonlyMap<string, string>>,
  serverName: string
): (toolName: string) => string {
  const toolsOfServer = llmIds.get(serverName);
  return (toolName) => toolsOfServer!.get(toolName)!;
}

/** Whether `listing` would register exactly what `registration` holds. */
function registersAsBefore(
  registration: McpServerRegistration,
  listing: McpToolListing
): boolean {
  return (
    registration.seeded === listing.seeded &&
    isDeepStrictEqual(registration.tools, listing.tools)
  );
}

/**
 * Whether every listing of `joining` names the tools its server already
 * registered, in order. Names are allocated from the live set's server/tool
 * pairs alone, so such a batch moves no name: a reconnect or a refresh that
 * only redefines tools.
 */
function keepsLiveSet(
  registered: ReadonlyMap<string, McpServerRegistration>,
  joining: ReadonlyMap<string, McpToolListing>
): boolean {
  return (
    joining.size > 0 &&
    [...joining].every(([serverName, { tools }]) => {
      const previous = registered.get(serverName);
      return (
        previous !== undefined &&
        previous.tools.length === tools.length &&
        previous.tools.every(({ name }, index) => name === tools[index]!.name)
      );
    })
  );
}

/**
 * The registrations a catalog change moves, and what each joining server
 * registers as. Script segments, registry ids, and provider ids are a
 * function of the live set alone: a joining server can take a name a
 * registered one held (two pairs spelling one registry id, two servers
 * sanitizing to one segment) and a leaving server hands one back, so joins
 * and leaves both plan over the whole set. Every listing of one batch joins
 * in the same plan, so a bulk listing allocates once rather than once per
 * server, and a server another join of the batch moves registers once, at
 * its final names. A batch that keeps the live set ({@link keepsLiveSet})
 * moves no name, so it skips the allocation and re-registers each server
 * whose tools or seeded state changed at the names it holds. A registered
 * server holds its names when its segment and every tool's ids resolve to
 * what it published; a joining server registers when it is new, its tools or
 * seeded state changed, or its names moved.
 * Re-registering moves a server's tools to the end of the registry, which
 * reorders the model's tools and breaks its prompt cache, so an unchanged
 * registration is left out of the plan. `release` names every server whose
 * old registration goes before any new one is made: a moved server's old ids
 * can be ones another server now takes.
 */
export function planServerRegistrations(
  registered: ReadonlyMap<string, McpServerRegistration>,
  joining: ReadonlyMap<string, McpToolListing> = new Map()
): { release: string[]; register: McpServerRegistrationPlan[] } {
  if (keepsLiveSet(registered, joining)) {
    const register = [...joining].flatMap(([serverName, listing]) => {
      const previous = registered.get(serverName)!;
      if (registersAsBefore(previous, listing)) {
        return [];
      }
      const names = new Map(
        previous.tools.map(({ name }, index) => [
          name,
          {
            id: previous.toolIds[index]!,
            ...toolNamesFor(serverName, name, previous.llmIds[index]!),
          },
        ])
      );
      return [
        {
          serverName,
          serverSegment: previous.serverSegment,
          listing,
          namesFor: (toolName: string) => names.get(toolName)!,
        },
      ];
    });
    return { release: register.map(({ serverName }) => serverName), register };
  }
  const others = [...registered].filter(([name]) => !joining.has(name));
  const segmentFor = buildServerSegmentResolver([
    ...others.map(([name]) => name),
    ...joining.keys(),
  ]);
  const catalogOf = (
    serverName: string,
    { tools }: McpToolListing
  ): ServerToolCatalog => ({
    serverName,
    toolNames: tools.map((tool) => tool.name),
  });
  const catalog = [
    ...[...joining].map(([name, listing]) => catalogOf(name, listing)),
    ...others.map(([name, registration]) => catalogOf(name, registration)),
  ];
  const ids = allocateServerToolIds(catalog);
  const llmIds = allocateServerToolNames(catalog);
  const planFor = (
    serverName: string,
    listing: McpToolListing
  ): McpServerRegistrationPlan => {
    const idFor = serverToolNameLookup(ids, serverName);
    const llmIdFor = serverToolNameLookup(llmIds, serverName);
    return {
      serverName,
      serverSegment: segmentFor(serverName),
      listing,
      namesFor: (toolName) => ({
        id: idFor(toolName),
        ...toolNamesFor(serverName, toolName, llmIdFor(toolName)),
      }),
    };
  };
  const holdsNames = (
    serverName: string,
    registration: McpServerRegistration
  ): boolean => {
    const { serverSegment, namesFor } = planFor(serverName, registration);
    return (
      registration.serverSegment === serverSegment &&
      registration.tools.every(({ name }, index) => {
        const { id, llmId } = namesFor(name);
        return (
          id === registration.toolIds[index] &&
          llmId === registration.llmIds[index]
        );
      })
    );
  };

  const moved = others.filter(
    ([name, registration]) => !holdsNames(name, registration)
  );
  const replaced: string[] = [];
  const joiningPlans: McpServerRegistrationPlan[] = [];
  for (const [serverName, listing] of joining) {
    const previous = registered.get(serverName);
    if (
      previous &&
      registersAsBefore(previous, listing) &&
      holdsNames(serverName, previous)
    ) {
      continue;
    }
    if (previous) {
      replaced.push(serverName);
    }
    joiningPlans.push(planFor(serverName, listing));
  }
  return {
    release: [...moved.map(([name]) => name), ...replaced],
    register: [
      ...joiningPlans,
      ...moved.map(([name, registration]) => planFor(name, registration)),
    ],
  };
}

/**
 * Build a resolver from a raw tool name to its Script segment, unique across
 * that server's tools (`tools.mcp.<server>.<segment>`).
 *
 * Segments scope to one server: the full path already carries the server's
 * own segment, so two servers may each name a tool `get_issue`. MCP tool names
 * may contain characters a Script identifier cannot (the MCP spec recommends
 * allowing `.`), so names are sanitized, and only names whose sanitized forms
 * collide are hash-suffixed, seeded with the tool's raw provider name so one
 * tool carries one hash across both names.
 */
export function buildServerToolSegmentResolver(
  serverName: string,
  toolNames: Iterable<string>
): (toolName: string) => string {
  const segments = allocateScriptPathSegments(
    toolNames,
    (toolName) => `${serverName}${MCP_TOOL_NAME_SEPARATOR}${toolName}`
  );
  return (toolName) => segments.get(toolName)!;
}

/**
 * Waits for shared work on behalf of one caller, rejecting with the signal's
 * reason as soon as that caller is aborted (the same rejection the SDK gives
 * an aborted request, so post-abort error mapping applies unchanged). The
 * work itself keeps running for everyone else waiting on it.
 */
export async function settleUnlessAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined
): Promise<T> {
  if (!signal) {
    return await work;
  }
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

const MCP_INPUT_KIND_BY_REQUEST_METHOD: Readonly<Record<string, McpInputKind>> =
  {
    'elicitation/create': McpInputKind.Elicitation,
    'sampling/createMessage': McpInputKind.Sampling,
    'roots/list': McpInputKind.Roots,
  };

const MCP_INPUT_KINDS: ReadonlySet<string> = new Set(
  Object.values(McpInputKind)
);

function inputRequiredError(
  serverName: string,
  method: string,
  inputKinds: readonly McpInputKind[],
  cause: unknown
): MetaError {
  return new MetaError(
    `The MCP server needs client input (${inputKinds.join(', ')}) to complete ${method}, which Droid does not support yet`,
    { name: serverName, method, cause }
  );
}

function dataField(data: unknown, key: string): unknown {
  return typeof data === 'object' && data !== null
    ? Reflect.get(data, key)
    : undefined;
}

/**
 * Explains a failed `method` call that needed client input (elicitation,
 * sampling, or roots), which Droid does not provide yet, or returns
 * undefined for every other error:
 * - a compliant server rejects up front with -32021 naming the input
 *   capabilities it requires;
 * - a server that sends an embedded input request anyway hits the SDK's
 *   missing-handler error;
 * - continuations past the round cap hit the SDK's round limit.
 * A malformed `input_required` result stays the SDK's `InvalidResult`.
 */
export function toMcpInputRequiredError(
  error: unknown,
  serverName: string,
  method: string
): MetaError | undefined {
  if (
    error instanceof ProtocolError &&
    error.code === ProtocolErrorCode.MissingRequiredClientCapability
  ) {
    const required = dataField(error.data, 'requiredCapabilities');
    const inputKinds =
      typeof required === 'object' && required !== null
        ? Object.keys(required).filter((kind): kind is McpInputKind =>
            MCP_INPUT_KINDS.has(kind)
          )
        : [];
    return inputKinds.length > 0
      ? inputRequiredError(serverName, method, inputKinds, error)
      : undefined;
  }
  if (!(error instanceof SdkError)) {
    return undefined;
  }
  if (error.code === SdkErrorCode.CapabilityNotSupported) {
    // Only the SDK's embedded-request dispatch reports an `inputRequests`
    // key; a server capability the client asserted locally carries none.
    const inputMethod = dataField(error.data, 'method');
    const inputKind =
      typeof dataField(error.data, 'key') === 'string' &&
      typeof inputMethod === 'string'
        ? MCP_INPUT_KIND_BY_REQUEST_METHOD[inputMethod]
        : undefined;
    return inputKind
      ? inputRequiredError(serverName, method, [inputKind], error)
      : undefined;
  }
  if (error.code === SdkErrorCode.InputRequiredRoundsExceeded) {
    // Continuations past the round cap are abandoned, not retried forever.
    const rounds = dataField(error.data, 'rounds');
    const maxRounds =
      typeof rounds === 'number' ? rounds : MCP_INPUT_REQUIRED_MAX_ROUNDS;
    return new MetaError(
      `The MCP server did not complete ${method} within ${maxRounds} continuation rounds`,
      { name: serverName, method, cause: error }
    );
  }
  return undefined;
}

// Each running deadline's lift, by the signal its requests take. The SDK
// hands that signal to every leg of a request, so whichever leg learns the
// work has no total budget can reach the lift.
const deadlineLifts = new WeakMap<AbortSignal, () => void>();

/**
 * Ends the total budget of the `withMcpRequestDeadline` run whose requests
 * take `signal`. Each request keeps its own `timeout`, and the caller's
 * signal still aborts.
 */
export function liftMcpRequestDeadline(signal: AbortSignal | undefined): void {
  if (signal) deadlineLifts.get(signal)?.();
}

/**
 * Runs SDK requests under one deadline. The SDK's `timeout` and
 * `maxTotalTimeout` bound each request on its own, so work spanning several
 * requests (a paginated listing, a lenient re-request, a recovery that
 * relists and retries, `input_required` continuations) also gets an abort
 * signal that keeps the total budget; every request `run` sends takes
 * `request` as its options. The deadline's reason is the SDK's own timeout
 * error, which it rethrows as is, so callers see the usual `RequestTimeout`.
 * The SDK reports an abort of the caller's `signal` as a request timeout
 * too, so that abort rejects with the signal's reason instead; any other
 * failure goes through `mapError`. `liftMcpRequestDeadline` ends the total
 * budget early.
 */
export async function withMcpRequestDeadline<T>(
  {
    timeoutMs,
    signal,
    mapError,
  }: {
    timeoutMs: number;
    signal?: AbortSignal;
    mapError?: (error: unknown) => unknown;
  },
  run: (request: McpDeadlineRequestOptions) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  const expire = () => {
    controller.abort(
      new SdkError(SdkErrorCode.RequestTimeout, 'Request timed out', {
        timeout: timeoutMs,
      })
    );
  };
  const timer = timeoutMs > 0 ? setTimeout(expire, timeoutMs) : undefined;
  try {
    if (timeoutMs <= 0) expire();
    controller.signal.throwIfAborted();
    const requestSignal = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    deadlineLifts.set(requestSignal, () => clearTimeout(timer));
    return await run({
      timeout: timeoutMs,
      maxTotalTimeout: timeoutMs,
      signal: requestSignal,
    });
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason;
    }
    throw mapError ? mapError(error) : error;
  } finally {
    clearTimeout(timer);
  }
}
