import { ToolExecutionErrorType } from '@factory/common/session';
import {
  formatToolSearchKeywordLoadedMessage,
  formatToolSearchLoadedEntry,
  formatToolSearchLoadedMessage,
  ToolSearchParams,
} from '@factory/droid-core/tools/definitions';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
  LLMToolDescriptor,
} from '@factory/droid-core/tools/types';

import { getToolExecutionSurfacePolicy } from '@/repl/settings';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import {
  getDeferredToolsService,
  sessionKeyOf,
} from '@/services/deferredTools/DeferredToolsService';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';
import { isToolNameAvailableOnExecutionSurface } from '@/utils/toolAvailability';
import { ToolExecutionSurface } from '@/utils/toolAvailability/enums';

const MAX_TOOL_SUGGESTIONS = 3;
const MAX_KEYWORD_RESULTS = 5;
interface ToolSearchRegistryState {
  toolsBySessionId: Map<string, LLMToolDescriptor[]>;
}
const sharedToolSearchRegistryState: ToolSearchRegistryState = {
  toolsBySessionId: new Map(),
};
const toolSearchRegistryStateDescriptor = createAgentServiceDescriptor({
  name: 'ToolSearchRegistryState',
  lifecycle: 'agent',
  create: (): ToolSearchRegistryState => ({ toolsBySessionId: new Map() }),
});
function getToolSearchRegistryState(): ToolSearchRegistryState {
  return (
    getAgentScopedService(toolSearchRegistryStateDescriptor) ??
    sharedToolSearchRegistryState
  );
}

