import { ToolSearchPhase } from '@factory/droid-core/llms/client/enums';
import {
  CATALOG_GIF_ROUTING_GUIDANCE,
  CATALOG_SVG_ROUTING_GUIDANCE,
  FACTORY_DOCS_PAGES,
  offersSvgOutput,
  sendInboxMessageCliTool,
} from '@factory/droid-core/tools/definitions';
import {
  SCRIPT_ENTRY_LISTING_WORDING,
  TOOL_NAME_LISTING_WORDING,
} from '@factory/droid-core/tools/definitions/cli/constants';
import { claimScriptPaths } from '@factory/droid-core/tools/utils';
import {
  CONNECTOR_SCRIPT_PATH_ROOT,
  MCP_SCRIPT_PATH_ROOT,
} from '@factory/droid-core/tools/utils/constants';
import {
  SYSTEM_REMINDER_START,
  SYSTEM_REMINDER_END,
} from '@factory/droid-sdk-core/protocol/droid';
import { MessageContentBlockType } from '@factory/droid-sdk-core/protocol/sessionV2';
import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';
import {
  MCP_TOOL_NAME_SEPARATOR,
  TOOL_LLM_ID_CONNECT_APP,
  TOOL_LLM_ID_FETCH_URL,
  TOOL_LLM_ID_GENERATE_IMAGE,
  TOOL_LLM_ID_WEB_SEARCH,
} from '@factory/droid-sdk-core/protocol/tools';
import { getCustomerPremOrigin } from '@factory/runtime/auth';
import { approxTokensFromChars } from '@factory/utils/llm';

import type {
  CatalogSnapshotCompleteness,
  CatalogSpelling,
  CatalogToolDescriptor,
  ListedTool,
  UnifiedCatalogAnnouncement,
} from '@/agent/types';
import { getRuntimeAuthConfig } from '@/environment';
import {
  TODO_COMPLETION_REMINDER,
  TODO_WRITE_NOT_CALLED_REMINDER,
} from '@/hooks/constants';
import { parseConnectorToolName } from '@/tools/executors/client/connectors/connector-name';
import {
  CONNECT_APP_FALLBACK_RULE,
  CONNECT_APP_UNLISTED_APP_RULE,
  SCRIPT_DEFERRED_TOOLS_REMINDER_SENTINEL,
  SCRIPT_UNIFIED_TOOLS_DELTA_REMINDER_SENTINEL,
  SCRIPT_UNIFIED_TOOLS_REMINDER_SENTINEL,
  UNIFIED_TOOLS_DELTA_REMINDER_SENTINEL,
  UNIFIED_TOOLS_REMINDER_SENTINEL,
} from '@/tools/executors/client/connectors/constants';
import { toSafeReminderLine } from '@/utils/escapeUserMessageSystemTags';
import {
  canonicalizeAnnouncedSet,
  formatAnnouncedSetLine,
  isReminderWithSentinel,
  isStandaloneSystemReminder,
  isTrustedReminderMessage,
  parseAnnouncedSetLine,
  reminderTextsMatching,
} from '@/utils/systemReminderUtils';
import { isToolNameAvailableOnExecutionSurface } from '@/utils/toolAvailability';
import { ToolExecutionSurface } from '@/utils/toolAvailability/enums';
import type { ToolExecutionSurfacePolicy } from '@/utils/toolAvailability/types';
import type { AnnouncedSetSentinels } from '@/utils/types';

import type {
  MidConversationToolChangesToolCatalog,
  ToolSearchMetricsMetadata,
} from '@factory/droid-core/llms/client/types';
import type { ToolListingWording } from '@factory/droid-core/tools/definitions/cli';
import type {
  LLMToolSpec,
  LLMToolDescriptor,
  ScriptPath,
} from '@factory/droid-core/tools/types';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

const TOOL_SEARCH_NAME = 'ToolSearch';
const INBOX_MESSAGE_TOOL_NAME = sendInboxMessageCliTool.llmId;

/** The object a Script calls its tools on. */
const SCRIPT_TOOLS_OBJECT = 'tools';

function getMcpServerName(toolName: string): string {
  const separatorIndex = toolName.indexOf(MCP_TOOL_NAME_SEPARATOR);
  if (separatorIndex <= 0) {
    return '';
  }

  return toolName.slice(0, separatorIndex);
}

/** The MCP server or connected app a listed catalog entry belongs to. */
interface CatalogEntryOwner {
  source: 'mcp' | 'connector';
  /** What every entry of this owner, and no other entry, opens with. */
  prefix: string;
}

/**
 * The owner of a tool by its Direct name ("linear___" for an MCP server's
 * tools, "github__" for a connected app's), or null for local tools. MCP is
 * tested first, so a connector prefix ("linear__") can never swallow the
 * same-named MCP server's tools ("linear___...").
 */
function directEntryOwner(toolName: string): CatalogEntryOwner | null {
  const mcpServerName = getMcpServerName(toolName);
  if (mcpServerName !== '') {
    return {
      source: 'mcp',
      prefix: `${mcpServerName}${MCP_TOOL_NAME_SEPARATOR}`,
    };
  }
  const connectorName = parseConnectorToolName(toolName);
  if (connectorName !== null) {
    return { source: 'connector', prefix: `${connectorName.app}__` };
  }
  return null;
}

function directEntries<Tool extends ListedTool>(
  catalog: readonly Tool[]
): Map<Tool, string> {
  return new Map(catalog.map((tool) => [tool, tool.spec.name]));
}

/**
 * The path a Script binds each tool of `catalog` at, claimed over every tool
 * `policy` admits to the Script surface: the one derivation the listing and
 * the binder both read, so a listed path is the path a program calls.
 */
export function scriptSurfacePaths<Tool extends ListedTool>(
  catalog: readonly Tool[],
  policy: ToolExecutionSurfacePolicy
): Map<Tool, ScriptPath> {
  return claimScriptPaths(
    catalog.filter((tool) =>
      isToolNameAvailableOnExecutionSurface({
        toolName: tool.spec.name,
        surface: ToolExecutionSurface.Script,
        policy,
      })
    )
  );
}

/**
 * A Script entry is the text a program writes to call the tool: `tools.` and
 * the path the binder gives it. A tool Script mode keeps at top level is
 * listed by its name, as it is called there. A tool Script cannot bind and
 * does not keep at top level cannot be called, so it has no entry.
 */
