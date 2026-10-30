import { ToolSearchPhase } from '@factory/droid-core/llms/client/enums';
import { FACTORY_DOCS_PAGES } from '@factory/droid-core/tools/definitions';
import {
  SYSTEM_REMINDER_START,
  SYSTEM_REMINDER_END,
} from '@factory/droid-sdk-core/protocol/droid';
import { MessageContentBlockType } from '@factory/droid-sdk-core/protocol/sessionV2';
import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';
import {
  TOOL_LLM_ID_CONNECT_APP,
  TOOL_LLM_ID_FETCH_URL,
  TOOL_LLM_ID_WEB_SEARCH,
} from '@factory/droid-sdk-core/protocol/tools';
import { getCustomerPremOrigin } from '@factory/runtime/auth';
import { approxTokensFromChars } from '@factory/utils/llm';

import type {
  CatalogSnapshotCompleteness,
  UnifiedCatalogAnnouncement,
} from '@/agent/types';
import { getRuntimeAuthConfig } from '@/environment';
import {
  TODO_COMPLETION_REMINDER,
  TODO_WRITE_NOT_CALLED_REMINDER,
} from '@/hooks/constants';
// parseConnectorToolName is still needed by the catalog-delta machinery
// (remoteToolGroupPrefix, canVouchForAbsence) even though the rendered tool
// lines no longer carry a connector source tag.
import { parseConnectorToolName } from '@/tools/executors/client/connectors/connector-name';
import {
  UNIFIED_TOOLS_DELTA_REMINDER_SENTINEL,
  UNIFIED_TOOLS_REMINDER_SENTINEL,
} from '@/tools/executors/client/connectors/constants';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';
import {
  canonicalizeAnnouncedSet,
  formatAnnouncedSetLine,
  isReminderScopedMessage,
  isReminderWithSentinel,
  isStandaloneSystemReminder,
  isTrustedReminderMessage,
  parseAnnouncedSetLine,
} from '@/utils/systemReminderUtils';
import type { AnnouncedSetSentinels } from '@/utils/types';

import type {
  MidConversationToolChangesToolCatalog,
  ToolSearchMetricsMetadata,
} from '@factory/droid-core/llms/client/types';
import type {
  LLMToolSpec,
  LLMToolDescriptor,
} from '@factory/droid-core/tools/types';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

const TOOL_SEARCH_NAME = 'ToolSearch';

export function getMcpServerName(toolName: string): string {
  const separatorIndex = toolName.indexOf('___');
  if (separatorIndex <= 0) {
    return '';
  }

  return toolName.slice(0, separatorIndex);
}

/**
 * Prefix identifying a remote tool's origin group ("linear___" for MCP
 * server tools, "github__" for connector tools), or null for local tools,
 * which never group. One classifier serves both consumers: the routing
 * reminder mentions remote tools only when the catalog has one, and
 * wildcard removal entries ("<prefix>*") are generated and expanded through
 * it, so a connector prefix ("linear__") can never swallow the same-named
 * MCP server's tools ("linear___...").
 */
function remoteToolGroupPrefix(toolName: string): string | null {
  const mcpServerName = getMcpServerName(toolName);
  if (mcpServerName !== '') {
    return `${mcpServerName}___`;
  }
  const connectorName = parseConnectorToolName(toolName);
  if (connectorName !== null) {
    return `${connectorName.app}__`;
  }
  return null;
}

// Deferred tool name/description/schema metadata can originate from untrusted
// third-party catalogs (MCP servers, connector registries). Escape system-tag
// sequences and collapse whitespace so a malicious value can't break out of the
// persisted <system-reminder> block or inject an extra entry line.
function sanitizeReminderLine(line: string): string {
  return escapeUserMessageSystemTags(line).replace(/\s+/g, ' ').trim();
}