const TOOL_NAME_ALIASES: Record<string, string> = {
  bash: 'Execute',
  shell: 'Execute',
  runcommand: 'Execute',
  executecommand: 'Execute',
  exec: 'Execute',
  run: 'Execute',
  terminal: 'Execute',
  bashtool: 'Execute',
  bash_tool: 'Execute',
  'bash-tool': 'Execute',
  run_command: 'Execute',
  'run-command': 'Execute',
  execute_command: 'Execute',
  'execute-command': 'Execute',
  execute_terminal_command: 'Execute',
  'execute-terminal-command': 'Execute',
  execute_cli: 'Execute',
  'execute-cli': 'Execute',
  command: 'Execute',
  readfile: 'Read',
  fileread: 'Read',
  file_read: 'Read',
  read_file: 'Read',
  'read-file': 'Read',
  read_cli: 'Read',
  'read-cli': 'Read',
  view_file: 'Read',
  'view-file': 'Read',
  open_file: 'Read',
  'open-file': 'Read',
  cat: 'Read',
  write: 'Create',
  writefile: 'Create',
  write_file: 'Create',
  'write-file': 'Create',
  createfile: 'Create',
  create_file: 'Create',
  'create-file': 'Create',
  create_cli: 'Create',
  'create-cli': 'Create',
  editfile: 'Edit',
  edit_file: 'Edit',
  'edit-file': 'Edit',
  edit_cli: 'Edit',
  'edit-cli': 'Edit',
  multiedit: 'Edit',
  multi_edit: 'Edit',
  'multi-edit': 'Edit',
  apply_patch: 'ApplyPatch',
  'apply-patch': 'ApplyPatch',
  apply_patch_cli: 'ApplyPatch',
  'apply-patch-cli': 'ApplyPatch',
  grep_tool: 'Grep',
  'grep-tool': 'Grep',
  greptool: 'Grep',
  grep_tool_cli: 'Grep',
  grep_search_cli: 'Grep',
  'grep-search-cli': 'Grep',
  rg: 'Grep',
  ripgrep: 'Grep',
  glob_tool: 'Glob',
  'glob-tool': 'Glob',
  globtool: 'Glob',
  glob_search_cli: 'Glob',
  'glob-search-cli': 'Glob',
  search_files: 'Glob',
  'search-files': 'Glob',
  searchfiles: 'Glob',
  listfiles: 'LS',
  list_files: 'LS',
  'list-files': 'LS',
  list_folder: 'LS',
  'list-folder': 'LS',
  listfolder: 'LS',
  view_folder: 'LS',
  'view-folder': 'LS',
  viewfolder: 'LS',
  ls_cli: 'LS',
  'ls-cli': 'LS',
  web_search: 'WebSearch',
  'web-search': 'WebSearch',
  websearch: 'WebSearch',
  fetch: 'FetchUrl',
  fetch_url: 'FetchUrl',
  'fetch-url': 'FetchUrl',
  fetchurl: 'FetchUrl',
  ask_user: 'AskUser',
  'ask-user': 'AskUser',
  ask_user_cli: 'AskUser',
  'ask-user-cli': 'AskUser',
  askuser: 'AskUser',
  todo_write: 'TodoWrite',
  'todo-write': 'TodoWrite',
  todowrite: 'TodoWrite',
  exit_spec_mode: 'ExitSpecMode',
  'exit-spec-mode': 'ExitSpecMode',
  exit_spec: 'ExitSpecMode',
  'exit-spec': 'ExitSpecMode',
  spec_mode: 'ExitSpecMode',
  'spec-mode': 'ExitSpecMode',
  generate_droid: 'GenerateDroid',
  'generate-droid': 'GenerateDroid',
  generate_droid_cli: 'GenerateDroid',
  'generate-droid-cli': 'GenerateDroid',
  task_cli: 'Task',
  'task-cli': 'Task',
  subagent: 'Task',
  sub_agent: 'Task',
  'sub-agent': 'Task',
  task_output: 'TaskOutput',
  'task-output': 'TaskOutput',
  task_output_cli: 'TaskOutput',
  'task-output-cli': 'TaskOutput',
  task_stop: 'TaskStop',
  'task-stop': 'TaskStop',
  task_stop_cli: 'TaskStop',
  'task-stop-cli': 'TaskStop',
  tool_search: 'ToolSearch',
  'tool-search': 'ToolSearch',
  tool_search_cli: 'ToolSearch',
  'tool-search-cli': 'ToolSearch',
  croncreate: 'Loop',
  'cron-create-cli': 'Loop',
  cronlist: 'Loop',
  'cron-list-cli': 'Loop',
  crondelete: 'Loop',
  'cron-delete-cli': 'Loop',
  skill_cli: 'Skill',
  'skill-cli': 'Skill',
  propose_mission: 'ProposeMission',
  'propose-mission': 'ProposeMission',
  start_mission_run: 'StartMissionRun',
  'start-mission-run': 'StartMissionRun',
  end_feature_run: 'EndFeatureRun',
  'end-feature-run': 'EndFeatureRun',
  dismiss_handoff_items: 'DismissHandoffItems',
  'dismiss-handoff-items': 'DismissHandoffItems',
  store_agent_readiness_report_remote: 'store_agent_readiness_report',
  'store-agent-readiness-report': 'store_agent_readiness_report',
  get_agent_effectiveness_usage_remote: 'get_agent_effectiveness_usage',
  'get-agent-effectiveness-usage': 'get_agent_effectiveness_usage',
  render_agent_effectiveness_report_remote: 'render_agent_effectiveness_report',
  'render-agent-effectiveness-report': 'render_agent_effectiveness_report',
  slack_post_message: 'SlackPostMessage',
  slack_post_file: 'SlackPostFile',
  slack_list_channels: 'SlackListChannels',
  slack_create_or_update_code_channel: 'SlackCreateOrUpdateCodeChannel',
  slack_archive_code_channel: 'SlackArchiveCodeChannel',
  slack: 'SlackPostMessage',
  'slack-post-message': 'SlackPostMessage',
  'slack-post-file': 'SlackPostFile',
  slack_file: 'SlackPostFile',
  slack___post_file: 'SlackPostFile',
  slack___files_upload: 'SlackPostFile',
  slack___files_complete_upload_external: 'SlackPostFile',
  slack___post_message: 'SlackPostMessage',
  slack___send_message: 'SlackPostMessage',
  slack___message_send: 'SlackPostMessage',
  slack___chat_postmessage: 'SlackPostMessage',
  slack___chat_post_message: 'SlackPostMessage',
  'slack-list-channels': 'SlackListChannels',
  slack_channels: 'SlackListChannels',
  slack___list_channels: 'SlackListChannels',
  slack___conversations_list: 'SlackListChannels',
  slack___users_conversations: 'SlackListChannels',
};