function scriptEntries<Tool extends ListedTool>(
  catalog: readonly Tool[],
  policy: ToolExecutionSurfacePolicy
): Map<Tool, string> {
  const paths = scriptSurfacePaths(catalog, policy);
  const entries = new Map<Tool, string>();
  for (const tool of catalog) {
    const path = paths.get(tool);
    if (path !== undefined) {
      entries.set(tool, [SCRIPT_TOOLS_OBJECT, ...path].join('.'));
    } else if (
      isToolNameAvailableOnExecutionSurface({
        toolName: tool.spec.name,
        surface: ToolExecutionSurface.Direct,
        policy,
      })
    ) {
      entries.set(tool, tool.spec.name);
    }
  }
  return entries;
}

/** The segments of a `tools.<path>` entry after `tools`, or null for a top-level entry. */
function scriptEntryPath(entry: string): string[] | null {
  const [object, ...path] = entry.split('.');
  return object === SCRIPT_TOOLS_OBJECT && path.length > 0 ? path : null;
}

/** Where an owned Script tool comes from, by the root its path opens with. */
const SCRIPT_OWNER_SOURCES: ReadonlyMap<string, CatalogEntryOwner['source']> =
  new Map([
    [MCP_SCRIPT_PATH_ROOT, 'mcp'],
    [CONNECTOR_SCRIPT_PATH_ROOT, 'connector'],
  ]);

function scriptEntryOwner(entry: string): CatalogEntryOwner | null {
  const [root = '', owner, ...tool] = scriptEntryPath(entry) ?? [];
  const source = SCRIPT_OWNER_SOURCES.get(root);
  return source && tool.length > 0
    ? { source, prefix: `${SCRIPT_TOOLS_OBJECT}.${root}.${owner}.` }
    : null;
}

/**
 * What keyword search scores of a Script entry, or of a query term spelled
 * like one: the text after `tools.`, less a source root (`mcp.`, `app.`),
 * which would otherwise be a word of every such tool. A command group such
 * as `computer` stays, because it says what the tool does. Roots match in
 * any case.
 */
function scriptEntrySearchText(text: string): string {
  const [object = '', ...path] = text.split('.');
  if (object.toLowerCase() !== SCRIPT_TOOLS_OBJECT) return text;
  const segments = path.filter(Boolean);
  return (
    SCRIPT_OWNER_SOURCES.has(segments[0]?.toLowerCase() ?? '')
      ? segments.slice(1)
      : segments
  ).join('.');
}

export function hasDeferredToolDescriptors(
  tools: LLMToolDescriptor[]
): boolean {
  return tools.some((tool) => tool.deferred);
}

export function selectCoreToolsForDeferredState<T extends { name: string }>(
  coreTools: T[],
  hasDeferredTools: boolean
): T[] {
  if (hasDeferredTools) {
    return coreTools;
  }

  return coreTools.filter((tool) => tool.name !== TOOL_SEARCH_NAME);
}

/**
 * Partition tool descriptors into exposed (sent to LLM with full schema)
 * and hidden (deferred — listed in system reminder only).
 *
 * `loaded` holds selectors: a deferred tool whose selector is in it is
 * promoted out of the deferred set. A load therefore stays with the tool it
 * was made for when another tool takes over its name.
 *
 * `exposed` returns bare {@link LLMToolSpec} objects — the `deferred`
 * metadata is stripped so it can never leak to provider APIs.
 */
export function partitionDeferredTools(
  tools: CatalogToolDescriptor[],
  loaded: ReadonlySet<string>
): {
  exposed: LLMToolSpec[];
  core: LLMToolSpec[];
  loadedDeferred: LLMToolSpec[];
  hidden: CatalogToolDescriptor[];
} {
  const core: LLMToolSpec[] = [];
  const hidden: CatalogToolDescriptor[] = [];
  const loadedDeferredBySelector = new Map<string, LLMToolSpec>();

  for (const tool of tools) {
    if (tool.deferred) {
      if (loaded.has(tool.selector)) {
        loadedDeferredBySelector.set(tool.selector, tool.spec);
      } else {
        hidden.push(tool);
      }
    } else {
      core.push(tool.spec);
    }
  }

  // Order loaded deferred tools by load order (the `loaded` Set preserves
  // insertion order) so a newly loaded tool is always appended at the end.
  // This keeps the exposed tool array append-only across turns, which is
  // required for Anthropic prompt-cache reuse — registry order would insert a
  // newly loaded tool mid-array and invalidate the cached tool prefix.
  const loadedDeferred: LLMToolSpec[] = [];
  for (const selector of loaded) {
    const spec = loadedDeferredBySelector.get(selector);
    if (spec) {
      loadedDeferred.push(spec);
    }
  }

  return {
    exposed: [...core, ...loadedDeferred],
    core,
    loadedDeferred,
    hidden,
  };
}

function estimateToolTokens(tools: LLMToolSpec[]): number {
  return tools.length === 0
    ? 0
    : approxTokensFromChars(JSON.stringify(tools).length);
}

/**
 * Request-independent derivations of one catalog array, keyed by identity.
 * The turn context serves the same catalog array to every request of a turn,
 * so the full-catalog serialization behind the baseline token estimate and
 * the deferred-tools reminder run once per catalog instead of once per send.
 */
interface CatalogDerivations {
  baselineToolSchemaTokens?: number;
  /** By the surface policy the reminder was built for. */
  deferredToolsReminders?: Map<string, string>;
}

const catalogDerivations = new WeakMap<
  readonly LLMToolDescriptor[],
  CatalogDerivations
>();

function catalogDerivationsOf(
  allTools: readonly LLMToolDescriptor[]
): CatalogDerivations {
  let derivations = catalogDerivations.get(allTools);
  if (derivations === undefined) {
    derivations = {};
    catalogDerivations.set(allTools, derivations);
  }
  return derivations;
}

function baselineToolSchemaTokensOf(allTools: LLMToolDescriptor[]): number {
  const derivations = catalogDerivationsOf(allTools);
  derivations.baselineToolSchemaTokens ??= estimateToolTokens(
    allTools
      .map((tool) => tool.spec)
      .filter((tool) => tool.name !== TOOL_SEARCH_NAME)
  );
  return derivations.baselineToolSchemaTokens;
}

function getToolSearchPhase(loadedDeferredToolCount: number): ToolSearchPhase {
  return loadedDeferredToolCount > 0
    ? ToolSearchPhase.PostToolSearch
    : ToolSearchPhase.PreToolSearch;
}