// Deferred tools are listed by name only to minimize the always-present
// reminder footprint; the name is the exact string passed to `select:<name>`
// and the only text ToolSearch's keyword mode matches against.
export function formatDeferredToolLine(tool: LLMToolDescriptor): string {
  return sanitizeReminderLine(tool.spec.name);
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
 * Tools whose name appears in `loaded` are promoted out of the
 * deferred set regardless of their `deferred` flag.
 *
 * `exposed` returns bare {@link LLMToolSpec} objects — the `deferred`
 * metadata is stripped so it can never leak to provider APIs.
 */
export function partitionDeferredTools(
  tools: LLMToolDescriptor[],
  loaded: ReadonlySet<string>
): {
  exposed: LLMToolSpec[];
  core: LLMToolSpec[];
  loadedDeferred: LLMToolSpec[];
  hidden: LLMToolDescriptor[];
} {
  const core: LLMToolSpec[] = [];
  const hidden: LLMToolDescriptor[] = [];
  const loadedDeferredByName = new Map<string, LLMToolSpec>();

  for (const tool of tools) {
    if (tool.deferred) {
      if (loaded.has(tool.spec.name)) {
        loadedDeferredByName.set(tool.spec.name, tool.spec);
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
  for (const name of loaded) {
    const spec = loadedDeferredByName.get(name);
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
  deferredToolsReminders?: Map<ToolExecutionMode, string>;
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
    (tool) => remoteToolGroupPrefix(tool.spec.name) !== null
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

const TOOL_SEARCH_QUERY_GUIDANCE =
  'pass query "select:<name>[,<name>...]" with the exact names listed below, or pass keywords (e.g. "linear issue") that match words in tool names and auto-load the best matches.';

/**
 * Every mode-dependent text in a CLI-authored reminder: a passage of the
 * catalog, or a whole TodoWrite reminder. In Script mode ToolSearch, ConnectApp, and TodoWrite are bound only
 * inside Script, so a reminder must not read as a top-level call: some
 * OpenAI-compatible servers silently drop calls to tools missing from the
 * request, leaving a thinking-only reply, and others return them as plain
 * text. The direct passages are the wording every reminder used before the
 * modes diverged.
 */
const MODE_SPECIFIC_REMINDER_PASSAGES = {
  toolLoading: {
    [ToolExecutionMode.ScriptOnly]: `Load a listed tool by calling \`tools.ToolSearch\` inside a Script: ${TOOL_SEARCH_QUERY_GUIDANCE} Call a loaded tool from a later Script at the \`tools.<path>\` shown in its declaration. A path can differ from the listed name; for example, \`server__tool\` becomes \`tools.server.tool\`.`,
    [ToolExecutionMode.DirectOnly]: `Load a listed tool with ToolSearch: ${TOOL_SEARCH_QUERY_GUIDANCE}`,
  },
  omittedTool: {
    [ToolExecutionMode.ScriptOnly]:
      'A listed tool is not on `tools` until ToolSearch loads it',
    [ToolExecutionMode.DirectOnly]:
      'Do not call an omitted tool directly (it fails with InputValidationError)',
  },
  connectAppCall: {
    [ToolExecutionMode.ScriptOnly]:
      'call `tools.ConnectApp` inside a Script with no arguments to see which connectors this organization can connect. If that app is offered, call `tools.ConnectApp` inside a Script with app="<slug>"',
    [ToolExecutionMode.DirectOnly]:
      'call ConnectApp with no arguments to see which connectors this organization can connect. If that app is offered, call ConnectApp with app="<slug>"',
  },
  todoWriteNotCalled: TODO_WRITE_NOT_CALLED_REMINDER,
  todoCompletion: TODO_COMPLETION_REMINDER,
} satisfies Record<string, Record<ToolExecutionMode, string>>;

/**
 * Line that opens the one-tool-per-line listing in every catalog-shaped
 * reminder (full and delta). Shared between the builders and
 * {@link extractCatalogToolLines} so the parser cannot drift from the format.
 */
const DEFERRED_TOOLS_LISTING_HEADER = 'Deferred tools:';

/**
 * Wrap a reminder `body` in the shared scaffold (empty-guard, the deferred-tool
 * listing, and the system-reminder delimiters) so the deferred and unified
 * reminders cannot drift in their structure.
 */
function buildToolsReminderBlock(
  allTools: LLMToolDescriptor[],
  body: string
): string {
  const deferredTools = allTools.filter((tool) => tool.deferred);
  if (deferredTools.length === 0) return '';

  const lines = deferredTools.map((t) => formatDeferredToolLine(t)).join('\n');

  return `${SYSTEM_REMINDER_START}
${body}

${DEFERRED_TOOLS_LISTING_HEADER}
${lines}
${SYSTEM_REMINDER_END}`;
}

const DEFERRED_TOOLS_REMINDER_LEAD =
  'The tools listed below are available in this environment, but their schemas may be omitted from the current tool list to save context.';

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
  toolExecutionMode: ToolExecutionMode
): string {
  const passages = MODE_SPECIFIC_REMINDER_PASSAGES;
  const body = `${DEFERRED_TOOLS_REMINDER_LEAD}
${passages.toolLoading[toolExecutionMode]}
Prefer the exact names below when you know them; keywords match words in those names, not capabilities. ${passages.omittedTool[toolExecutionMode]}; if a tool is neither currently available nor listed below, it is unavailable this session.

${buildRoutingImportantBlock(allTools, 'MCP tool')}`;

  return buildToolsReminderBlock(allTools, body);
}

function deferredToolsReminderOf(
  allTools: LLMToolDescriptor[],
  toolExecutionMode: ToolExecutionMode
): string {
  const derivations = catalogDerivationsOf(allTools);
  derivations.deferredToolsReminders ??= new Map();
  let reminder = derivations.deferredToolsReminders.get(toolExecutionMode);
  if (reminder === undefined) {
    reminder = buildDeferredToolsReminder(allTools, toolExecutionMode);
    derivations.deferredToolsReminders.set(toolExecutionMode, reminder);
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
This list carries only the connectors the user has already connected, and the organization may offer more that are simply not connected yet. An app missing from this list therefore never means no connector exists for it: do not tell the user the app is unavailable, and do not fall back to a browser, scraping, a shell command, or a generic skill, before you have checked what the organization offers.
When the task needs data or actions from a specific third-party app or service (including a link the user pasted) and neither a listed tool, an MCP server, nor a skill dedicated to that same service already covers it, ${MODE_SPECIFIC_REMINDER_PASSAGES.connectAppCall[toolExecutionMode]} to produce a connect link for the user and ask them to connect. Fall back to another route only after ConnectApp shows the app is not offered.
ConnectApp connects a connector, not an MCP server; after connection, use only the connector tools that appear in this list.`;
}

/**
 * Unified-tool-gateway variant of {@link buildDeferredToolsReminder}. Lists the
 * same deduped deferred tools (local/MCP and connected third-party connector
 * tools merged into one catalog, with connector priority — each entry carries
 * its source tag, "MCP server:" or "Connected app:", while loading stays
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
 * Every copy opens with {@link UNIFIED_TOOLS_REMINDER_SENTINEL} so the agent
 * loop can recognize the persisted baseline; mid-session catalog growth is
 * announced via append-only deltas ({@link planUnifiedCatalogAnnouncement}),
 * never by rewriting the baseline, keeping the cached prefix byte-stable. The
 * one exception is a tool execution mode change, which comes with a model
 * change ({@link rewriteReminderForToolExecutionMode}).
 */
export function buildUnifiedToolsReminder(
  allTools: LLMToolDescriptor[],
  toolExecutionMode: ToolExecutionMode
): string {
  const body = `${UNIFIED_TOOLS_REMINDER_SENTINEL}
${DEFERRED_TOOLS_REMINDER_LEAD} The list is unified (native tools, MCP server tools, and tools from third-party connectors the user has connected); load and call them all the same way.
${MODE_SPECIFIC_REMINDER_PASSAGES.toolLoading[toolExecutionMode]}
The list can grow mid-session (an MCP server finishes connecting, or the user connects a third-party connector). If a tool you need is not listed yet, re-check on later turns rather than assuming it cannot exist; just do not guess names or invent namespaces that never appear here.
${buildConnectAppGuidance(allTools, toolExecutionMode)}

${buildRoutingImportantBlock(allTools, 'MCP/connector tool')}`;

  return buildToolsReminderBlock(allTools, body);
}

/**
 * Whether a text block is the unified tool gateway's full catalog reminder
 * (any catalog state), recognized by its stable sentinel first line.
 */
export function isUnifiedToolsReminder(text: string): boolean {
  return isReminderWithSentinel(text, UNIFIED_TOOLS_REMINDER_SENTINEL);
}

/**
 * Rewrite a reminder's mode-specific passages for `toolExecutionMode`; text
 * that is not a single reminder block comes back unchanged. Callers pass only
 * CLI-authored text ({@link rewriteRemindersForToolExecutionMode} enforces
 * this for transcripts). The mode changes only with the active model, which
 * already loses the prompt cache, so rewriting retained reminders in place
 * costs no cache and leaves no earlier copy contradicting the current calling
 * instructions. It also corrects a reminder built before the turn's mode was
 * resolved, such as an Auto Model turn's catalog, which is built before
 * routing picks the model.
 */
export function rewriteReminderForToolExecutionMode(
  text: string,
  toolExecutionMode: ToolExecutionMode
): string {
  if (!isStandaloneSystemReminder(text)) {
    return text;
  }
  let rewritten = text;
  for (const passage of Object.values(MODE_SPECIFIC_REMINDER_PASSAGES)) {
    for (const mode of Object.values(ToolExecutionMode)) {
      if (mode !== toolExecutionMode) {
        rewritten = rewritten.replaceAll(
          passage[mode],
          passage[toolExecutionMode]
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
 * Whether a text block is an append-only unified catalog delta reminder (see
 * {@link buildUnifiedToolsDeltaReminder}).
 */
export function isUnifiedToolsDeltaReminder(text: string): boolean {
  return isReminderWithSentinel(text, UNIFIED_TOOLS_DELTA_REMINDER_SENTINEL);
}

/**
 * Parse the tool listing out of a catalog-shaped reminder (full or delta): one
 * rendered line per tool, keyed by name. Safe to parse back out because
 * {@link formatDeferredToolLine} sanitizes each line and tool names cannot
 * contain whitespace or `:`. Lines are name-only today, but legacy persisted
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
 * Collapse whole-group removals into one "<prefix>*" wildcard entry so a
 * disconnected server or app costs one entry instead of restating every tool
 * name. A group is collapsed only when every announced tool in it is being
 * removed, so a wildcard can never remove more than the literals it replaced.
 */
function compressRemovedNames(
  removedNames: readonly string[],
  announced: ReadonlySet<string>
): string[] {
  const entries: string[] = [];
  const groups = new Map<string, string[]>();
  for (const name of removedNames) {
    const prefix = remoteToolGroupPrefix(name);
    if (prefix === null) {
      entries.push(name);
      continue;
    }
    const group = groups.get(prefix);
    if (group) {
      group.push(name);
    } else {
      groups.set(prefix, [name]);
    }
  }
  if (groups.size > 0) {
    const announcedGroupSizes = new Map<string, number>();
    for (const name of announced) {
      const prefix = remoteToolGroupPrefix(name);
      if (prefix !== null) {
        announcedGroupSizes.set(
          prefix,
          (announcedGroupSizes.get(prefix) ?? 0) + 1
        );
      }
    }
    for (const [prefix, names] of groups) {
      if (
        names.length >= 2 &&
        names.length === (announcedGroupSizes.get(prefix) ?? 0)
      ) {
        entries.push(`${prefix}*`);
      } else {
        entries.push(...names);
      }
    }
  }
  return entries;
}

function describeWildcardRemoval(entry: string): string {
  const prefix = entry.slice(0, -1);
  const availability = `all of its tools (names starting with "${prefix}") are no longer available in this environment.`;
  if (prefix.endsWith('___')) {
    return `MCP server "${prefix.slice(0, -3)}" disconnected or was disabled, so ${availability}`;
  }
  return `Connected app "${prefix.slice(0, -2)}" was disconnected, so ${availability}`;
}

/**
 * Build the append-only delta reminder for catalog changes: additions reuse
 * the baseline's rendered lines; removals are prose, carried as canonical JSON
 * on the sentinel line so {@link extractCatalogToolLines} cannot mistake them
 * for available tools. A removal entry may be a "<prefix>*" wildcard covering
 * a whole disconnected server or app (see {@link compressRemovedNames}).
 * Exported for formatter tests; production callers go through
 * {@link planUnifiedCatalogAnnouncement}.
 */
export function buildUnifiedToolsDeltaReminder(
  addedToolLines: string[],
  removedToolNames: readonly string[] = []
): string {
  const removed = canonicalizeAnnouncedSet(removedToolNames);
  if (addedToolLines.length === 0 && removed.length === 0) return '';

  const sentinelLine =
    removed.length > 0
      ? formatAnnouncedSetLine(UNIFIED_TOOLS_DELTA_REMINDER_SENTINEL, removed)
      : UNIFIED_TOOLS_DELTA_REMINDER_SENTINEL;

  const sections: string[] = [];
  if (removed.length > 0) {
    const literals = removed.filter((entry) => !isWildcardRemovalEntry(entry));
    const sentences = removed
      .filter(isWildcardRemovalEntry)
      .map(describeWildcardRemoval);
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
 * Sentinel pair for the catalog reminders: the baseline opens with "status"
 * (items live in the body listing), deltas with "update" (removals ride the
 * line as canonical JSON; a bare line means no removals, which is also how
 * every legacy adds-only delta parses).
 */
const CATALOG_SENTINELS: AnnouncedSetSentinels = {
  status: UNIFIED_TOOLS_REMINDER_SENTINEL,
  update: UNIFIED_TOOLS_DELTA_REMINDER_SENTINEL,
};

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
 * Whether the turn's snapshot is authoritative enough to call an announced
 * tool gone, judged by name-derived origin (same precedence as
 * {@link formatDeferredToolLine}). Local tools ship with the binary, so their
 * absence never depends on a remote source being reachable.
 */
function canVouchForAbsence(
  toolName: string,
  completeness: CatalogSnapshotCompleteness
): boolean {
  if (getMcpServerName(toolName) !== '') return completeness.mcp;
  if (parseConnectorToolName(toolName) !== null) return completeness.connectors;
  return true;
}

/**
 * Decide what (if anything) to persist about the unified catalog this turn.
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
 * whole catalog, so the announced set is reconstructed by replaying retained
 * blocks in order — a baseline resets it, delta body lines add, delta
 * sentinel-line sets remove (literal names or "<prefix>*" wildcards expanded
 * via {@link remoteToolGroupPrefix}). A malformed removal line folds as "no
 * removals": benign over-announce, matching the shared planner's failure
 * direction.
 *
 * `completeness` gates removals per source: where a source could not see its
 * whole catalog (MCP still connecting, connector fetch blind) absence means
 * "not visible yet", so its removals — including its share of an empty-catalog
 * wipe — wait for a complete snapshot. Additions always flow.
 */
export function planUnifiedCatalogAnnouncement(
  retainedHistory: readonly FactoryDroidMessage[],
  currentReminder: string,
  options?: { completeness?: CatalogSnapshotCompleteness }
): UnifiedCatalogAnnouncement {
  const completeness = options?.completeness ?? {
    mcp: true,
    connectors: true,
  };
  let announced: Set<string> | null = null;
  const groupTransitions = new Map<string, number>();
  for (const message of retainedHistory) {
    // Only fold catalog blocks the CLI authored (user/system context
    // messages); an assistant reply byte-shaped like a catalog reminder is
    // model output and must not seed or mutate the announced ledger.
    if (!isReminderScopedMessage(message)) continue;
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type !== MessageContentBlockType.Text) continue;
      if (isUnifiedToolsReminder(block.text)) {
        announced = new Set(extractCatalogToolLines(block.text).keys());
        groupTransitions.clear();
        continue;
      }
      if (!isUnifiedToolsDeltaReminder(block.text) || announced === null) {
        continue;
      }
      const touchedGroups = new Set<string>();
      for (const name of extractCatalogToolLines(block.text).keys()) {
        announced.add(name);
        const prefix = remoteToolGroupPrefix(name);
        if (prefix !== null) touchedGroups.add(prefix);
      }
      const removed = parseAnnouncedSetLine(block.text, CATALOG_SENTINELS);
      for (const entry of removed ?? []) {
        if (isWildcardRemovalEntry(entry)) {
          const prefix = entry.slice(0, -1);
          touchedGroups.add(prefix);
          for (const name of [...announced]) {
            if (remoteToolGroupPrefix(name) === prefix) {
              announced.delete(name);
            }
          }
        } else {
          const prefix = remoteToolGroupPrefix(entry);
          if (prefix !== null) touchedGroups.add(prefix);
          announced.delete(entry);
        }
      }
      for (const prefix of touchedGroups) {
        groupTransitions.set(prefix, (groupTransitions.get(prefix) ?? 0) + 1);
      }
    }
  }
  if (announced === null) {
    return currentReminder === ''
      ? { kind: 'none' }
      : { kind: 'full', text: currentReminder };
  }

  const isPinnedByCap = (name: string): boolean => {
    const prefix = remoteToolGroupPrefix(name);
    return (
      prefix !== null &&
      (groupTransitions.get(prefix) ?? 0) >=
        MAX_ANNOUNCED_CATALOG_TRANSITIONS_PER_GROUP
    );
  };
  const currentLines = extractCatalogToolLines(currentReminder);
  const addedLines = [...currentLines]
    .filter(([name]) => !announced.has(name) && !isPinnedByCap(name))
    .map(([, line]) => line);
  // An empty snapshot against a non-empty ledger reads as the snapshot
  // failing, not every source (including compiled-in local tools) vanishing
  // at once; announcing that wipe would strand the whole catalog on prose no
  // later delta could cheaply undo. Keep the ledger and fail toward
  // over-announcing availability.
  const removedNames =
    currentLines.size === 0
      ? []
      : [...announced].filter(
          (name) =>
            !currentLines.has(name) &&
            canVouchForAbsence(name, completeness) &&
            !isPinnedByCap(name)
        );
  if (addedLines.length === 0 && removedNames.length === 0) {
    return { kind: 'none' };
  }
  return {
    kind: 'delta',
    text: buildUnifiedToolsDeltaReminder(
      addedLines,
      compressRemovedNames(removedNames, announced)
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
  allTools: LLMToolDescriptor[],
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
      .filter((tool) => loaded.has(tool.spec.name))
      .map((tool) => tool.spec.name),
  };
}

export function resolveEffectiveToolContext({
  allTools,
  loaded,
  toolExecutionMode,
  midConversationToolChangesEnabled,
}: {
  allTools: LLMToolDescriptor[];
  loaded: ReadonlySet<string>;
  toolExecutionMode: ToolExecutionMode;
  midConversationToolChangesEnabled?: boolean;
}): {
  tools: LLMToolSpec[];
  hidden: LLMToolDescriptor[];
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
    toolExecutionMode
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