const TOOL_TOKEN_SYNONYMS: Record<string, readonly string[]> = {
  add: ['create', 'save'],
  create: ['save', 'add', 'new'],
  creates: ['save', 'add', 'new'],
  creating: ['save', 'add', 'new'],
  new: ['create', 'save'],
  post: ['save', 'create'],
  save: ['create', 'update', 'add'],
  saves: ['create', 'update', 'add'],
  update: ['save', 'edit'],
  updates: ['save', 'edit'],
};

const SELECT_QUERY = /^select:(.+)$/i;

/**
 * Parse a ToolSearch `select:<name>[,<name>...]` query into its requested tool
 * names, or `null` when the query does not match the select grammar. Owns the
 * grammar for both the live executor and the transcript-based loaded-set
 * reconstruction so the two cannot drift.
 */
export function parseToolSearchSelectNames(query: string): string[] | null {
  const match = query.match(SELECT_QUERY);
  if (!match) {
    return null;
  }
  return match[1]
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
}

/**
 * Singular form of a name word, or undefined when it has none. Words ending
 * in "ss", "us" or "is" are already singular, and a trailing "s" on a word of
 * three letters or fewer is part of an acronym (ios, css, aws), not a plural;
 * a blind strip would turn those into stems that collide with real tokens
 * ("io").
 */
function singularToken(token: string): string | undefined {
  if (token.length > 4 && token.endsWith('ies')) {
    return `${token.slice(0, -3)}y`;
  }
  if (token.length < 4 || /(ss|us|is)$/.test(token) || !token.endsWith('s')) {
    return undefined;
  }
  return token.slice(0, -1);
}

function expandToolToken(token: string): string[] {
  const singular = singularToken(token);
  return [
    token,
    ...(singular ? [singular] : []),
    ...(Object.hasOwn(TOOL_TOKEN_SYNONYMS, token)
      ? TOOL_TOKEN_SYNONYMS[token]
      : []),
  ];
}

/**
 * Lower-cased words of a tool name, MCP server or connector prefix included;
 * camelCase and snake/kebab boundaries both split, so `WebSearch` and
 * `web_search` yield the same words.
 */
function splitNameWords(name: string): string[] {
  return [
    ...new Set(
      name
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .toLowerCase()
        .split(/[^a-z0-9]+/g)
        .filter(Boolean)
    ),
  ];
}

/**
 * The one query shape behind keyword search and not-found suggestions. Each
 * whitespace-separated term is normalized exactly like a tool name, so a
 * query only ever matches words that occur in a name (`web search` asks for
 * the same tokens as `WebSearch`). A leading "+" marks a term whose every
 * word must appear in a matched name.
 */
interface ToolNameQuery {
  words: readonly string[];
  tokens: ReadonlySet<string>;
  /** One expansion group per required word; a match needs a token from each. */
  required: ReadonlyArray<readonly string[]>;
}

function parseToolNameQuery(query: string): ToolNameQuery {
  const words = new Set<string>();
  const tokens = new Set<string>();
  const required: string[][] = [];
  for (const rawTerm of query.split(/\s+/)) {
    const isRequired = rawTerm.startsWith('+');
    for (const word of splitNameWords(
      isRequired ? rawTerm.slice(1) : rawTerm
    )) {
      words.add(word);
      const expansions = expandToolToken(word);
      for (const token of expansions) {
        tokens.add(token);
      }
      if (isRequired) {
        required.push(expansions);
      }
    }
  }
  return { words: [...words], tokens, required };
}

/**
 * How closely the query names the tool. `score` is the share of words the
 * two have in common through synonym and plural expansion, over the longer
 * of the two: 1 when the query spells out the name word for word; lower as
 * either side carries words the other lacks, so a tool that merely shares
 * one word with a precise query ranks below the tool the query actually
 * names; 0 when a required term is absent. `literal` counts the name words
 * the query spells exactly, so among tools tied through synonyms the one the
 * query names outranks the one it merely means (`update issue` prefers
 * `update_issue` over `create_issue`, which only reaches `update` via
 * `save`).
 */