export function buildToolSearchMetricsMetadata({
  allTools,
  exposedTools,
  hiddenTools,
  loadedDeferredTools,
  deferredToolsReminder,
}: {
  allTools: LLMToolDescriptor[];
  exposedTools: LLMToolSpec[];
  hiddenTools: LLMToolDescriptor[];
  loadedDeferredTools: LLMToolSpec[];
  deferredToolsReminder: string;
}): ToolSearchMetricsMetadata {
  const baselineToolSchemaTokens = baselineToolSchemaTokensOf(allTools);
  const exposedToolSchemaTokens = estimateToolTokens(exposedTools);
  const deferredReminderTokens = approxTokensFromChars(
    deferredToolsReminder.length
  );
  const estimatedNetToolContextTokens =
    exposedToolSchemaTokens + deferredReminderTokens;

  return {
    mcpToolSearchEnabled: true,
    toolSearchPhase: getToolSearchPhase(loadedDeferredTools.length),
    baselineToolSchemaTokens,
    exposedToolSchemaTokens,
    deferredReminderTokens,
    estimatedNetToolContextTokens,
    estimatedTokensSaved:
      baselineToolSchemaTokens - estimatedNetToolContextTokens,
    exposedToolCount: exposedTools.length,
    hiddenToolCount: hiddenTools.length,
    loadedDeferredToolCount: loadedDeferredTools.length,
  };
}

/**
 * Shared "IMPORTANT: load the tool instead of routing around it" block. Each
 * example names a tool, so an example is emitted only when that tool is in
 * the catalog; the trailing noun (`MCP tool` vs `MCP/connector tool`) is the
 * one wording difference between the deferred and unified reminders.
 */
function buildRoutingImportantBlock(
  allTools: LLMToolDescriptor[],
  unloadedToolNoun: string
): string {
  const names = new Set(allTools.map((tool) => tool.spec.name));
  const hasRemoteTools = allTools.some(
    (tool) => directEntryOwner(tool.spec.name) !== null
  );
  const examples = [
    names.has(TOOL_LLM_ID_FETCH_URL) &&
      (getCustomerPremOrigin(getRuntimeAuthConfig())
        ? `FetchUrl instead of \`curl/wget/gh pr view\` for ${FACTORY_DOCS_PAGES}`
        : 'FetchUrl instead of `curl/wget/gh pr view`'),
    names.has(TOOL_LLM_ID_WEB_SEARCH) &&
      'WebSearch instead of Execute `gh search` or scraping search engines',
    hasRemoteTools &&
      `the corresponding ${unloadedToolNoun} instead of Execute \`curl\` against an MCP endpoint`,
  ].filter((example) => example !== false);
  const lead =
    'IMPORTANT: When the task matches a listed tool, load and use it rather than routing around it using Execute.';
  return examples.length === 0
    ? lead
    : `${lead} Examples: ${examples.join(', ')}.`;
}

/**
 * The inbox-message paragraph, present only when the tool is in the catalog.
 * The tool is deferred, so the reminder is the one place the model learns
 * when a message is due before it has loaded the description: on request,
 * and on its own initiative when the user may not be watching.
 */
function buildInboxMessageGuidance(allTools: LLMToolDescriptor[]): string {
  if (!allTools.some((tool) => tool.spec.name === INBOX_MESSAGE_TOOL_NAME)) {
    return '';
  }
  return `

${INBOX_MESSAGE_TOOL_NAME} sends a message to the Factory Inbox of the user you are working for, or of other members of their organization: load it (not Execute \`mail\`/\`sendmail\`) when the user asks to be notified, emailed, alerted, or told about something, unless they name another channel (Slack, Teams, a connector), and on your own initiative when you have something they should see and may not be watching for. Send one message per event, and do not duplicate what already reaches the inbox on its own: an AskUser question, a permission request, a session or workstream finishing, or a review request.`;
}

/**
 * The image-generation paragraph, present only when the tool is in the
 * catalog. The tool is deferred and ToolSearch matches names only, so the
 * reminder is the one place the model learns what counts as image generation
 * (a GIF, a request that never says "image") before it has loaded the
 * description. The GIF and SVG sentences follow the advertised schema, which
 * carries `animation` and the "svg" output type only when an allowed image
 * model supports them.
 */
function buildImageGenerationGuidance(allTools: LLMToolDescriptor[]): string {
  const tool = allTools.find(
    ({ spec }) => spec.name === TOOL_LLM_ID_GENERATE_IMAGE
  );
  if (!tool) {
    return '';
  }
  const { properties } = tool.spec.input_schema;
  const animation = 'animation' in properties;
  const svg = offersSvgOutput(tool.spec.input_schema);
  return `

${TOOL_LLM_ID_GENERATE_IMAGE} creates new artwork from a description (an illustration, logo, icon, mockup, banner, cover${animation ? ', or short looping animated GIF' : ''}) and edits an existing image: load it when the user asks you to make one, whether or not they say "image".${animation ? ` ${CATALOG_GIF_ROUTING_GUIDANCE}` : ''}${svg ? ` ${CATALOG_SVG_ROUTING_GUIDANCE}` : ''}`;
}
const DEFERRED_TOOLS_REMINDER_LEAD =
  'The tools listed below are available in this environment, but their schemas may be omitted from the current tool list to save context.';

/** The line after the first line of every unified catalog baseline. */
const UNIFIED_CATALOG_INTRO = `${DEFERRED_TOOLS_REMINDER_LEAD} The list is unified (native tools, MCP server tools, and tools from third-party connectors the user has connected); load and call them all the same way.`;

/**
 * The catalog passage that says what ToolSearch's query takes, in the words
 * of the listing below it.
 */
function selectOrKeywordGuidance({ one, many }: ToolListingWording): string {
  return `pass query "select:<${one}>[,<${one}>...]" with the exact ${many} listed below, or pass keywords (e.g. "linear issue") that match words in tool ${many} and auto-load the best matches.`;
}

/**
 * How one tool execution mode writes the deferred tools catalog: the first
 * lines its reminders open with, the entry it lists each tool by, and the
 * passages that tell the model how to load and call a listed tool there. In
 * Script mode ToolSearch and ConnectApp are bound only inside Script, so its
 * passages must not read as top-level calls: some OpenAI-compatible servers
 * silently drop calls to tools missing from the request, leaving a
 * thinking-only reply, and others return them as plain text.
 *
 * Each mode keeps its own append-only ledger of catalog reminders ({@link
 * catalogLedgerOf}), a request carries only its own mode's blocks, and no
 * block is ever reworded into the other mode's vocabulary.
 */
interface CatalogVocabulary {
  /**
   * First lines of the unified catalog's baseline ("status": the entries are
   * in the body listing) and of its updates (removals ride the line as
   * canonical JSON; a bare line means no removals).
   */
  ledger: AnnouncedSetSentinels;
  /** What the listing opens with when the unified catalog is off. */
  listingOpening: string;
  wording: ToolListingWording;
  toolLoading: string;
  omittedTool: string;
  connectAppCall: string;
  entries<Tool extends ListedTool>(
    catalog: readonly Tool[],
    policy: ToolExecutionSurfacePolicy
  ): Map<Tool, string>;
  /**
   * The one reader of an entry's origin, for grouping, whole-owner removals
   * and vouching for absence: null for a tool that ships with the CLI.
   */
  ownerOf(entry: string): CatalogEntryOwner | null;
  searchText(text: string): string;
  /** The sentence of an update that says every tool of `owner` is gone. */
  describeOwnerRemoval(owner: CatalogEntryOwner): string;
}

/**
 * How the Script catalog's loading passage has opened since it first differed
 * from the Direct one; before that, both modes wrote the Direct passage.
 */
const SCRIPT_TOOL_LOADING_LEAD = `Load a listed tool by calling \`${SCRIPT_TOOLS_OBJECT}.ToolSearch\` inside a Script:`;

const CATALOG_VOCABULARY: Record<ToolExecutionMode, CatalogVocabulary> = {
  [ToolExecutionMode.DirectOnly]: {
    ledger: {
      status: UNIFIED_TOOLS_REMINDER_SENTINEL,
      update: UNIFIED_TOOLS_DELTA_REMINDER_SENTINEL,
    },
    listingOpening: DEFERRED_TOOLS_REMINDER_LEAD,
    wording: TOOL_NAME_LISTING_WORDING,
    toolLoading: `Load a listed tool with ToolSearch: ${selectOrKeywordGuidance(TOOL_NAME_LISTING_WORDING)}`,
    omittedTool:
      'Do not call an omitted tool directly (it fails with InputValidationError)',
    connectAppCall:
      'call ConnectApp with no arguments to see which connectors this organization can connect. If that app is offered, call ConnectApp with app="<slug>"',
    entries: directEntries,
    ownerOf: directEntryOwner,
    searchText: (entry) => entry,
    describeOwnerRemoval: ({ source, prefix }) => {
      const availability = `all of its tools (names starting with "${prefix}") are no longer available in this environment.`;
      return source === 'mcp'
        ? `MCP server "${prefix.slice(0, -MCP_TOOL_NAME_SEPARATOR.length)}" disconnected or was disabled, so ${availability}`
        : `Connected app "${prefix.slice(0, -2)}" was disconnected, so ${availability}`;
    },
  },
  [ToolExecutionMode.ScriptOnly]: {
    ledger: {
      status: SCRIPT_UNIFIED_TOOLS_REMINDER_SENTINEL,
      update: SCRIPT_UNIFIED_TOOLS_DELTA_REMINDER_SENTINEL,
    },
    listingOpening: `${SCRIPT_DEFERRED_TOOLS_REMINDER_SENTINEL}\n${DEFERRED_TOOLS_REMINDER_LEAD}`,
    wording: SCRIPT_ENTRY_LISTING_WORDING,
    toolLoading: `${SCRIPT_TOOL_LOADING_LEAD} ${selectOrKeywordGuidance(SCRIPT_ENTRY_LISTING_WORDING)} An entry that starts with \`${SCRIPT_TOOLS_OBJECT}.\` is the call itself: once loaded, call it exactly as listed from a later Script. Any other entry is a top-level tool, called directly once loaded.`,
    omittedTool: `A listed \`${SCRIPT_TOOLS_OBJECT}.\` entry is not on \`${SCRIPT_TOOLS_OBJECT}\` until ToolSearch loads it`,
    connectAppCall: `call \`${SCRIPT_TOOLS_OBJECT}.ConnectApp\` inside a Script with no arguments to see which connectors this organization can connect. If that app is offered, call \`${SCRIPT_TOOLS_OBJECT}.ConnectApp\` inside a Script with app="<slug>"`,
    entries: scriptEntries,
    ownerOf: scriptEntryOwner,
    searchText: scriptEntrySearchText,
    describeOwnerRemoval: ({ source, prefix }) =>
      `All tools listed under "${prefix}" are no longer available in this environment: ${source === 'mcp' ? 'their MCP server disconnected or was disabled' : 'their connected app was disconnected'}.`,
  },
};

/**
 * How the mode `policy` runs in spells the catalog: the one place that
 * decides what the model reads and writes for a tool. The listing, `select:`
 * resolution, keyword search, suggestions, results and guidance all ask it,
 * so in a mode the text the model reads to select a tool is the text it
 * writes to call it, and one text names one tool.
 */
export function catalogSpellingFor(
  policy: ToolExecutionSurfacePolicy
): CatalogSpelling {
  const { wording, entries, searchText } = CATALOG_VOCABULARY[policy.mode];
  return {
    wording,
    entries: (catalog) => entries(catalog, policy),
    searchText,
  };
}

/**
 * The mode whose catalog line or lines a reminder block opens with; null for
 * any other text.
 */
function catalogOpeningOf(text: string): ToolExecutionMode | null {
  return (
    Object.values(ToolExecutionMode).find((mode) => {
      const { ledger, listingOpening } = CATALOG_VOCABULARY[mode];
      return [ledger.status, ledger.update, listingOpening].some((opening) =>
        isReminderWithSentinel(text, opening)
      );
    }) ?? null
  );
}

/**
 * How a Script baseline or listing an earlier CLI wrote opens: with the Direct
 * line or lines, then the Script loading passage.
 */
const RETIRED_SCRIPT_OPENINGS = [
  `${UNIFIED_TOOLS_REMINDER_SENTINEL}\n${UNIFIED_CATALOG_INTRO}`,
  DEFERRED_TOOLS_REMINDER_LEAD,
].map((directOpening) => `${directOpening}\n${SCRIPT_TOOL_LOADING_LEAD}`);

/**
 * The mode whose catalog ledger a reminder block belongs to: the mode whose
 * line or lines it opens with. A Script list an earlier CLI wrote opens with
 * a retired Script opening and belongs to no ledger, so neither mode reads it
 * or sends it. Null for that list and for any text that is not a catalog
 * block.
 */