interface ToolNameMatch {
  score: number;
  literal: number;
}

function scoreToolNameMatch(
  query: ToolNameQuery,
  candidateName: string
): ToolNameMatch {
  const nameWords = splitNameWords(candidateName);
  const nameTokens = new Set(nameWords.flatMap(expandToolToken));
  if (
    !query.required.every((group) =>
      group.some((token) => nameTokens.has(token))
    )
  ) {
    return { score: 0, literal: 0 };
  }
  const sharedWordCount = nameWords.filter((word) =>
    expandToolToken(word).some((token) => query.tokens.has(token))
  ).length;
  return {
    score: sharedWordCount / Math.max(nameWords.length, query.words.length),
    literal: nameWords.filter((word) => query.words.includes(word)).length,
  };
}

/**
 * Candidates sharing a word with the query, best match first: by score, then
 * by literal overlap, then by name.
 */
function rankByNameTokens(
  candidates: readonly LLMToolDescriptor[],
  query: ToolNameQuery
): Array<{ tool: LLMToolDescriptor } & ToolNameMatch> {
  return candidates
    .map((tool) => ({ tool, ...scoreToolNameMatch(query, tool.spec.name) }))
    .filter((entry) => entry.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.literal - a.literal ||
        a.tool.spec.name.localeCompare(b.tool.spec.name)
    );
}

/**
 * The tools a keyword query loads: every candidate tied at the best match
 * tier, capped at `maxResults`. A precise query therefore loads the tool it
 * names and nothing that merely shares a word with it; a one-word query
 * still ties across every name built around that word.
 */
function bestNameMatches(
  candidates: readonly LLMToolDescriptor[],
  query: ToolNameQuery,
  maxResults: number
): LLMToolDescriptor[] {
  const ranked = rankByNameTokens(candidates, query);
  const best = ranked[0];
  if (!best) {
    return [];
  }
  return ranked
    .filter(
      (entry) => entry.score === best.score && entry.literal === best.literal
    )
    .slice(0, maxResults)
    .map((entry) => entry.tool);
}

const NOT_FOUND_GUIDANCE =
  'Every tool this session can load is named in the Deferred tools reminder; if none provides this, the capability is unavailable in this session and no ToolSearch query will change that.';

function formatNotFoundMessage(
  subject: string,
  suggestionLines: readonly string[] = []
): string {
  const base = `Not found: ${subject}. ${NOT_FOUND_GUIDANCE}`;
  return suggestionLines.length > 0
    ? `${base}\n\n${suggestionLines.join('\n')}`
    : base;
}

export function formatToolNotFoundMessage(
  names: string[],
  registry: LLMToolDescriptor[] = []
): string {
  const suggestionLines = names.flatMap((name) => {
    const suggestions = rankByNameTokens(registry, parseToolNameQuery(name))
      .slice(0, MAX_TOOL_SUGGESTIONS)
      .map((entry) => entry.tool.spec.name);
    if (suggestions.length === 0) {
      return [];
    }
    return [
      names.length === 1
        ? `Available exact tool names include: ${suggestions.join(', ')}.`
        : `Available exact tool names for ${name} include: ${suggestions.join(', ')}.`,
    ];
  });
  return formatNotFoundMessage(names.join(', '), suggestionLines);
}

function findDescriptor(
  registry: LLMToolDescriptor[],
  requestedName: string
): LLMToolDescriptor | undefined {
  const normalizedName = requestedName.trim().toLowerCase();
  const exactMatch = registry.find(
    (tool) => tool.spec.name.trim().toLowerCase() === normalizedName
  );

  if (exactMatch) {
    return exactMatch;
  }

  if (!Object.hasOwn(TOOL_NAME_ALIASES, normalizedName)) {
    return undefined;
  }
  const canonicalAlias = TOOL_NAME_ALIASES[normalizedName];

  return registry.find(
    (tool) =>
      tool.spec.name.trim().toLowerCase() ===
      canonicalAlias.trim().toLowerCase()
  );
}