export function catalogLedgerOf(text: string): ToolExecutionMode | null {
  return RETIRED_SCRIPT_OPENINGS.some((opening) =>
    isReminderWithSentinel(text, opening)
  )
    ? null
    : catalogOpeningOf(text);
}

/**
 * The TodoWrite reminders, whose whole text depends on the mode: in Script
 * mode TodoWrite is bound only inside Script, so a reminder must not read as
 * a top-level call.
 */
const MODE_SPECIFIC_REMINDERS: ReadonlyArray<
  Record<ToolExecutionMode, string>
> = [TODO_WRITE_NOT_CALLED_REMINDER, TODO_COMPLETION_REMINDER];

/**
 * Line that opens the one-entry-per-line listing in every catalog-shaped
 * reminder (full and delta). Shared between the builders and
 * {@link extractCatalogToolLines} so the parser cannot drift from the format.
 */
const DEFERRED_TOOLS_LISTING_HEADER = 'Deferred tools:';

/**
 * The line each deferred tool of `allTools` is listed by, in catalog order.
 * Entries are claimed over the whole catalog, so a tool's line does not
 * depend on which tools are deferred.
 */
export function deferredToolLines<Tool extends LLMToolDescriptor>(
  allTools: readonly Tool[],
  policy: ToolExecutionSurfacePolicy
): Map<Tool, string> {
  const entries = CATALOG_VOCABULARY[policy.mode].entries(allTools, policy);
  const lines = new Map<Tool, string>();
  for (const tool of allTools) {
    const entry = entries.get(tool);
    if (tool.deferred && entry !== undefined) {
      // The entry can come from an untrusted third-party catalog (MCP
      // server, connector registry), so it must not break out of the
      // reminder or add a line.
      lines.set(tool, toSafeReminderLine(entry));
    }
  }
  return lines;
}

/**
 * Wrap a reminder `body` in the shared scaffold (empty-guard, the deferred-tool
 * listing, and the system-reminder delimiters) so the deferred and unified
 * reminders cannot drift in their structure. A deferred tool is listed by
 * its entry only, to minimize the always-present reminder footprint: the
 * entry is the exact text `select:` takes.
 */
function buildToolsReminderBlock(
  allTools: LLMToolDescriptor[],
  body: string,
  policy: ToolExecutionSurfacePolicy
): string {
  const lines = [...deferredToolLines(allTools, policy).values()];
  if (lines.length === 0) return '';

  return `${SYSTEM_REMINDER_START}
${body}

${DEFERRED_TOOLS_LISTING_HEADER}
${lines.join('\n')}
${SYSTEM_REMINDER_END}`;
}

/**
 * Build a system-reminder block listing the deferrable tools for the session.
 *
 * Takes the full catalog: the listing is every deferrable tool (including
 * already-loaded ones) so the reminder stays byte-stable for prompt caching as
 * tools load, and the guidance names only tools the catalog contains. The
 * prohibition against re-loading a listed tool lives once in the ToolSearch
 * tool description rather than in every copy of the catalog.
 */
export function buildDeferredToolsReminder(
  allTools: LLMToolDescriptor[],
  policy: ToolExecutionSurfacePolicy
): string {
  const {
    listingOpening,
    toolLoading,
    omittedTool,
    wording: { many },
  } = CATALOG_VOCABULARY[policy.mode];
  const body = `${listingOpening}
${toolLoading}
Prefer the exact ${many} below when you know them; keywords match words in those ${many}, not capabilities. ${omittedTool}; if a tool is neither currently available nor listed below, it is unavailable this session.

${buildRoutingImportantBlock(allTools, 'MCP tool')}${buildInboxMessageGuidance(allTools)}${buildImageGenerationGuidance(allTools)}`;

  return buildToolsReminderBlock(allTools, body, policy);
}

/**
 * The answer to a call of the retired ConnectorSearch tool, which an older
 * transcript or a habit can still make: where its job went, in the passages
 * the catalog of the mode `policy` runs in gives.
 */
export function buildRetiredConnectorSearchMessage(
  policy: ToolExecutionSurfacePolicy
): string {
  const { toolLoading, connectAppCall } = CATALOG_VOCABULARY[policy.mode];
  return `ConnectorSearch has been retired. Connected apps list their tools with every other tool, in the tool list earlier in this conversation. That list says:
${toolLoading}
To connect a new app, ${connectAppCall}.`;
}

function deferredToolsReminderOf(
  allTools: LLMToolDescriptor[],
  policy: ToolExecutionSurfacePolicy
): string {
  const derivations = catalogDerivationsOf(allTools);
  derivations.deferredToolsReminders ??= new Map();
  const key = `${policy.mode}:${policy.allowSubagentsInScripts}`;
  let reminder = derivations.deferredToolsReminders.get(key);
  if (reminder === undefined) {
    reminder = buildDeferredToolsReminder(allTools, policy);
    derivations.deferredToolsReminders.set(key, reminder);
  }
  return reminder;
}

/**
 * The unified reminder's connector paragraph. Checking what the organization
 * offers is a ConnectApp call, so the paragraph exists only when ConnectApp is
 * in the catalog.
 */
function buildConnectAppGuidance(
  allTools: LLMToolDescriptor[],
  toolExecutionMode: ToolExecutionMode
): string {
  if (!allTools.some((tool) => tool.spec.name === TOOL_LLM_ID_CONNECT_APP)) {
    return '';
  }
  return `
${CONNECT_APP_UNLISTED_APP_RULE}
When the task needs data or actions from a specific third-party app or service (including a link the user pasted) and neither a listed tool, an MCP server, a skill dedicated to that same service, nor a method the user named or set up for it (their own repo, CLI, script, or bot) already covers it, ${CATALOG_VOCABULARY[toolExecutionMode].connectAppCall} to produce a connect link for the user and ask them to connect. ${CONNECT_APP_FALLBACK_RULE}
ConnectApp connects a connector, not an MCP server; after connection, use only the connector tools that appear in this list.`;
}

/**
 * Unified-tool-gateway variant of {@link buildDeferredToolsReminder}. Lists the
 * same deduped deferred tools (local/MCP and connected third-party connector
 * tools merged into one catalog, with connector priority; loading is
 * uniform), but with loosened, dynamic-aware wording:
 * the available set can grow mid-session (an MCP server finishes connecting, or
 * the user connects an app), so a tool that is missing now is not necessarily
 * unavailable, and connecting a new third-party app is delegated to ConnectApp
 * rather than routed through a separate connectors gateway.
 *
 * The listing only ever carries connected connectors, so it cannot distinguish
 * "this organization has no such connector" from "it is not connected yet". The
 * body therefore states that distinction and requires a ConnectApp availability
 * check (which yields the connect link) before falling back to a browser, the
 * shell, or a generic skill for a third-party app the task needs — the gap that
 * let a pasted third-party link be answered by a browser skill while the
 * organization's unconnected connector for it was never offered to the user.
 *
 * Like {@link buildDeferredToolsReminder}, callers pass the full catalog (not
 * the shrinking hidden set) so the persisted reminder stays byte-stable as
 * tools load; the ConnectApp guidance appears only when ConnectApp is in it.
 *
 * Every copy opens with its mode's baseline line so the agent loop can
 * recognize the persisted baseline; mid-session catalog growth is announced
 * via append-only deltas ({@link planUnifiedCatalogAnnouncement}), never by
 * rewriting the baseline, keeping the cached prefix byte-stable.
 */
export function buildUnifiedToolsReminder(
  allTools: LLMToolDescriptor[],
  policy: ToolExecutionSurfacePolicy
): string {
  const { ledger, toolLoading } = CATALOG_VOCABULARY[policy.mode];
  const body = `${ledger.status}
${UNIFIED_CATALOG_INTRO}
${toolLoading}
The list can grow mid-session (an MCP server finishes connecting, or the user connects a third-party connector). If a tool you need is not listed yet, re-check on later turns rather than assuming it cannot exist; just do not guess names or invent namespaces that never appear here.
${buildConnectAppGuidance(allTools, policy.mode)}

${buildRoutingImportantBlock(allTools, 'MCP/connector tool')}${buildInboxMessageGuidance(allTools)}${buildImageGenerationGuidance(allTools)}`;

  return buildToolsReminderBlock(allTools, body, policy);
}

/**
 * Whether a text block is a unified catalog baseline, of either mode's
 * ledger (any catalog state), recognized by its stable first line.
 */
export function isUnifiedToolsReminder(text: string): boolean {
  return Object.values(CATALOG_VOCABULARY).some(({ ledger }) =>
    isReminderWithSentinel(text, ledger.status)
  );
}

/**
 * Reword a TodoWrite reminder for `toolExecutionMode`; text that is not a
 * single reminder block comes back unchanged. Callers pass only CLI-authored
 * text ({@link rewriteRemindersForToolExecutionMode} enforces this for
 * transcripts). The mode changes only with the active model or a Script
 * worker failure, which already lose the prompt cache, so rewording retained
 * reminders in place costs no cache and leaves no earlier copy contradicting
 * the current calling instructions. Catalog reminders are not reworded:
 * each mode keeps its own ({@link catalogLedgerOf}).
 */
export function rewriteReminderForToolExecutionMode(
  text: string,
  toolExecutionMode: ToolExecutionMode
): string {
  if (!isStandaloneSystemReminder(text)) {
    return text;
  }
  let rewritten = text;
  for (const reminder of MODE_SPECIFIC_REMINDERS) {
    for (const mode of Object.values(ToolExecutionMode)) {
      if (mode !== toolExecutionMode) {
        rewritten = rewritten.replaceAll(
          reminder[mode],
          reminder[toolExecutionMode]
        );
      }
    }
  }
  return rewritten;
}

/**
 * Apply {@link rewriteReminderForToolExecutionMode} to every reminder block in
 * a CLI-authored message ({@link isTrustedReminderMessage}), returning
 * `messages` itself when nothing changed.
 */
export function rewriteRemindersForToolExecutionMode(
  messages: readonly FactoryDroidMessage[],
  toolExecutionMode: ToolExecutionMode
): readonly FactoryDroidMessage[] {
  let changed = false;
  const rewritten = messages.map((message) => {
    if (!isTrustedReminderMessage(message) || !Array.isArray(message.content)) {
      return message;
    }
    let messageChanged = false;
    const content = message.content.map((block) => {
      if (block.type !== MessageContentBlockType.Text) return block;
      const text = rewriteReminderForToolExecutionMode(
        block.text,
        toolExecutionMode
      );
      if (text === block.text) return block;
      messageChanged = true;
      return { ...block, text };
    });
    if (!messageChanged) return message;
    changed = true;
    return { ...message, content };
  });
  return changed ? rewritten : messages;
}
/**
 * Whether a text block is an append-only unified catalog update, of either
 * mode's ledger (see {@link buildUnifiedToolsDeltaReminder}).
 */
export function isUnifiedToolsDeltaReminder(text: string): boolean {
  return Object.values(CATALOG_VOCABULARY).some(({ ledger }) =>
    isReminderWithSentinel(text, ledger.update)
  );
}

/**
 * Whether a text block is a deferred-tool catalog reminder in any shape and
 * of either mode: the plain listing, the unified baseline, or a unified
 * delta, each recognized by the line or lines it opens with.
 */
export function isToolCatalogReminder(text: string): boolean {
  return catalogOpeningOf(text) !== null;
}

/**
 * Parse the tool listing out of a catalog-shaped reminder (full or delta): one
 * rendered line per tool, keyed by its entry. Safe to parse back out because
 * {@link buildToolsReminderBlock} sanitizes each line and an entry cannot
 * contain whitespace or `:`. Lines are entry-only today, but legacy persisted
 * reminders may still carry a `name: description` suffix, so both shapes
 * parse.
 */
export function extractCatalogToolLines(
  reminderText: string
): Map<string, string> {
  const toolLines = new Map<string, string>();
  const lines = reminderText.split('\n');
  const headerIndex = lines.indexOf(DEFERRED_TOOLS_LISTING_HEADER);
  if (headerIndex < 0) return toolLines;

  for (const line of lines.slice(headerIndex + 1)) {
    if (line === SYSTEM_REMINDER_END) break;
    const match = line.match(/^([^\s:]+)(?:: |$)/);
    if (match) {
      toolLines.set(match[1], line);
    }
  }
  return toolLines;
}

function isWildcardRemovalEntry(entry: string): boolean {
  return entry.endsWith('*');
}

/**
 * Collapse whole-owner removals into one "<prefix>*" wildcard entry so a
 * disconnected server or app costs one entry instead of restating every
 * tool. An owner is collapsed only when every announced tool of it is being
 * removed, so a wildcard can never remove more than the literals it replaced.
 */