/**
 * Call this at each LLM request to keep the executor's view of available tools current.
 */
export function setDeferredToolsForSearch(
  sessionId: string | null | undefined,
  tools: LLMToolDescriptor[]
): void {
  getToolSearchRegistryState().toolsBySessionId.set(
    sessionKeyOf(sessionId),
    tools
  );
}

/**
 * The session's tool catalog as last recorded at request build. Lets error
 * paths (e.g. executeTool's unknown-tool suggestions) reuse the snapshot
 * instead of rebuilding the registry, which would re-emit skill metrics and
 * re-run the connector merge just to format an error message. Empty when tool
 * search is disabled for the session (no snapshot is recorded then).
 */
export function getDeferredToolsForSearch(
  sessionId: string | null | undefined
): LLMToolDescriptor[] {
  return (
    getToolSearchRegistryState().toolsBySessionId.get(
      sessionKeyOf(sessionId)
    ) ?? []
  );
}

/**
 * Mark deferred tools as loaded from a set of candidate names (e.g. names
 * referenced earlier in the conversation transcript). Candidates are resolved
 * against `registry` using the same exact/alias matching as ToolSearch, and
 * only genuinely deferred tools are marked — core-tool or unknown names are
 * ignored. Returns the canonical names newly marked loaded.
 *
 * This lets the loaded set be rebuilt from the durable transcript so tools
 * loaded in a prior process survive session resume and sessionId drift, where
 * the in-memory loaded set would otherwise be empty.
 */
export function markDeferredToolsLoadedFromNames(
  sessionId: string | null | undefined,
  registry: LLMToolDescriptor[],
  requestedNames: readonly string[]
): string[] {
  const service = getDeferredToolsService();
  const newlyLoaded: string[] = [];
  for (const name of requestedNames) {
    const descriptor = findDescriptor(registry, name);
    if (!descriptor?.deferred) {
      continue;
    }
    const canonicalName = descriptor.spec.name;
    if (service.isLoaded(sessionId, canonicalName)) {
      continue;
    }
    service.markLoaded(sessionId, canonicalName);
    newlyLoaded.push(canonicalName);
  }
  return newlyLoaded;
}

export function resetDeferredToolsForSearch(): void {
  getToolSearchRegistryState().toolsBySessionId.clear();
}

type ToolSearchSessionId = CliClientToolDependencies['sessionId'];

interface ToolSearchMatch {
  descriptor: LLMToolDescriptor;
  /** The name as reported to the model (canonical, with any requested alias). */
  entry: string;
}

interface ResolvedToolSearchEntries {
  loaded: string[];
  loadedInScript: string[];
  available: string[];
  scriptBound: string[];
}

/**
 * Sort matched tools by what the model should do next: a deferred tool not
 * yet loaded is loaded here; everything else is already callable, directly or
 * inside Script depending on the execution mode.
 */
function resolveToolSearchEntries(
  sessionId: ToolSearchSessionId,
  matches: readonly ToolSearchMatch[]
): ResolvedToolSearchEntries {
  const service = getDeferredToolsService();
  const policy = getToolExecutionSurfacePolicy();
  const resolved: ResolvedToolSearchEntries = {
    loaded: [],
    loadedInScript: [],
    available: [],
    scriptBound: [],
  };
  for (const { descriptor, entry } of matches) {
    const canonicalName = descriptor.spec.name;
    const directlyCallable = isToolNameAvailableOnExecutionSurface({
      toolName: canonicalName,
      surface: ToolExecutionSurface.Direct,
      policy,
    });
    if (!descriptor.deferred || service.isLoaded(sessionId, canonicalName)) {
      (directlyCallable ? resolved.available : resolved.scriptBound).push(
        entry
      );
      continue;
    }
    service.markLoaded(sessionId, canonicalName);
    (directlyCallable ? resolved.loaded : resolved.loadedInScript).push(entry);
  }
  return resolved;
}