function compressRemovedEntries(
  removedEntries: readonly string[],
  announced: ReadonlySet<string>,
  ownerOf: CatalogVocabulary['ownerOf']
): string[] {
  const entries: string[] = [];
  const groups = new Map<string, string[]>();
  for (const entry of removedEntries) {
    const prefix = ownerOf(entry)?.prefix;
    if (prefix === undefined) {
      entries.push(entry);
      continue;
    }
    const group = groups.get(prefix);
    if (group) {
      group.push(entry);
    } else {
      groups.set(prefix, [entry]);
    }
  }
  if (groups.size > 0) {
    const announcedGroupSizes = new Map<string, number>();
    for (const entry of announced) {
      const prefix = ownerOf(entry)?.prefix;
      if (prefix !== undefined) {
        announcedGroupSizes.set(
          prefix,
          (announcedGroupSizes.get(prefix) ?? 0) + 1
        );
      }
    }
    for (const [prefix, group] of groups) {
      if (
        group.length >= 2 &&
        group.length === (announcedGroupSizes.get(prefix) ?? 0)
      ) {
        entries.push(`${prefix}*`);
      } else {
        entries.push(...group);
      }
    }
  }
  return entries;
}

/**
 * Build the append-only delta reminder of `toolExecutionMode`'s ledger for
 * catalog changes: additions reuse the baseline's rendered lines; removals
 * are prose, carried as canonical JSON on the first line so
 * {@link extractCatalogToolLines} cannot mistake them for available tools. A
 * removal entry may be a "<prefix>*" wildcard covering a whole disconnected
 * server or app (see {@link compressRemovedEntries}).
 * Exported for formatter tests; production callers go through
 * {@link planUnifiedCatalogAnnouncement}.
 */
export function buildUnifiedToolsDeltaReminder(
  toolExecutionMode: ToolExecutionMode,
  addedToolLines: string[],
  removedEntries: readonly string[] = []
): string {
  const { ledger, ownerOf, describeOwnerRemoval } =
    CATALOG_VOCABULARY[toolExecutionMode];
  const removed = canonicalizeAnnouncedSet(removedEntries);
  if (addedToolLines.length === 0 && removed.length === 0) return '';

  const sentinelLine =
    removed.length > 0
      ? formatAnnouncedSetLine(ledger.update, removed)
      : ledger.update;

  const sections: string[] = [];
  if (removed.length > 0) {
    const literals: string[] = [];
    const sentences: string[] = [];
    for (const entry of removed) {
      const owner = isWildcardRemovalEntry(entry) ? ownerOf(entry) : null;
      if (owner === null) {
        literals.push(entry);
      } else {
        sentences.push(describeOwnerRemoval(owner));
      }
    }
    if (literals.length > 0) {
      sentences.push(
        `The following tools are no longer available in this environment (for example their MCP server disconnected, or the user disconnected an app): ${literals.join(', ')}.`
      );
    }
    sentences.push(
      'Do not call them; calls fail until a later update announces them again.'
    );
    sections.push(sentences.join(' '));
  }
  if (addedToolLines.length > 0) {
    sections.push(
      `The tools listed below just became available in this environment (for example an MCP server finished connecting, or the user connected an app). They extend the unified tool catalog shown earlier; load and call them the same way.

${DEFERRED_TOOLS_LISTING_HEADER}
${addedToolLines.join('\n')}`
    );
  }

  return `${SYSTEM_REMINDER_START}
${sentinelLine}
${sections.join('\n\n')}
${SYSTEM_REMINDER_END}`;
}

/**
 * Ceiling on how many delta blocks may touch one origin group per baseline
 * epoch. A flapping MCP server otherwise appends an unbounded
 * removal/re-add pair per flap — and each re-add restates the group's full
 * rendered tool lines. At the cap the group is pinned to its announced
 * membership: further removals and re-adds are suppressed until compaction
 * rewrites the baseline. Over-announcing a flapping server's tools is the
 * safe direction (a call fails fast); the bounded risk is the mirror case,
 * where tools that came back after the cap stay unannounced for the slice.
 */
const MAX_ANNOUNCED_CATALOG_TRANSITIONS_PER_GROUP = 6;

/**
 * Decide what (if anything) to persist about the unified catalog this turn,
 * in `toolExecutionMode`'s ledger. `currentReminder` is the catalog as that
 * mode lists it.
 *
 * The persisted catalog is append-only: the full reminder is written once
 * (first turn, or again after compaction drops it) and later changes ship as
 * delta reminders; rewriting the baseline would invalidate the cached prefix
 * on every catalog change. `retainedHistory` must be the post-summary slice so
 * a baseline swallowed by compaction triggers a fresh full copy. An empty
 * `currentReminder` against a non-empty ledger announces nothing: it is far
 * more likely a failed snapshot than every source vanishing at once, so the
 * plan fails toward over-announcing availability rather than wiping the
 * catalog. Per-group churn is bounded by
 * {@link MAX_ANNOUNCED_CATALOG_TRANSITIONS_PER_GROUP}; a group at the cap is
 * pinned to its announced membership until a new baseline resets the epoch.
 *
 * Ledger-fold variant of the announced-state pattern (deliberately not the
 * latest-state-wins `planAnnouncedSetReminder`): no single block restates the
 * whole catalog, so the announced set is reconstructed by replaying the
 * retained blocks of this mode's ledger in order: a baseline resets it,
 * delta body lines add, delta first-line sets remove (literal entries or
 * "<prefix>*" wildcards expanded through the mode's `ownerOf`). Blocks of
 * the other mode's ledger are not read: what that mode was told says nothing
 * about what this one was. A malformed removal line folds as "no removals":
 * benign over-announce, matching the shared planner's failure direction.
 *
 * `completeness` gates removals per source: where a source could not see its
 * whole catalog (MCP still connecting, connector fetch blind) absence means
 * "not visible yet", so its removals — including its share of an empty-catalog
 * wipe — wait for a complete snapshot. Additions always flow.
 */
export function planUnifiedCatalogAnnouncement(
  retainedHistory: readonly FactoryDroidMessage[],
  currentReminder: string,
  toolExecutionMode: ToolExecutionMode,
  options?: { completeness?: CatalogSnapshotCompleteness }
): UnifiedCatalogAnnouncement {
  const { ledger, ownerOf } = CATALOG_VOCABULARY[toolExecutionMode];
  const completeness = options?.completeness ?? {
    mcp: true,
    connectors: true,
  };
  const isBaseline = (text: string): boolean =>
    isReminderWithSentinel(text, ledger.status);
  let announced: Set<string> | null = null;
  const groupTransitions = new Map<string, number>();
  for (const text of reminderTextsMatching(
    retainedHistory,
    (candidate) =>
      catalogLedgerOf(candidate) === toolExecutionMode &&
      (isBaseline(candidate) ||
        isReminderWithSentinel(candidate, ledger.update))
  )) {
    if (isBaseline(text)) {
      announced = new Set(extractCatalogToolLines(text).keys());
      groupTransitions.clear();
      continue;
    }
    if (announced === null) continue;
    const touchedGroups = new Set<string>();
    for (const entry of extractCatalogToolLines(text).keys()) {
      announced.add(entry);
      const prefix = ownerOf(entry)?.prefix;
      if (prefix !== undefined) touchedGroups.add(prefix);
    }
    const removed = parseAnnouncedSetLine(text, ledger);
    for (const entry of removed ?? []) {
      if (isWildcardRemovalEntry(entry)) {
        const prefix = entry.slice(0, -1);
        touchedGroups.add(prefix);
        for (const announcedEntry of [...announced]) {
          if (ownerOf(announcedEntry)?.prefix === prefix) {
            announced.delete(announcedEntry);
          }
        }
      } else {
        const prefix = ownerOf(entry)?.prefix;
        if (prefix !== undefined) touchedGroups.add(prefix);
        announced.delete(entry);
      }
    }
    for (const prefix of touchedGroups) {
      groupTransitions.set(prefix, (groupTransitions.get(prefix) ?? 0) + 1);
    }
  }
  if (announced === null) {
    return currentReminder === ''
      ? { kind: 'none' }
      : { kind: 'full', text: currentReminder };
  }

  const isPinnedByCap = (entry: string): boolean => {
    const prefix = ownerOf(entry)?.prefix;
    return (
      prefix !== undefined &&
      (groupTransitions.get(prefix) ?? 0) >=
        MAX_ANNOUNCED_CATALOG_TRANSITIONS_PER_GROUP
    );
  };
  // Whether the turn's snapshot is authoritative enough to call an announced
  // tool gone. Local tools ship with the binary, so their absence never
  // depends on a remote source being reachable.
  const canVouchForAbsence = (entry: string): boolean => {
    const source = ownerOf(entry)?.source;
    return source === undefined
      ? true
      : source === 'mcp'
        ? completeness.mcp
        : completeness.connectors;
  };
  const currentLines = extractCatalogToolLines(currentReminder);
  const addedLines = [...currentLines]
    .filter(([entry]) => !announced.has(entry) && !isPinnedByCap(entry))
    .map(([, line]) => line);
  // An empty snapshot against a non-empty ledger reads as the snapshot
  // failing, not every source (including compiled-in local tools) vanishing
  // at once; announcing that wipe would strand the whole catalog on prose no
  // later delta could cheaply undo. Keep the ledger and fail toward
  // over-announcing availability.
  const removedEntries =
    currentLines.size === 0
      ? []
      : [...announced].filter(
          (entry) =>
            !currentLines.has(entry) &&
            canVouchForAbsence(entry) &&
            !isPinnedByCap(entry)
        );
  if (addedLines.length === 0 && removedEntries.length === 0) {
    return { kind: 'none' };
  }
  return {
    kind: 'delta',
    text: buildUnifiedToolsDeltaReminder(
      toolExecutionMode,
      addedLines,
      compressRemovedEntries(removedEntries, announced, ownerOf)
    ),
  };
}

/**
 * Build the full-catalog payload for provider-native deferred tools: every
 * tool in stable registry order, the deferred names, and the deferred names
 * already loaded in the session. Anthropic derives tool references and later
 * tool arrays from this catalog; OpenAI reconstructs native tool-search items.
 */
function buildMidConversationToolChangesCatalog(
  allTools: CatalogToolDescriptor[],
  loaded: ReadonlySet<string>
): MidConversationToolChangesToolCatalog {
  const tools: LLMToolSpec[] = allTools.map((tool) => ({
    ...tool.spec,
  }));
  const deferredTools = allTools.filter((tool) => tool.deferred);
  return {
    tools,
    deferredToolNames: deferredTools.map((tool) => tool.spec.name),
    // Registry order, not load order, so the list is byte-stable across
    // requests regardless of when each tool was marked loaded.
    loadedToolNames: deferredTools
      .filter((tool) => loaded.has(tool.selector))
      .map((tool) => tool.spec.name),
  };
}

export function resolveEffectiveToolContext({
  allTools,
  loaded,
  surfacePolicy,
  midConversationToolChangesEnabled,
}: {
  allTools: CatalogToolDescriptor[];
  /** The selectors of the deferred tools the session has loaded, in load order. */
  loaded: ReadonlySet<string>;
  surfacePolicy: ToolExecutionSurfacePolicy;
  midConversationToolChangesEnabled?: boolean;
}): {
  tools: LLMToolSpec[];
  hidden: CatalogToolDescriptor[];
  loadedDeferred: LLMToolSpec[];
  deferredToolsReminder: string;
  toolSearchMetrics: ToolSearchMetricsMetadata;
  midConversationToolChanges?: MidConversationToolChangesToolCatalog;
} {
  const hasDeferredTools = hasDeferredToolDescriptors(allTools);
  const { core, loadedDeferred, hidden } = partitionDeferredTools(
    allTools,
    loaded
  );
  const coreTools = selectCoreToolsForDeferredState(core, hasDeferredTools);
  const tools = [...coreTools, ...loadedDeferred];
  // List the full deferrable catalog (stable across the session) rather than
  // the shrinking `hidden` set, so the persisted reminder stays append-only as
  // deferred tools are loaded.
  const deferredToolsReminder = deferredToolsReminderOf(
    allTools,
    surfacePolicy
  );

  return {
    tools,
    hidden,
    loadedDeferred,
    deferredToolsReminder,
    toolSearchMetrics: buildToolSearchMetricsMetadata({
      allTools,
      exposedTools: tools,
      hiddenTools: hidden,
      loadedDeferredTools: loadedDeferred,
      deferredToolsReminder,
    }),
    // Only offered alongside the legacy exposed subset when there is
    // something to defer; with no deferred tools the two shapes are
    // identical and the extra payload would be dead weight.
    ...(midConversationToolChangesEnabled && hasDeferredTools
      ? {
          midConversationToolChanges: buildMidConversationToolChangesCatalog(
            allTools,
            loaded
          ),
        }
      : {}),
  };
}