function formatResolvedEntries(
  resolved: ResolvedToolSearchEntries,
  formatLoaded: (entries: string[], options: { scriptOnly: boolean }) => string
): string[] {
  const parts: string[] = [];
  if (resolved.loaded.length > 0) {
    // Shared formatter: Anthropic converts this transcript record into a
    // tool_reference block, so it must not drift from the parser.
    parts.push(formatLoaded(resolved.loaded, { scriptOnly: false }));
  }
  if (resolved.loadedInScript.length > 0) {
    parts.push(formatLoaded(resolved.loadedInScript, { scriptOnly: true }));
  }
  if (resolved.available.length > 0) {
    parts.push(
      `Available ${resolved.available.length} tool(s): ${resolved.available.join(', ')}. Call them directly; ToolSearch only loads tools missing from your list.`
    );
  }
  if (resolved.scriptBound.length > 0) {
    parts.push(
      `Available inside Script ${resolved.scriptBound.length} tool(s): ${resolved.scriptBound.join(', ')}. Direct calls are unavailable in the current tool execution mode; call them inside Script at the \`tools.<path>\` shown in their declarations. A path can differ from the listed name; for example, \`server__tool\` becomes \`tools.server.tool\`.`
    );
  }
  return parts;
}

function notFoundResult(llmError: string): DraftToolFeedback<string> {
  return {
    type: DraftToolFeedbackType.Result,
    isError: true,
    errorType: ToolExecutionErrorType.InvalidParameterLLMError,
    llmError,
    userError: 'Tool(s) not found',
  };
}

export class ToolSearchCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  ToolSearchParams
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: ToolSearchParams
  ): AsyncGenerator<DraftToolFeedback<string>> {
    const { query } = parameters;

    if (!query) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: 'query is required. Use format: "select:<name>[,<name>...]"',
        userError: 'Invalid ToolSearch query',
      };
      return;
    }

    const sessionId = dependencies.sessionId;
    const toolRegistry = getDeferredToolsForSearch(sessionId);
    const requestedNames = parseToolSearchSelectNames(query);
    if (requestedNames === null) {
      yield this.searchByNameTokens(
        sessionId,
        toolRegistry,
        query,
        parameters.max_results ?? MAX_KEYWORD_RESULTS
      );
      return;
    }

    if (requestedNames.length === 0) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: 'No tool names provided after "select:"',
        userError: 'No tool names in query',
      };
      return;
    }

    const matches: ToolSearchMatch[] = [];
    const notFound: string[] = [];
    for (const name of requestedNames) {
      const descriptor = findDescriptor(toolRegistry, name);
      if (descriptor) {
        matches.push({
          descriptor,
          entry: formatToolSearchLoadedEntry(name, descriptor.spec.name),
        });
      } else {
        notFound.push(name);
      }
    }

    const parts = formatResolvedEntries(
      resolveToolSearchEntries(sessionId, matches),
      formatToolSearchLoadedMessage
    );
    if (notFound.length > 0) {
      parts.push(formatToolNotFoundMessage(notFound, toolRegistry));
    }
    const value = parts.join('\n\n');
    yield matches.length === 0
      ? notFoundResult(value)
      : { type: DraftToolFeedbackType.Result, isError: false, value };
  }

  private searchByNameTokens(
    sessionId: ToolSearchSessionId,
    toolRegistry: readonly LLMToolDescriptor[],
    query: string,
    maxResults: number
  ): DraftToolFeedback<string> {
    const matches = bestNameMatches(
      toolRegistry,
      parseToolNameQuery(query),
      maxResults
    ).map((descriptor) => ({ descriptor, entry: descriptor.spec.name }));
    if (matches.length === 0) {
      return notFoundResult(formatNotFoundMessage(`"${query}"`));
    }

    const parts = formatResolvedEntries(
      resolveToolSearchEntries(sessionId, matches),
      (names, options) =>
        formatToolSearchKeywordLoadedMessage(query, names, options)
    );
    return {
      type: DraftToolFeedbackType.Result,
      isError: false,
      value: parts.join('\n\n'),
    };
  }
}
